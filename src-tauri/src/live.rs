//! Resource lists kept up to date by a Kubernetes watch.
//!
//! The first time a list is asked for, the backend lists it once and then
//! watches it: the cluster sends each change as it happens, and later
//! requests are answered from memory. A list nobody has asked for in a while
//! stops being watched. Where watching is not possible (no permission, a
//! proxy that cuts streams) the list is fetched per request, as before.
//!
//! Objects are trimmed to what the tables show before they are kept, so less
//! is held in memory and sent to the window.

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use futures::{future::BoxFuture, StreamExt};
use k8s_openapi::api::{
    apps::v1::{DaemonSet, Deployment, ReplicaSet, StatefulSet},
    autoscaling::v2::HorizontalPodAutoscaler,
    batch::v1::{CronJob, Job},
    core::v1::{ConfigMap, Namespace, Node, PersistentVolume, PersistentVolumeClaim, Pod, Secret, Service},
    discovery::v1::EndpointSlice,
    networking::v1::{Ingress, NetworkPolicy},
};
use kube::{
    api::{Api, ListParams},
    runtime::watcher,
    Client, Resource, ResourceExt,
};
use serde::{de::DeserializeOwned, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::watch as signal;

use crate::cluster::ClusterState;
use crate::error::{AppError, AppResult};

/// Sent to every window when a watched list changed; the payload is the
/// list's key, `resources:<kind>:<namespace or *>`.
const CHANGED_EVENT: &str = "resources-changed";
/// Changes are announced at most this often, however fast they arrive.
const ANNOUNCE_EVERY: Duration = Duration::from_millis(500);
/// A list nobody asked for in this long stops being watched.
const IDLE_AFTER: Duration = Duration::from_secs(120);
/// How long a request waits for a new watch's first full list.
const FIRST_LIST_TIMEOUT: Duration = Duration::from_secs(60);
/// After a watch failed, the list is fetched per request for this long before watching is tried again.
const RETRY_WATCH_AFTER: Duration = Duration::from_secs(30);
/// Errors in a row (after a good start) before a watch is given up.
const MAX_FAILURES: u32 = 3;

/// Kind and namespace (`None`: all namespaces, or a cluster-wide kind).
type Key = (String, Option<String>);

#[derive(Clone, Copy, PartialEq)]
enum Phase {
    /// The first full list has not arrived yet.
    Loading,
    Ready,
    Failed,
}

/// Unique across all lists and their restarts, so a version the window holds
/// can never match different content by accident.
static NEXT_VERSION: AtomicU64 = AtomicU64::new(1);
fn next_version() -> u64 {
    NEXT_VERSION.fetch_add(1, Ordering::Relaxed)
}

struct Store {
    /// By `namespace/name`.
    items: RwLock<BTreeMap<String, Value>>,
    /// Changes whenever `items` does.
    version: AtomicU64,
    phase: signal::Sender<Phase>,
    last_used: Mutex<Instant>,
    task: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
}

impl Store {
    fn touch(&self) {
        if let Ok(mut at) = self.last_used.lock() {
            *at = Instant::now();
        }
    }

    fn idle(&self) -> bool {
        self.last_used.lock().map(|at| at.elapsed() > IDLE_AFTER).unwrap_or(false)
    }

    fn stop(&self) {
        if let Ok(mut task) = self.task.lock() {
            if let Some(task) = task.take() {
                task.abort();
            }
        }
    }
}

/// Every list being watched for the active connection.
#[derive(Default)]
pub struct LiveLists {
    stores: Mutex<HashMap<Key, Arc<Store>>>,
    /// Lists whose watch failed, and when.
    unwatchable: Mutex<HashMap<Key, Instant>>,
}

/// One list, as of now.
pub struct Listed {
    version: u64,
    source: Source,
}

enum Source {
    Live(Arc<Store>),
    Direct(Vec<Value>),
}

impl Listed {
    /// Changes whenever the content does.
    pub fn version(&self) -> u64 {
        self.version
    }

    /// Reads the items without copying them.
    pub fn read<R>(&self, f: impl FnOnce(&mut dyn Iterator<Item = &Value>) -> R) -> R {
        match &self.source {
            Source::Live(store) => {
                let items = store.items.read().unwrap_or_else(|e| e.into_inner());
                f(&mut items.values())
            }
            Source::Direct(items) => f(&mut items.iter()),
        }
    }
}

impl LiveLists {
    /// The list of `kind` in `namespace`, from its watch when there is one.
    pub async fn get(
        &self,
        app: &AppHandle,
        client: Client,
        kind: &str,
        namespace: Option<&str>,
    ) -> AppResult<Listed> {
        let namespace = if is_cluster_scoped(kind) { None } else { namespace.filter(|n| !n.is_empty()) };
        let key: Key = (kind.to_string(), namespace.map(str::to_string));

        let watchable = !self
            .unwatchable
            .lock()
            .map_err(poisoned)?
            .get(&key)
            .is_some_and(|failed| failed.elapsed() < RETRY_WATCH_AFTER);
        if watchable {
            let store = {
                let mut stores = self.stores.lock().map_err(poisoned)?;
                match stores.get(&key) {
                    Some(store) => store.clone(),
                    None => {
                        let store = start_watch(app.clone(), client.clone(), &key)?;
                        stores.insert(key.clone(), store.clone());
                        store
                    }
                }
            };
            store.touch();
            let mut phase = store.phase.subscribe();
            let reached = tokio::time::timeout(FIRST_LIST_TIMEOUT, phase.wait_for(|p| *p != Phase::Loading)).await;
            if matches!(reached, Ok(Ok(p)) if *p == Phase::Ready) {
                // Version first: if the items change in between, the window
                // just gets them once more under the newer version.
                let version = store.version.load(Ordering::Acquire);
                return Ok(Listed { version, source: Source::Live(store) });
            }
            // Could not watch: fetch per request for a while.
            self.forget(&key, &store);
            self.unwatchable.lock().map_err(poisoned)?.insert(key, Instant::now());
        }
        let items = list_once(client, kind, namespace).await?;
        Ok(Listed { version: next_version(), source: Source::Direct(items) })
    }

    /// Stops watching `key`, if `store` is still the one watching it.
    fn forget(&self, key: &Key, store: &Arc<Store>) {
        if let Ok(mut stores) = self.stores.lock() {
            if stores.get(key).is_some_and(|current| Arc::ptr_eq(current, store)) {
                stores.remove(key);
            }
        }
        store.stop();
    }

    /// Stops every watch: the connection they ride on is going away.
    pub fn clear(&self) {
        if let Ok(mut stores) = self.stores.lock() {
            for (_, store) in stores.drain() {
                store.stop();
            }
        }
        if let Ok(mut unwatchable) = self.unwatchable.lock() {
            unwatchable.clear();
        }
    }
}

fn poisoned<T>(e: std::sync::PoisonError<T>) -> AppError {
    AppError::Other(e.to_string())
}

fn is_cluster_scoped(kind: &str) -> bool {
    matches!(kind, "persistentvolumes" | "namespaces" | "nodes")
}

fn namespaced<K>(client: Client, namespace: Option<&str>) -> Api<K>
where
    K: Resource<Scope = k8s_openapi::NamespaceResourceScope>,
    <K as Resource>::DynamicType: Default,
{
    match namespace {
        Some(ns) => Api::namespaced(client, ns),
        None => Api::all(client),
    }
}

/// Runs `$run(api, convert, ...)` with the API and the trimming for `$kind`.
/// One table, so listing once and watching can never disagree about a kind.
macro_rules! for_kind {
    ($kind:expr, $client:expr, $ns:expr, $run:ident $(, $arg:expr)*) => {
        match $kind {
            "pods" => $run(namespaced::<Pod>($client, $ns), pod as fn(Pod) -> Value $(, $arg)*),
            "deployments" => $run(namespaced::<Deployment>($client, $ns), workload as fn(Deployment) -> Value $(, $arg)*),
            "statefulsets" => $run(namespaced::<StatefulSet>($client, $ns), workload as fn(StatefulSet) -> Value $(, $arg)*),
            "daemonsets" => $run(namespaced::<DaemonSet>($client, $ns), workload as fn(DaemonSet) -> Value $(, $arg)*),
            "replicasets" => $run(namespaced::<ReplicaSet>($client, $ns), workload as fn(ReplicaSet) -> Value $(, $arg)*),
            "jobs" => $run(namespaced::<Job>($client, $ns), workload as fn(Job) -> Value $(, $arg)*),
            "cronjobs" => $run(namespaced::<CronJob>($client, $ns), cron_job as fn(CronJob) -> Value $(, $arg)*),
            "services" => $run(namespaced::<Service>($client, $ns), whole as fn(Service) -> Value $(, $arg)*),
            "ingresses" => $run(namespaced::<Ingress>($client, $ns), whole as fn(Ingress) -> Value $(, $arg)*),
            "networkpolicies" => $run(namespaced::<NetworkPolicy>($client, $ns), whole as fn(NetworkPolicy) -> Value $(, $arg)*),
            "endpointslices" => $run(namespaced::<EndpointSlice>($client, $ns), whole as fn(EndpointSlice) -> Value $(, $arg)*),
            "configmaps" => $run(namespaced::<ConfigMap>($client, $ns), config_map as fn(ConfigMap) -> Value $(, $arg)*),
            "secrets" => $run(namespaced::<Secret>($client, $ns), secret as fn(Secret) -> Value $(, $arg)*),
            "horizontalpodautoscalers" => $run(namespaced::<HorizontalPodAutoscaler>($client, $ns), whole as fn(HorizontalPodAutoscaler) -> Value $(, $arg)*),
            "persistentvolumeclaims" => $run(namespaced::<PersistentVolumeClaim>($client, $ns), whole as fn(PersistentVolumeClaim) -> Value $(, $arg)*),
            // Cluster-wide: the namespace does not apply.
            "persistentvolumes" => $run(Api::<PersistentVolume>::all($client), whole as fn(PersistentVolume) -> Value $(, $arg)*),
            "namespaces" => $run(Api::<Namespace>::all($client), namespace_name as fn(Namespace) -> Value $(, $arg)*),
            "nodes" => $run(Api::<Node>::all($client), node as fn(Node) -> Value $(, $arg)*),
            other => return Err(AppError::Invalid(format!("unsupported resource kind: {other}"))),
        }
    };
}

async fn list_once(client: Client, kind: &str, namespace: Option<&str>) -> AppResult<Vec<Value>> {
    fn run<K>(api: Api<K>, convert: fn(K) -> Value) -> BoxFuture<'static, AppResult<Vec<Value>>>
    where
        K: Resource + Clone + DeserializeOwned + std::fmt::Debug + Send + 'static,
    {
        Box::pin(async move {
            let list = api.list(&ListParams::default()).await?;
            Ok(list.items.into_iter().map(convert).collect())
        })
    }
    for_kind!(kind, client, namespace, run).await
}

fn start_watch(app: AppHandle, client: Client, key: &Key) -> AppResult<Arc<Store>> {
    fn run<K>(api: Api<K>, convert: fn(K) -> Value, app: AppHandle, key: Key) -> Arc<Store>
    where
        K: Resource + Clone + DeserializeOwned + std::fmt::Debug + Send + 'static,
    {
        let store = Arc::new(Store {
            items: RwLock::new(BTreeMap::new()),
            version: AtomicU64::new(next_version()),
            phase: signal::Sender::new(Phase::Loading),
            last_used: Mutex::new(Instant::now()),
            task: Mutex::new(None),
        });
        let task = tauri::async_runtime::spawn(watch(api, convert, app, key, store.clone()));
        if let Ok(mut slot) = store.task.lock() {
            *slot = Some(task);
        }
        store
    }
    let (kind, namespace) = (key.0.as_str(), key.1.as_deref());
    Ok(for_kind!(kind, client, namespace, run, app, key.clone()))
}

/// Keeps `store` in step with the cluster until the list goes idle or the
/// watch fails for good.
async fn watch<K>(api: Api<K>, convert: fn(K) -> Value, app: AppHandle, key: Key, store: Arc<Store>)
where
    K: Resource + Clone + DeserializeOwned + std::fmt::Debug + Send + 'static,
{
    let item_key = |o: &K| format!("{}/{}", o.meta().namespace.as_deref().unwrap_or(""), o.name_any());
    let announce = format!("resources:{}:{}", key.0, key.1.as_deref().unwrap_or("*"));
    let give_up = |store: &Arc<Store>| {
        store.phase.send_replace(Phase::Failed);
        app.state::<LiveLists>().forget(&key, store);
    };

    let mut events = std::pin::pin!(watcher(api, watcher::Config::default()));
    // A fresh full list replaces the old content in one step when it is complete.
    let mut incoming: Option<BTreeMap<String, Value>> = None;
    let mut ready = false;
    let mut failures = 0u32;
    let mut changed = false;
    let mut tick = tokio::time::interval(ANNOUNCE_EVERY);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        tokio::select! {
            event = events.next() => match event {
                Some(Ok(event)) => {
                    failures = 0;
                    match event {
                        watcher::Event::Init => incoming = Some(BTreeMap::new()),
                        watcher::Event::InitApply(o) => {
                            let k = item_key(&o);
                            incoming.get_or_insert_with(BTreeMap::new).insert(k, convert(o));
                        }
                        watcher::Event::InitDone => {
                            *store.items.write().unwrap_or_else(|e| e.into_inner()) = incoming.take().unwrap_or_default();
                            store.version.store(next_version(), Ordering::Release);
                            changed = true;
                            if !ready {
                                ready = true;
                                store.phase.send_replace(Phase::Ready);
                            }
                        }
                        watcher::Event::Apply(o) => {
                            let k = item_key(&o);
                            store.items.write().unwrap_or_else(|e| e.into_inner()).insert(k, convert(o));
                            store.version.store(next_version(), Ordering::Release);
                            changed = true;
                        }
                        watcher::Event::Delete(o) => {
                            store.items.write().unwrap_or_else(|e| e.into_inner()).remove(&item_key(&o));
                            store.version.store(next_version(), Ordering::Release);
                            changed = true;
                        }
                    }
                }
                Some(Err(_)) => {
                    failures += 1;
                    // Never got a list, or the stream keeps breaking (an expired
                    // token, for one): stop, and let the next request start over
                    // with the current client.
                    if !ready || failures >= MAX_FAILURES {
                        give_up(&store);
                        return;
                    }
                    // The watcher starts over by itself on the next poll.
                    tokio::time::sleep(Duration::from_secs(2 * u64::from(failures))).await;
                }
                None => {
                    give_up(&store);
                    return;
                }
            },
            _ = tick.tick() => {
                if changed {
                    changed = false;
                    let _ = app.emit(CHANGED_EVENT, &announce);
                }
                if store.idle() {
                    app.state::<LiveLists>().forget(&key, &store);
                    return;
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// What is kept of each object
// ---------------------------------------------------------------------------

/// `kubectl apply` keeps a full copy of the object here, values included.
const LAST_APPLIED: &str = "kubectl.kubernetes.io/last-applied-configuration";

/// The object as JSON, without the bookkeeping no view shows.
fn whole<K: Resource + Serialize>(mut object: K) -> Value {
    let meta = object.meta_mut();
    meta.managed_fields = None;
    if let Some(annotations) = meta.annotations.as_mut() {
        annotations.remove(LAST_APPLIED);
    }
    serde_json::to_value(object).unwrap_or(Value::Null)
}

/// Parts of a container no list shows; a pod's own page fetches the pod in full.
const CONTAINER_DETAIL: [&str; 11] = [
    "env",
    "envFrom",
    "volumeMounts",
    "volumeDevices",
    "command",
    "args",
    "livenessProbe",
    "readinessProbe",
    "startupProbe",
    "lifecycle",
    "securityContext",
];
const POD_SPEC_DETAIL: [&str; 6] =
    ["volumes", "affinity", "tolerations", "topologySpreadConstraints", "securityContext", "dnsConfig"];

/// Cuts a pod spec down to what lists show: containers with their name,
/// image, ports and resources, the node, and the scheduling basics.
fn trim_pod_spec(spec: Option<&mut Value>) {
    let Some(spec) = spec.and_then(Value::as_object_mut) else { return };
    for field in POD_SPEC_DETAIL {
        spec.remove(field);
    }
    for group in ["containers", "initContainers", "ephemeralContainers"] {
        for container in spec.get_mut(group).and_then(Value::as_array_mut).into_iter().flatten() {
            if let Some(container) = container.as_object_mut() {
                for field in CONTAINER_DETAIL {
                    container.remove(field);
                }
            }
        }
    }
}

fn pod(pod: Pod) -> Value {
    let mut v = whole(pod);
    trim_pod_spec(v.pointer_mut("/spec"));
    v
}

/// Anything with a pod template at `spec.template`.
fn workload<K: Resource + Serialize>(object: K) -> Value {
    let mut v = whole(object);
    trim_pod_spec(v.pointer_mut("/spec/template/spec"));
    v
}

fn cron_job(job: CronJob) -> Value {
    let mut v = whole(job);
    trim_pod_spec(v.pointer_mut("/spec/jobTemplate/spec/template/spec"));
    v
}

fn node(node: Node) -> Value {
    let mut v = whole(node);
    // Every image on the node: long, and not shown.
    if let Some(status) = v.pointer_mut("/status").and_then(Value::as_object_mut) {
        status.remove("images");
    }
    v
}

fn namespace_name(ns: Namespace) -> Value {
    Value::String(ns.name_any())
}

/// A ConfigMap or Secret for a list: its metadata and the name and size of
/// each key, never the values. For Secrets that keeps them out of the
/// webview; for both it keeps large payloads out of a table that only shows
/// names and sizes.
fn key_summary(
    mut meta: kube::api::ObjectMeta,
    type_: Option<String>,
    immutable: Option<bool>,
    keys: impl IntoIterator<Item = (String, usize)>,
) -> Value {
    meta.managed_fields = None;
    if let Some(annotations) = meta.annotations.as_mut() {
        annotations.remove(LAST_APPLIED);
    }
    let mut keys: Vec<(String, usize)> = keys.into_iter().collect();
    keys.sort();
    serde_json::json!({
        "metadata": meta,
        "type": type_,
        "immutable": immutable.unwrap_or(false),
        "keys": keys.into_iter().map(|(name, bytes)| serde_json::json!({ "name": name, "bytes": bytes })).collect::<Vec<_>>(),
    })
}

fn config_map(c: ConfigMap) -> Value {
    let text = c.data.unwrap_or_default().into_iter().map(|(k, v)| (k, v.len()));
    let binary = c.binary_data.unwrap_or_default().into_iter().map(|(k, v)| (k, v.0.len()));
    key_summary(c.metadata, None, c.immutable, text.chain(binary))
}

fn secret(s: Secret) -> Value {
    let keys = s.data.unwrap_or_default().into_iter().map(|(k, v)| (k, v.0.len()));
    key_summary(s.metadata, s.type_, s.immutable, keys)
}

// ---------------------------------------------------------------------------
// Command
// ---------------------------------------------------------------------------

#[derive(Serialize)]
struct Reply<'a> {
    version: u64,
    /// `None`: nothing changed since `known_version`.
    items: Option<Vec<&'a Value>>,
}

/// Lists one kind of resource as Kubernetes JSON objects, trimmed to what
/// lists show (ConfigMaps and Secrets as key summaries without values).
/// `namespace: None` means all namespaces.
///
/// The reply carries a version. Pass it back as `known_version` next time:
/// when nothing changed the reply has no items, and nothing is re-sent.
#[tauri::command]
pub async fn list_resources(
    app: AppHandle,
    cluster: State<'_, ClusterState>,
    live: State<'_, LiveLists>,
    kind: String,
    namespace: Option<String>,
    known_version: Option<u64>,
) -> AppResult<tauri::ipc::Response> {
    let client = cluster.client().await?;
    let listed = live.get(&app, client, &kind, namespace.as_deref()).await?;
    let version = listed.version();
    let body = if known_version == Some(version) {
        serde_json::to_string(&Reply { version, items: None })
    } else {
        listed.read(|items| serde_json::to_string(&Reply { version, items: Some(items.collect()) }))
    };
    Ok(tauri::ipc::Response::new(body.map_err(|e| AppError::Other(e.to_string()))?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn key_summaries_carry_no_values() {
        let s: Secret = serde_json::from_value(json!({
            "metadata": {
                "name": "db",
                "annotations": { LAST_APPLIED: "{\"data\":{\"password\":\"aHVudGVyMg==\"}}", "team": "payments" },
            },
            "type": "Opaque",
            "data": { "password": "aHVudGVyMg==", "user": "YWRtaW4=" },
        }))
        .unwrap();
        let summary = secret(s);
        let text = summary.to_string();
        assert!(!text.contains("aHVudGVyMg") && !text.contains("hunter2"), "{text}");
        assert_eq!(summary["keys"], json!([{ "name": "password", "bytes": 7 }, { "name": "user", "bytes": 5 }]));
        assert_eq!(summary["metadata"]["annotations"], json!({ "team": "payments" }));
        assert_eq!(summary["type"], "Opaque");
        assert_eq!(summary["immutable"], false);
    }

    #[test]
    fn pods_keep_what_lists_show_and_drop_the_rest() {
        let p: Pod = serde_json::from_value(json!({
            "metadata": {
                "name": "api-1",
                "namespace": "shop",
                "labels": { "app": "api" },
                "annotations": { LAST_APPLIED: "{}", "team": "shop" },
                "ownerReferences": [{ "apiVersion": "apps/v1", "kind": "ReplicaSet", "name": "api", "uid": "u" }],
                "managedFields": [{ "manager": "kubectl" }],
            },
            "spec": {
                "nodeName": "node-a",
                "volumes": [{ "name": "data", "emptyDir": {} }],
                "containers": [{
                    "name": "api",
                    "image": "shop/api:1",
                    "ports": [{ "name": "http", "containerPort": 8080 }],
                    "env": [{ "name": "DB_PASSWORD", "value": "hunter2" }],
                    "command": ["/bin/api"],
                    "volumeMounts": [{ "name": "data", "mountPath": "/data" }],
                }],
            },
            "status": {
                "phase": "Running",
                "podIP": "10.0.0.7",
                "containerStatuses": [{
                    "name": "api", "ready": true, "restartCount": 2, "image": "shop/api:1", "imageID": "",
                    "state": { "running": {} },
                }],
            },
        }))
        .unwrap();
        let v = pod(p);
        let text = v.to_string();
        assert!(!text.contains("hunter2") && !text.contains("managedFields") && !text.contains("volumeMounts"), "{text}");
        assert_eq!(v["metadata"]["annotations"], json!({ "team": "shop" }));
        assert_eq!(v["metadata"]["ownerReferences"][0]["kind"], "ReplicaSet");
        assert_eq!(v["spec"]["nodeName"], "node-a");
        assert_eq!(v["spec"]["containers"][0]["image"], "shop/api:1");
        assert_eq!(v["spec"]["containers"][0]["ports"][0]["containerPort"], 8080);
        assert!(v["spec"].get("volumes").is_none());
        assert_eq!(v["status"]["containerStatuses"][0]["restartCount"], 2);
        assert_eq!(v["status"]["podIP"], "10.0.0.7");
    }

    #[test]
    fn workloads_keep_their_images_and_selectors() {
        let d: Deployment = serde_json::from_value(json!({
            "metadata": { "name": "api" },
            "spec": {
                "replicas": 3,
                "selector": { "matchLabels": { "app": "api" } },
                "template": {
                    "metadata": { "labels": { "app": "api" } },
                    "spec": {
                        "nodeSelector": { "disk": "ssd" },
                        "containers": [{ "name": "api", "image": "shop/api:1", "args": ["--secret=hunter2"] }],
                    },
                },
            },
        }))
        .unwrap();
        let v = workload(d);
        assert!(!v.to_string().contains("hunter2"));
        assert_eq!(v["spec"]["replicas"], 3);
        assert_eq!(v["spec"]["template"]["spec"]["containers"][0]["image"], "shop/api:1");
        assert_eq!(v["spec"]["template"]["spec"]["nodeSelector"], json!({ "disk": "ssd" }));
    }

    #[test]
    fn cluster_wide_kinds_ignore_the_namespace() {
        assert!(is_cluster_scoped("persistentvolumes") && is_cluster_scoped("namespaces"));
        assert!(!is_cluster_scoped("pods"));
    }
}
