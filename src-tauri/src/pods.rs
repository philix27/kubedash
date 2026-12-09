//! Pod details page: the pod itself, its events and metrics, log snapshots,
//! and live (followed) log streams sent to the webview over a Tauri channel.

use std::{
    collections::HashMap,
    sync::atomic::{AtomicU32, Ordering},
    time::Duration,
};

use futures::{AsyncBufReadExt, StreamExt};
use k8s_openapi::api::core::v1::{Container, Event, Pod, Secret};
use kube::{
    api::{Api, DeleteParams, ListParams, LogParams},
    Resource,
};
use serde::Serialize;
use serde_json::Value;
use tauri::{ipc::Channel, State};
use tokio::{sync::Mutex, task::JoinHandle};

use crate::{
    cluster::{parse_cpu, parse_memory, ClusterState},
    error::{AppError, AppResult},
};

/// Upper bound on lines fetched for a log snapshot or the start of a stream.
const MAX_TAIL_LINES: i64 = 10_000;

#[tauri::command]
pub async fn get_pod(
    cluster: State<'_, ClusterState>,
    namespace: String,
    name: String,
) -> AppResult<Value> {
    let api: Api<Pod> = Api::namespaced(cluster.client().await?, &namespace);
    let mut pod = api.get(&name).await?;
    pod.meta_mut().managed_fields = None;
    serde_json::to_value(pod).map_err(|e| AppError::Other(e.to_string()))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PodEvent {
    /// "Normal" | "Warning"
    #[serde(rename = "type")]
    pub type_: String,
    pub reason: String,
    pub message: String,
    pub count: i32,
    pub first_seen: Option<String>,
    pub last_seen: Option<String>,
    pub source: Option<String>,
}

#[tauri::command]
pub async fn pod_events(
    cluster: State<'_, ClusterState>,
    namespace: String,
    name: String,
) -> AppResult<Vec<PodEvent>> {
    let api: Api<Event> = Api::namespaced(cluster.client().await?, &namespace);
    let lp = ListParams::default()
        .fields(&format!("involvedObject.kind=Pod,involvedObject.name={name}"));
    let mut events: Vec<PodEvent> = api
        .list(&lp)
        .await?
        .items
        .into_iter()
        .map(|e| {
            let last = e
                .last_timestamp
                .as_ref()
                .map(|t| t.0.to_string())
                .or_else(|| e.event_time.as_ref().map(|t| t.0.to_string()))
                .or_else(|| e.metadata.creation_timestamp.as_ref().map(|t| t.0.to_string()));
            PodEvent {
                type_: e.type_.unwrap_or_else(|| "Normal".into()),
                reason: e.reason.unwrap_or_default(),
                message: e.message.unwrap_or_default(),
                count: e.count.unwrap_or(1),
                first_seen: e.first_timestamp.map(|t| t.0.to_string()).or_else(|| last.clone()),
                last_seen: last,
                source: e
                    .source
                    .and_then(|s| s.component)
                    .or(e.reporting_component),
            }
        })
        .collect();
    events.sort_by(|a, b| b.last_seen.cmp(&a.last_seen));
    Ok(events)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContainerUsage {
    pub name: String,
    /// Cores.
    pub cpu: f64,
    /// Bytes.
    pub memory: f64,
}

/// Current per-container usage from metrics-server. `None` when metrics are
/// unavailable (not installed, or the pod is too new to have a sample).
#[tauri::command]
pub async fn pod_metrics(
    cluster: State<'_, ClusterState>,
    namespace: String,
    name: String,
) -> AppResult<Option<Vec<ContainerUsage>>> {
    let client = cluster.client().await?;
    let req = http::Request::get(format!(
        "/apis/metrics.k8s.io/v1beta1/namespaces/{namespace}/pods/{name}"
    ))
    .body(Vec::new())
    .map_err(|e| AppError::Other(e.to_string()))?;
    let body: Value = match client.request(req).await {
        Ok(v) => v,
        Err(kube::Error::Api(_)) => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    Ok(Some(
        body["containers"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|c| ContainerUsage {
                name: c["name"].as_str().unwrap_or_default().to_string(),
                cpu: parse_cpu(c["usage"]["cpu"].as_str().unwrap_or("0")),
                memory: parse_memory(c["usage"]["memory"].as_str().unwrap_or("0")),
            })
            .collect(),
    ))
}

/// One-off log snapshot for a container (optionally its previous, crashed
/// instance).
#[tauri::command]
pub async fn pod_logs(
    cluster: State<'_, ClusterState>,
    namespace: String,
    name: String,
    container: String,
    previous: bool,
    tail_lines: Option<i64>,
    timestamps: bool,
) -> AppResult<String> {
    let api: Api<Pod> = Api::namespaced(cluster.client().await?, &namespace);
    let lp = LogParams {
        container: Some(container),
        previous,
        timestamps,
        tail_lines: Some(tail_lines.unwrap_or(1000).clamp(1, MAX_TAIL_LINES)),
        ..Default::default()
    };
    api.logs(&name, &lp).await.map_err(|e| match e {
        kube::Error::Api(s) if previous && s.code == 400 => {
            AppError::Invalid("This container has no previous instance (it has not restarted).".into())
        }
        e => e.into(),
    })
}

// ---------------------------------------------------------------------------
// Live log streams
// ---------------------------------------------------------------------------

#[derive(Clone, Serialize)]
#[serde(tag = "event", content = "data", rename_all = "camelCase")]
pub enum LogEvent {
    /// New log lines, in order.
    Lines(Vec<String>),
    /// The stream finished (container stopped, or the server closed it).
    End,
    Error(String),
}

#[derive(Default)]
pub struct LogStreams {
    next_id: AtomicU32,
    tasks: Mutex<HashMap<u32, JoinHandle<()>>>,
}

/// Starts following a container's logs. Lines are batched (at most every
/// 100 ms) to keep IPC traffic low. Returns an id for `stop_log_stream`.
#[tauri::command]
pub async fn start_log_stream(
    cluster: State<'_, ClusterState>,
    streams: State<'_, LogStreams>,
    namespace: String,
    name: String,
    container: String,
    tail_lines: Option<i64>,
    timestamps: bool,
    on_event: Channel<LogEvent>,
) -> AppResult<u32> {
    let api: Api<Pod> = Api::namespaced(cluster.client().await?, &namespace);
    let lp = LogParams {
        container: Some(container),
        follow: true,
        timestamps,
        tail_lines: Some(tail_lines.unwrap_or(200).clamp(0, MAX_TAIL_LINES)),
        ..Default::default()
    };
    let reader = api.log_stream(&name, &lp).await?;

    let id = streams.next_id.fetch_add(1, Ordering::Relaxed);
    let task = tokio::spawn(async move {
        let mut lines = Box::pin(reader.lines());
        let mut batch: Vec<String> = Vec::new();
        let mut tick = tokio::time::interval(Duration::from_millis(100));
        loop {
            tokio::select! {
                line = lines.next() => match line {
                    Some(Ok(line)) => {
                        batch.push(line);
                        if batch.len() >= 500 && on_event.send(LogEvent::Lines(std::mem::take(&mut batch))).is_err() {
                            return; // page went away
                        }
                    }
                    Some(Err(e)) => {
                        let _ = on_event.send(LogEvent::Lines(std::mem::take(&mut batch)));
                        let _ = on_event.send(LogEvent::Error(e.to_string()));
                        return;
                    }
                    None => {
                        let _ = on_event.send(LogEvent::Lines(std::mem::take(&mut batch)));
                        let _ = on_event.send(LogEvent::End);
                        return;
                    }
                },
                _ = tick.tick() => {
                    if !batch.is_empty() && on_event.send(LogEvent::Lines(std::mem::take(&mut batch))).is_err() {
                        return;
                    }
                }
            }
        }
    });

    let mut tasks = streams.tasks.lock().await;
    tasks.retain(|_, t| !t.is_finished());
    tasks.insert(id, task);
    Ok(id)
}

#[tauri::command]
pub async fn stop_log_stream(streams: State<'_, LogStreams>, id: u32) -> AppResult<()> {
    if let Some(task) = streams.tasks.lock().await.remove(&id) {
        task.abort();
    }
    Ok(())
}

/// Stops every stream (used when disconnecting from the cluster).
pub async fn stop_all(streams: &LogStreams) {
    for (_, task) in streams.tasks.lock().await.drain() {
        task.abort();
    }
}


// ---------------------------------------------------------------------------
// Restart / stop
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PodAction {
    /// Delete so the owning controller creates a fresh pod. Refused for pods
    /// without a controller (they would not come back).
    Restart,
    /// Delete the pod. A controller, if any, will create a replacement.
    Stop,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PodActionResult {
    /// "ReplicaSet/web-7d9f" etc. when a controller will recreate the pod.
    pub replaced_by: Option<String>,
}

/// Restarts or stops a pod by deleting it. `force` skips the grace period
/// (for pods stuck terminating).
#[tauri::command]
pub async fn pod_action(
    cluster: State<'_, ClusterState>,
    namespace: String,
    name: String,
    action: PodAction,
    force: bool,
) -> AppResult<PodActionResult> {
    let api: Api<Pod> = Api::namespaced(cluster.client().await?, &namespace);
    let pod = api.get(&name).await?;
    let controller = pod
        .metadata
        .owner_references
        .iter()
        .flatten()
        .find(|o| o.controller == Some(true))
        .map(|o| format!("{}/{}", o.kind, o.name));

    if action == PodAction::Restart && controller.is_none() {
        return Err(AppError::Invalid(format!(
            "{name} has no controller, so deleting it would not bring it back. Use Stop to delete it."
        )));
    }

    let dp = DeleteParams {
        grace_period_seconds: force.then_some(0),
        ..Default::default()
    };
    api.delete(&name, &dp).await.map_err(|e| match e {
        kube::Error::Api(s) if s.code == 403 => {
            AppError::Forbidden(format!("Your cluster user may not delete pods in {namespace}: {}", s.message))
        }
        e => e.into(),
    })?;
    Ok(PodActionResult { replaced_by: controller })
}

// ---------------------------------------------------------------------------
// Secret-backed environment variables (dev and staging namespaces only)
// ---------------------------------------------------------------------------

/// A namespace counts as "dev" when one of its dash-separated parts is `dev`,
/// `develop`, `development` or `dev<digits>` (case-insensitive): `dev`,
/// `payments-dev`, `dev2-api` match; `devops` and `prod-devices` don't.
pub fn is_dev_namespace(namespace: &str) -> bool {
    has_part(namespace, &["dev", "develop", "development"], &["dev"])
}

/// A namespace counts as "staging" by the same rule, with the parts
/// `staging`, `stage`, `stg` or one of those followed by digits:
/// `staging`, `payments-stg`, `stage2-api` match; `backstage` doesn't.
pub fn is_staging_namespace(namespace: &str) -> bool {
    has_part(namespace, &["staging", "stage", "stg"], &["staging", "stage", "stg"])
}

/// Secret reveal, secret editing and env editing are only allowed in dev and
/// staging namespaces.
pub fn is_dev_or_staging(namespace: &str) -> bool {
    is_dev_namespace(namespace) || is_staging_namespace(namespace)
}

/// Whether a dash-separated part of `namespace` is one of `words`, or one of
/// `numbered` followed by digits. Case-insensitive.
fn has_part(namespace: &str, words: &[&str], numbered: &[&str]) -> bool {
    namespace.to_ascii_lowercase().split('-').any(|part| {
        words.contains(&part)
            || numbered.iter().any(|prefix| {
                part.strip_prefix(prefix)
                    .is_some_and(|rest| !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit()))
            })
    })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RevealedEnv {
    /// Environment variable name as the container sees it.
    pub name: String,
    pub secret: String,
    pub key: String,
    /// None when the secret or key does not exist (e.g. an optional ref).
    pub value: Option<String>,
    /// The value is not valid UTF-8 and is shown base64-encoded.
    pub binary: bool,
    /// Set when the variable comes from `envFrom` (all keys of a secret).
    pub from_env_from: bool,
}

/// Resolves the secret-backed environment variables of one container:
/// `env[].valueFrom.secretKeyRef` and `envFrom[].secretRef` (every key).
/// Refused unless the pod's namespace is a dev or staging namespace.
#[tauri::command]
pub async fn reveal_container_secrets(
    cluster: State<'_, ClusterState>,
    namespace: String,
    name: String,
    container: String,
) -> AppResult<Vec<RevealedEnv>> {
    if !is_dev_or_staging(&namespace) {
        return Err(AppError::Forbidden(format!(
            "Secret values can only be revealed in dev and staging namespaces (a name part that is \"dev\" or \"staging\"); {namespace} is not one."
        )));
    }

    let client = cluster.client().await?;
    let pod = Api::<Pod>::namespaced(client.clone(), &namespace).get(&name).await?;
    let spec = pod.spec.unwrap_or_default();
    let c: Container = spec
        .containers
        .into_iter()
        .chain(spec.init_containers.unwrap_or_default())
        .find(|c| c.name == container)
        .ok_or_else(|| AppError::NotFound(format!("container {container} in pod {name}")))?;

    let secrets: Api<Secret> = Api::namespaced(client, &namespace);
    let mut cache: HashMap<String, Option<Secret>> = HashMap::new();
    let mut fetch = async |secret: &str| -> AppResult<Option<Secret>> {
        if let Some(s) = cache.get(secret) {
            return Ok(s.clone());
        }
        let s = match secrets.get_opt(secret).await {
            Ok(s) => s,
            Err(kube::Error::Api(e)) if e.code == 403 => {
                return Err(AppError::Forbidden(format!(
                    "Your cluster user is not allowed to read secret {secret} in {namespace}."
                )));
            }
            Err(e) => return Err(e.into()),
        };
        cache.insert(secret.to_string(), s.clone());
        Ok(s)
    };

    let decode = |secret: &Option<Secret>, key: &str| -> (Option<String>, bool) {
        let Some(bytes) = secret.as_ref().and_then(|s| s.data.as_ref()).and_then(|d| d.get(key)) else {
            return (None, false);
        };
        match String::from_utf8(bytes.0.clone()) {
            Ok(text) => (Some(text), false),
            Err(_) => {
                use base64::Engine;
                (Some(base64::engine::general_purpose::STANDARD.encode(&bytes.0)), true)
            }
        }
    };

    let mut out = Vec::new();
    for from in c.env_from.unwrap_or_default() {
        let Some(secret_ref) = from.secret_ref else { continue };
        let secret = fetch(&secret_ref.name).await?;
        let prefix = from.prefix.unwrap_or_default();
        let keys: Vec<String> = secret
            .as_ref()
            .and_then(|s| s.data.as_ref())
            .map(|d| d.keys().cloned().collect())
            .unwrap_or_default();
        for key in keys {
            let (value, binary) = decode(&secret, &key);
            out.push(RevealedEnv {
                name: format!("{prefix}{key}"),
                secret: secret_ref.name.clone(),
                key,
                value,
                binary,
                from_env_from: true,
            });
        }
    }
    for env in c.env.unwrap_or_default() {
        let Some(key_ref) = env.value_from.and_then(|v| v.secret_key_ref) else { continue };
        let secret = fetch(&key_ref.name).await?;
        let (value, binary) = decode(&secret, &key_ref.key);
        out.push(RevealedEnv {
            name: env.name,
            secret: key_ref.name,
            key: key_ref.key,
            value,
            binary,
            from_env_from: false,
        });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::{is_dev_namespace, is_dev_or_staging, is_staging_namespace};

    #[test]
    fn dev_namespace_rule() {
        assert!(is_dev_namespace("dev"));
        assert!(is_dev_namespace("payments-dev"));
        assert!(is_dev_namespace("DEV-tools"));
        assert!(!is_dev_namespace("prod"));
        assert!(!is_dev_namespace("staging"));
        assert!(!is_dev_namespace("default"));
        assert!(is_dev_namespace("dev2-api"));
        assert!(is_dev_namespace("team-development"));
        assert!(!is_dev_namespace("devops"));
        assert!(!is_dev_namespace("prod-devices"));
        assert!(!is_dev_namespace("kube-devtools"));
        assert!(!is_dev_namespace("devx"));
    }

    #[test]
    fn staging_namespaces() {
        assert!(is_staging_namespace("staging"));
        assert!(is_staging_namespace("payments-stg"));
        assert!(is_staging_namespace("Stage2-api"));
        assert!(is_staging_namespace("staging1"));
        assert!(!is_staging_namespace("backstage"));
        assert!(!is_staging_namespace("stagingx"));
        assert!(!is_staging_namespace("prod"));
        assert!(!is_staging_namespace("dev"));

        assert!(is_dev_or_staging("dev"));
        assert!(is_dev_or_staging("payments-staging"));
        assert!(!is_dev_or_staging("prod"));
        assert!(!is_dev_or_staging("default"));
    }
}
