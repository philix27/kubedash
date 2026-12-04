//! Connection to a Kubernetes cluster through an SSH tunnel, and the commands
//! that read cluster state for the dashboard.

use std::collections::BTreeMap;

use base64::Engine;
use chrono::{DateTime, TimeDelta, Utc};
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
    config::{ExecConfig, KubeConfigOptions, Kubeconfig},
    Client, Config, Resource, ResourceExt,
};
use serde::{de::DeserializeOwned, Serialize};
use serde_json::Value;
use tauri::State;
use tokio::{sync::Mutex, task::JoinHandle};

use crate::{
    credentials,
    db::Db,
    error::{AppError, AppResult},
    secrets::Secrets,
    ssh::{shell_quote, SshSession, SshTarget},
};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClusterInfo {
    pub credential_id: i64,
    pub context: Option<String>,
    /// API server URL as written in the kubeconfig (reached through the tunnel).
    pub server: String,
    /// Where the kubeconfig was found on the remote host.
    pub kubeconfig_path: String,
    pub version: String,
    pub default_namespace: String,
}

struct Session {
    client: Client,
    info: ClusterInfo,
    ssh: SshSession,
    tunnel: JoinHandle<()>,
    /// Set when the kubeconfig gets its token from a credential plugin
    /// (e.g. `aws eks get-token`): the plugin runs on the remote host and the
    /// client is rebuilt with a fresh token before the old one expires.
    exec_auth: Option<ExecAuth>,
}

struct ExecAuth {
    /// Kubeconfig pointing at the tunnel, without the `exec` section.
    kubeconfig: Kubeconfig,
    user: String,
    exec: ExecConfig,
    /// When to fetch a new token.
    refresh_at: DateTime<Utc>,
}

/// The active cluster connection, if any.
#[derive(Default)]
pub struct ClusterState(Mutex<Option<Session>>);

impl ClusterState {
    pub(crate) async fn client(&self) -> AppResult<Client> {
        let mut guard = self.0.lock().await;
        let session = guard.as_mut().ok_or(AppError::NotConnected)?;
        if let Some(auth) = session.exec_auth.as_mut() {
            if Utc::now() >= auth.refresh_at {
                let (kubeconfig, refresh_at) =
                    with_exec_credential(&session.ssh, &auth.kubeconfig, &auth.user, &auth.exec).await?;
                session.client = build_client(kubeconfig).await?;
                auth.refresh_at = refresh_at;
            }
        }
        Ok(session.client.clone())
    }

    /// The SSH session of the active connection, for other tunnels.
    pub(crate) async fn ssh(&self) -> AppResult<SshSession> {
        let guard = self.0.lock().await;
        Ok(guard.as_ref().ok_or(AppError::NotConnected)?.ssh.clone())
    }

    async fn close(&self) {
        if let Some(session) = self.0.lock().await.take() {
            session.tunnel.abort();
            session.ssh.disconnect().await;
        }
    }
}

/// Finds a readable kubeconfig on the remote host. Prints a marker line with
/// the path, then the file. Falls back to `sudo -n` (no password prompt) for
/// the root-owned k3s / kubeadm admin configs.
const FIND_KUBECONFIG: &str = r##"sh -c '
for f in "${KUBECONFIG%%:*}" "$HOME/.kube/config" /etc/rancher/k3s/k3s.yaml /etc/kubernetes/admin.conf; do
  if [ -n "$f" ] && [ -r "$f" ]; then echo "#kubedash:$f"; cat "$f"; exit 0; fi
done
for f in /etc/rancher/k3s/k3s.yaml /etc/kubernetes/admin.conf; do
  if sudo -n test -r "$f" 2>/dev/null; then echo "#kubedash:$f"; sudo -n cat "$f"; exit 0; fi
done
exit 3'"##;

async fn fetch_kubeconfig(ssh: &SshSession) -> AppResult<(String, Kubeconfig)> {
    let out = ssh
        .exec(FIND_KUBECONFIG)
        .await
        .map_err(|e| AppError::Kube(format!("could not look for a kubeconfig: {e}")))?;
    if out.status != 0 {
        return Err(AppError::Kube(
            "no readable kubeconfig on the remote host (looked in $KUBECONFIG, ~/.kube/config, \
             /etc/rancher/k3s/k3s.yaml and /etc/kubernetes/admin.conf, also with passwordless sudo)"
                .into(),
        ));
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let (first, rest) = text.split_once('\n').unwrap_or((&text, ""));
    let path = first.strip_prefix("#kubedash:").unwrap_or("unknown").to_string();
    let config = Kubeconfig::from_yaml(rest)
        .map_err(|e| AppError::Kube(format!("could not parse kubeconfig {path}: {e}")))?;
    Ok((path, config))
}

/// Resolves a file path from the kubeconfig (relative paths are relative to
/// the kubeconfig's directory), reads it over SSH and returns it base64-encoded.
async fn remote_file_b64(ssh: &SshSession, kubeconfig_path: &str, file: &str) -> AppResult<String> {
    let path = if file.starts_with('/') || file.starts_with("~/") {
        file.to_string()
    } else {
        let dir = kubeconfig_path.rsplit_once('/').map(|(d, _)| d).unwrap_or(".");
        format!("{dir}/{file}")
    };
    let bytes = ssh
        .read_file(&path)
        .await
        .map_err(|e| AppError::Kube(format!("kubeconfig refers to {path}: {e}")))?;
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

/// Splits an API server URL into (host, port, path).
fn split_server(server: &str) -> AppResult<(String, u16, String)> {
    let uri: http::Uri = server
        .parse()
        .map_err(|e| AppError::Kube(format!("invalid API server URL {server}: {e}")))?;
    let host = uri
        .host()
        .ok_or_else(|| AppError::Kube(format!("API server URL has no host: {server}")))?
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_string();
    let https = uri.scheme_str() != Some("http");
    let port = uri.port_u16().unwrap_or(if https { 443 } else { 80 });
    let path = uri.path().trim_end_matches('/').to_string();
    Ok((host, port, path))
}

async fn build_client(kubeconfig: Kubeconfig) -> AppResult<Client> {
    let config = Config::from_custom_kubeconfig(kubeconfig, &KubeConfigOptions::default())
        .await
        .map_err(|e| AppError::Kube(format!("invalid kubeconfig: {e}")))?;
    Ok(Client::try_from(config)?)
}

/// Builds the shell command for a kubeconfig credential plugin, run through a
/// login shell so the remote user's PATH and AWS_PROFILE etc. apply.
fn exec_plugin_command(exec: &ExecConfig) -> AppResult<String> {
    let command = exec
        .command
        .as_deref()
        .ok_or_else(|| AppError::Kube("kubeconfig exec section has no command".into()))?;
    let api_version = exec
        .api_version
        .clone()
        .unwrap_or_else(|| "client.authentication.k8s.io/v1beta1".into());
    let exec_info = serde_json::json!({
        "apiVersion": api_version,
        "kind": "ExecCredential",
        "spec": { "interactive": false },
    });

    let mut parts = vec![format!("KUBERNETES_EXEC_INFO={}", shell_quote(&exec_info.to_string()))];
    for var in exec.env.iter().flatten() {
        if let (Some(name), Some(value)) = (var.get("name"), var.get("value")) {
            if name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
                parts.push(format!("{name}={}", shell_quote(value)));
            }
        }
    }
    parts.push(shell_quote(command));
    parts.extend(exec.args.iter().flatten().map(|a| shell_quote(a)));
    // `exec` keeps the plugin's exit status; stdin closed so it can't prompt.
    Ok(format!("sh -lc {} </dev/null", shell_quote(&format!("exec env {}", parts.join(" ")))))
}

/// Runs the credential plugin on the remote host and returns a copy of
/// `base` whose `user` carries the resulting token / client certificate,
/// plus when to refresh it.
async fn with_exec_credential(
    ssh: &SshSession,
    base: &Kubeconfig,
    user: &str,
    exec: &ExecConfig,
) -> AppResult<(Kubeconfig, DateTime<Utc>)> {
    let command = exec_plugin_command(exec)?;
    let program = exec.command.clone().unwrap_or_default();
    let out = ssh
        .exec(&command)
        .await
        .map_err(|e| AppError::Kube(format!("could not run {program} on the remote host: {e}")))?;
    if out.status != 0 {
        let stderr = out.stderr_text();
        return Err(AppError::Kube(format!(
            "the kubeconfig's credential command `{program}` failed on the remote host (exit {}){}",
            out.status,
            if stderr.is_empty() { String::new() } else { format!(": {stderr}") },
        )));
    }
    let credential: Value = serde_json::from_slice(&out.stdout).map_err(|e| {
        AppError::Kube(format!("`{program}` did not print an ExecCredential: {e}"))
    })?;
    let status = &credential["status"];

    let mut kubeconfig = base.clone();
    let auth = kubeconfig
        .auth_infos
        .iter_mut()
        .find(|a| a.name == user)
        .and_then(|a| a.auth_info.as_mut())
        .ok_or_else(|| AppError::Kube(format!("user {user} not found in kubeconfig")))?;
    if let Some(token) = status["token"].as_str() {
        auth.token = Some(token.to_string().into());
    } else if let (Some(cert), Some(key)) = (
        status["clientCertificateData"].as_str(),
        status["clientKeyData"].as_str(),
    ) {
        let b64 = base64::engine::general_purpose::STANDARD;
        auth.client_certificate_data = Some(b64.encode(cert));
        auth.client_key_data = Some(b64.encode(key).into());
    } else {
        return Err(AppError::Kube(format!("`{program}` returned no token or client certificate")));
    }

    // Refresh a minute before expiry; without an expiry, every 10 minutes.
    let refresh_at = status["expirationTimestamp"]
        .as_str()
        .and_then(|t| DateTime::parse_from_rfc3339(t).ok())
        .map(|t| t.with_timezone(&Utc) - TimeDelta::seconds(60))
        .unwrap_or_else(|| Utc::now() + TimeDelta::minutes(10));
    Ok((kubeconfig, refresh_at))
}

async fn open_session(target: SshTarget, credential_id: i64) -> AppResult<Session> {
    let ssh = SshSession::connect(target).await?;

    let (kubeconfig_path, mut kubeconfig) = fetch_kubeconfig(&ssh).await?;
    let context_name = kubeconfig.current_context.clone();
    let context = kubeconfig
        .contexts
        .iter()
        .find(|c| Some(&c.name) == context_name.as_ref())
        .or(kubeconfig.contexts.first())
        .and_then(|c| c.context.clone())
        .ok_or_else(|| AppError::Kube(format!("kubeconfig {kubeconfig_path} has no contexts")))?;

    // Point the cluster at the local end of an SSH tunnel. TLS still verifies
    // the original server name, so certificate checks keep working.
    let cluster = kubeconfig
        .clusters
        .iter_mut()
        .find(|c| c.name == context.cluster)
        .and_then(|c| c.cluster.as_mut())
        .ok_or_else(|| AppError::Kube(format!("cluster {} not found in kubeconfig", context.cluster)))?;
    let server = cluster
        .server
        .clone()
        .ok_or_else(|| AppError::Kube("kubeconfig cluster has no server URL".into()))?;
    let (api_host, api_port, api_path) = split_server(&server)?;
    if cluster.tls_server_name.is_none() {
        cluster.tls_server_name = Some(api_host.clone());
    }
    // Certificate files referenced by path live on the remote host.
    if let Some(ca) = cluster.certificate_authority.take() {
        cluster.certificate_authority_data = Some(remote_file_b64(&ssh, &kubeconfig_path, &ca).await?);
    }

    if let Some(user) = context.user.as_ref() {
        if let Some(auth) = kubeconfig
            .auth_infos
            .iter_mut()
            .find(|a| &a.name == user)
            .and_then(|a| a.auth_info.as_mut())
        {
            if let Some(cert) = auth.client_certificate.take() {
                auth.client_certificate_data = Some(remote_file_b64(&ssh, &kubeconfig_path, &cert).await?);
            }
            if let Some(key) = auth.client_key.take() {
                let data = remote_file_b64(&ssh, &kubeconfig_path, &key).await?;
                auth.client_key_data = Some(data.into());
            }
            if let Some(token_file) = auth.token_file.take() {
                let token = ssh
                    .read_file(&token_file)
                    .await
                    .map_err(|e| AppError::Kube(format!("kubeconfig token file {token_file}: {e}")))?;
                auth.token = Some(String::from_utf8_lossy(&token).trim().to_string().into());
            }
        }
    }

    // Credential plugins (e.g. `aws eks get-token`) must run on the remote
    // host, where they are installed and configured, not on this machine.
    let exec_user = context.user.clone().and_then(|user| {
        let auth = kubeconfig
            .auth_infos
            .iter_mut()
            .find(|a| a.name == user)
            .and_then(|a| a.auth_info.as_mut())?;
        auth.exec.take().map(|exec| (user, exec))
    });

    // Open the tunnel last, so every early error above leaves nothing running.
    let (local_port, tunnel) = ssh.forward_local_port(api_host, api_port).await?;
    let scheme = if server.starts_with("http://") { "http" } else { "https" };
    if let Some(cluster) = kubeconfig
        .clusters
        .iter_mut()
        .find(|c| c.name == context.cluster)
        .and_then(|c| c.cluster.as_mut())
    {
        cluster.server = Some(format!("{scheme}://127.0.0.1:{local_port}{api_path}"));
    }

    let connected = async {
        let (client, exec_auth) = match exec_user {
            Some((user, exec)) => {
                let (with_token, refresh_at) = with_exec_credential(&ssh, &kubeconfig, &user, &exec).await?;
                let client = build_client(with_token).await?;
                let auth = ExecAuth { kubeconfig, user, exec, refresh_at };
                (client, Some(auth))
            }
            None => (build_client(kubeconfig).await?, None),
        };
        let version = client.apiserver_version().await.map_err(|e| {
            AppError::Kube(format!("SSH connected, but the API server at {server} did not respond: {e}"))
        })?;
        Ok::<_, AppError>((client, exec_auth, version.git_version))
    }
    .await;

    let (client, exec_auth, version) = match connected {
        Ok(v) => v,
        Err(e) => {
            tunnel.abort();
            ssh.disconnect().await;
            return Err(e);
        }
    };

    let info = ClusterInfo {
        credential_id,
        context: context_name,
        server,
        kubeconfig_path,
        version,
        default_namespace: client.default_namespace().to_string(),
    };
    Ok(Session {
        client,
        info,
        ssh,
        tunnel,
        exec_auth,
    })
}

/// Logs in over SSH with a saved credential, tunnels to the API server and
/// checks it answers. `trust_fingerprint` is set when the user has accepted
/// an unknown host key.
#[tauri::command]
pub async fn connect_cluster(
    db: State<'_, Db>,
    secrets: State<'_, Secrets>,
    cluster: State<'_, ClusterState>,
    streams: State<'_, crate::pods::LogStreams>,
    databases: State<'_, crate::database::DbSessions>,
    credential_id: i64,
    trust_fingerprint: Option<String>,
) -> AppResult<ClusterInfo> {
    let cred = {
        let conn = db.0.lock().map_err(|e| AppError::Other(e.to_string()))?;
        credentials::get(&conn, credential_id)?
    };
    let (password, passphrase) = credentials::load_secrets(secrets.0.as_ref(), credential_id)?;

    // Log streams and database tunnels ride on the old SSH session.
    crate::pods::stop_all(&streams).await;
    databases.close_all().await;
    cluster.close().await;
    let session = open_session(
        SshTarget {
            host: cred.host,
            port: cred.port,
            username: cred.username,
            auth_method: cred.auth_method,
            key_path: cred.key_path,
            password,
            passphrase,
            trusted_fingerprint: trust_fingerprint,
        },
        credential_id,
    )
    .await?;
    let info = session.info.clone();
    *cluster.0.lock().await = Some(session);
    Ok(info)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestResult {
    /// Kubernetes version, when the API server was reached.
    pub version: Option<String>,
    pub context: Option<String>,
    pub server: Option<String>,
    /// Why the API server could not be reached, when SSH login worked.
    pub kube_error: Option<String>,
}

/// "Test connection" on the login form: tries the SSH login and the API
/// server with the form's values, without saving anything, then disconnects.
/// SSH failures are returned as errors; Kubernetes failures after a good SSH
/// login come back in `kube_error`.
#[tauri::command]
pub async fn test_connection(
    db: State<'_, Db>,
    secrets: State<'_, Secrets>,
    input: credentials::SshCredentialInput,
    trust_fingerprint: Option<String>,
) -> AppResult<TestResult> {
    let t = {
        let conn = db.0.lock().map_err(|e| AppError::Other(e.to_string()))?;
        credentials::test_target(&conn, secrets.0.as_ref(), input)?
    };
    let target = SshTarget {
        host: t.host,
        port: t.port,
        username: t.username,
        auth_method: t.auth_method,
        key_path: t.key_path,
        password: t.password,
        passphrase: t.passphrase,
        trusted_fingerprint: trust_fingerprint,
    };

    match open_session(target, 0).await {
        Ok(session) => {
            session.tunnel.abort();
            session.ssh.disconnect().await;
            Ok(TestResult {
                version: Some(session.info.version),
                context: session.info.context,
                server: Some(session.info.server),
                kube_error: None,
            })
        }
        // SSH-level problems (bad password, unknown host key, ...) are errors.
        Err(e @ (AppError::Ssh(_)
        | AppError::UnknownHostKey { .. }
        | AppError::HostKeyChanged { .. }
        | AppError::Invalid(_))) => Err(e),
        // Anything later means SSH worked but Kubernetes did not.
        Err(e) => Ok(TestResult {
            version: None,
            context: None,
            server: None,
            kube_error: Some(e.to_string()),
        }),
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionStatus {
    pub connected: bool,
    /// Why the cluster could not be reached.
    pub error: Option<String>,
}

/// How long the health probe may take before the link counts as down. A dead
/// SSH connection usually hangs instead of failing.
const PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(8);

/// Checks that the API server still answers through the SSH tunnel. Failures
/// are reported in the result, not as an error, so the UI can show them.
#[tauri::command]
pub async fn connection_status(cluster: State<'_, ClusterState>) -> AppResult<ConnectionStatus> {
    let probe = async {
        let client = cluster.client().await?;
        client.apiserver_version().await?;
        Ok::<(), AppError>(())
    };
    let error = match tokio::time::timeout(PROBE_TIMEOUT, probe).await {
        Ok(Ok(())) => None,
        Ok(Err(e)) => Some(e.to_string()),
        Err(_) => Some(format!("no answer from the cluster within {} seconds", PROBE_TIMEOUT.as_secs())),
    };
    Ok(ConnectionStatus { connected: error.is_none(), error })
}

#[tauri::command]
pub async fn disconnect_cluster(
    cluster: State<'_, ClusterState>,
    streams: State<'_, crate::pods::LogStreams>,
    databases: State<'_, crate::database::DbSessions>,
) -> AppResult<()> {
    crate::pods::stop_all(&streams).await;
    databases.close_all().await;
    cluster.close().await;
    Ok(())
}

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthCheck {
    pub name: String,
    pub ok: bool,
    pub detail: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeSummary {
    pub name: String,
    pub ready: bool,
    pub roles: Vec<String>,
    pub kubelet_version: String,
    /// Allocatable CPU in cores.
    pub cpu_allocatable: f64,
    /// Allocatable memory in bytes.
    pub memory_allocatable: f64,
    /// Current usage from metrics-server, if available.
    pub cpu_usage: Option<f64>,
    pub memory_usage: Option<f64>,
    pub pods: usize,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PodCounts {
    pub total: usize,
    pub running: usize,
    pub pending: usize,
    pub succeeded: usize,
    pub failed: usize,
    pub unknown: usize,
    /// Pods with a container waiting in CrashLoopBackOff / ImagePullBackOff etc.
    pub unhealthy: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NamespaceSummary {
    pub name: String,
    pub pods: usize,
    pub running: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Overview {
    /// "healthy" | "degraded" | "unhealthy"
    pub status: &'static str,
    pub checks: Vec<HealthCheck>,
    pub nodes: Vec<NodeSummary>,
    pub pods: PodCounts,
    pub namespaces: Vec<NamespaceSummary>,
    /// None when metrics-server is not reachable; see `metrics_error`.
    pub cpu_usage: Option<f64>,
    pub memory_usage: Option<f64>,
    pub cpu_allocatable: f64,
    pub memory_allocatable: f64,
    pub metrics_error: Option<String>,
}

/// Parses a Kubernetes CPU quantity into cores ("250m" -> 0.25).
pub fn parse_cpu(q: &str) -> f64 {
    let q = q.trim();
    let (num, scale) = match q.chars().last() {
        Some('n') => (&q[..q.len() - 1], 1e-9),
        Some('u') => (&q[..q.len() - 1], 1e-6),
        Some('m') => (&q[..q.len() - 1], 1e-3),
        _ => (q, 1.0),
    };
    num.parse::<f64>().map(|n| n * scale).unwrap_or(0.0)
}

/// Parses a Kubernetes memory quantity into bytes ("128Mi" -> 134217728).
pub fn parse_memory(q: &str) -> f64 {
    let q = q.trim();
    const SUFFIXES: &[(&str, f64)] = &[
        ("Ki", 1024.0),
        ("Mi", 1024.0 * 1024.0),
        ("Gi", 1024.0 * 1024.0 * 1024.0),
        ("Ti", 1024.0 * 1024.0 * 1024.0 * 1024.0),
        ("Pi", 1024.0 * 1024.0 * 1024.0 * 1024.0 * 1024.0),
        ("Ei", 1024.0 * 1024.0 * 1024.0 * 1024.0 * 1024.0 * 1024.0),
        ("k", 1e3),
        ("M", 1e6),
        ("G", 1e9),
        ("T", 1e12),
        ("P", 1e15),
        ("E", 1e18),
        ("m", 1e-3),
    ];
    for (suffix, scale) in SUFFIXES {
        if let Some(num) = q.strip_suffix(suffix) {
            return num.parse::<f64>().map(|n| n * scale).unwrap_or(0.0);
        }
    }
    q.parse::<f64>().unwrap_or(0.0) // plain bytes or exponent form like 1e9
}

/// Node usage from metrics.k8s.io: name -> (cpu cores, memory bytes).
async fn node_metrics(client: &Client) -> Result<BTreeMap<String, (f64, f64)>, String> {
    let req = http::Request::get("/apis/metrics.k8s.io/v1beta1/nodes")
        .body(Vec::new())
        .map_err(|e| e.to_string())?;
    let body: Value = client.request(req).await.map_err(|e| match e {
        kube::Error::Api(s) if s.code == 404 || s.code == 503 => {
            "metrics-server is not installed or not ready".to_string()
        }
        e => e.to_string(),
    })?;
    let mut out = BTreeMap::new();
    for item in body["items"].as_array().into_iter().flatten() {
        let name = item["metadata"]["name"].as_str().unwrap_or_default().to_string();
        let cpu = parse_cpu(item["usage"]["cpu"].as_str().unwrap_or("0"));
        let mem = parse_memory(item["usage"]["memory"].as_str().unwrap_or("0"));
        out.insert(name, (cpu, mem));
    }
    Ok(out)
}

#[tauri::command]
pub async fn cluster_overview(cluster: State<'_, ClusterState>) -> AppResult<Overview> {
    let client = cluster.client().await?;
    let nodes_api: Api<Node> = Api::all(client.clone());
    let pods_api: Api<Pod> = Api::all(client.clone());
    let ns_api: Api<Namespace> = Api::all(client.clone());
    let readyz = http::Request::get("/readyz?verbose")
        .body(Vec::new())
        .map_err(|e| AppError::Other(e.to_string()))?;

    let lp = ListParams::default();
    let (nodes, pods, namespaces, metrics, readyz) = tokio::join!(
        nodes_api.list(&lp),
        pods_api.list(&lp),
        ns_api.list(&lp),
        node_metrics(&client),
        client.request_text(readyz),
    );
    let (nodes, pods, namespaces) = (nodes?, pods?, namespaces?);

    // Pods
    let mut counts = PodCounts::default();
    let mut per_node: BTreeMap<String, usize> = BTreeMap::new();
    let mut per_ns: BTreeMap<String, (usize, usize)> =
        namespaces.items.iter().map(|n| (n.name_any(), (0, 0))).collect();
    for pod in &pods.items {
        counts.total += 1;
        let phase = pod.status.as_ref().and_then(|s| s.phase.as_deref()).unwrap_or("Unknown");
        match phase {
            "Running" => counts.running += 1,
            "Pending" => counts.pending += 1,
            "Succeeded" => counts.succeeded += 1,
            "Failed" => counts.failed += 1,
            _ => counts.unknown += 1,
        }
        let waiting_badly = pod
            .status
            .as_ref()
            .and_then(|s| s.container_statuses.as_ref())
            .into_iter()
            .flatten()
            .filter_map(|c| c.state.as_ref()?.waiting.as_ref()?.reason.as_deref())
            .any(|r| matches!(r, "CrashLoopBackOff" | "ImagePullBackOff" | "ErrImagePull" | "CreateContainerConfigError"));
        if waiting_badly || phase == "Failed" {
            counts.unhealthy += 1;
        }
        if let Some(node) = pod.spec.as_ref().and_then(|s| s.node_name.clone()) {
            *per_node.entry(node).or_default() += 1;
        }
        let entry = per_ns.entry(pod.namespace().unwrap_or_default()).or_default();
        entry.0 += 1;
        if phase == "Running" {
            entry.1 += 1;
        }
    }

    // Nodes
    let (metrics, metrics_error) = match metrics {
        Ok(m) => (Some(m), None),
        Err(e) => (None, Some(e)),
    };
    let nodes: Vec<NodeSummary> = nodes
        .items
        .iter()
        .map(|n| {
            let name = n.name_any();
            let status = n.status.as_ref();
            let ready = status
                .and_then(|s| s.conditions.as_ref())
                .into_iter()
                .flatten()
                .any(|c| c.type_ == "Ready" && c.status == "True");
            let alloc = status.and_then(|s| s.allocatable.as_ref());
            let roles = n
                .labels()
                .keys()
                .filter_map(|k| k.strip_prefix("node-role.kubernetes.io/"))
                .map(str::to_string)
                .collect();
            let usage = metrics.as_ref().and_then(|m| m.get(&name));
            NodeSummary {
                ready,
                roles,
                kubelet_version: status
                    .and_then(|s| s.node_info.as_ref())
                    .map(|i| i.kubelet_version.clone())
                    .unwrap_or_default(),
                cpu_allocatable: alloc.and_then(|a| a.get("cpu")).map(|q| parse_cpu(&q.0)).unwrap_or(0.0),
                memory_allocatable: alloc
                    .and_then(|a| a.get("memory"))
                    .map(|q| parse_memory(&q.0))
                    .unwrap_or(0.0),
                cpu_usage: usage.map(|u| u.0),
                memory_usage: usage.map(|u| u.1),
                pods: per_node.get(&name).copied().unwrap_or(0),
                name,
            }
        })
        .collect();

    let cpu_allocatable = nodes.iter().map(|n| n.cpu_allocatable).sum();
    let memory_allocatable = nodes.iter().map(|n| n.memory_allocatable).sum();
    let (cpu_usage, memory_usage) = if metrics.is_some() {
        (
            Some(nodes.iter().filter_map(|n| n.cpu_usage).sum()),
            Some(nodes.iter().filter_map(|n| n.memory_usage).sum()),
        )
    } else {
        (None, None)
    };

    // Health
    let ready_nodes = nodes.iter().filter(|n| n.ready).count();
    let api_ok = readyz.is_ok();
    let checks = vec![
        HealthCheck {
            name: "API server".into(),
            ok: api_ok,
            detail: readyz.err().map(|e| e.to_string()),
        },
        HealthCheck {
            name: "Nodes ready".into(),
            ok: ready_nodes == nodes.len() && !nodes.is_empty(),
            detail: Some(format!("{ready_nodes}/{} ready", nodes.len())),
        },
        HealthCheck {
            name: "Pods healthy".into(),
            ok: counts.unhealthy == 0,
            detail: Some(format!("{} failing or crash-looping", counts.unhealthy)),
        },
    ];
    let status = if !api_ok || ready_nodes == 0 {
        "unhealthy"
    } else if checks.iter().all(|c| c.ok) {
        "healthy"
    } else {
        "degraded"
    };

    let mut namespaces: Vec<NamespaceSummary> = per_ns
        .into_iter()
        .map(|(name, (pods, running))| NamespaceSummary { name, pods, running })
        .collect();
    namespaces.sort_by(|a, b| b.pods.cmp(&a.pods).then(a.name.cmp(&b.name)));

    Ok(Overview {
        status,
        checks,
        nodes,
        pods: counts,
        namespaces,
        cpu_usage,
        memory_usage,
        cpu_allocatable,
        memory_allocatable,
        metrics_error,
    })
}

// ---------------------------------------------------------------------------
// Resource lists
// ---------------------------------------------------------------------------

async fn list_namespaced<K>(client: Client, namespace: Option<&str>) -> AppResult<Vec<Value>>
where
    K: Resource<Scope = k8s_openapi::NamespaceResourceScope>
        + Clone
        + DeserializeOwned
        + Serialize
        + std::fmt::Debug,
    <K as Resource>::DynamicType: Default,
{
    let api: Api<K> = match namespace {
        Some(ns) => Api::namespaced(client, ns),
        None => Api::all(client),
    };
    let list = api.list(&ListParams::default()).await?;
    list.items
        .into_iter()
        .map(|mut item| {
            // Large and not useful for display.
            item.meta_mut().managed_fields = None;
            serde_json::to_value(item).map_err(|e| AppError::Other(e.to_string()))
        })
        .collect()
}

/// `kubectl apply` keeps a full copy of the object here, values included.
const LAST_APPLIED: &str = "kubectl.kubernetes.io/last-applied-configuration";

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

fn namespaced_api<K>(client: Client, namespace: Option<&str>) -> Api<K>
where
    K: Resource<Scope = k8s_openapi::NamespaceResourceScope>,
    <K as Resource>::DynamicType: Default,
{
    match namespace {
        Some(ns) => Api::namespaced(client, ns),
        None => Api::all(client),
    }
}

async fn list_config_maps(client: Client, namespace: Option<&str>) -> AppResult<Vec<Value>> {
    let list = namespaced_api::<ConfigMap>(client, namespace).list(&ListParams::default()).await?;
    Ok(list
        .items
        .into_iter()
        .map(|c| {
            let text = c.data.unwrap_or_default().into_iter().map(|(k, v)| (k, v.len()));
            let binary = c.binary_data.unwrap_or_default().into_iter().map(|(k, v)| (k, v.0.len()));
            key_summary(c.metadata, None, c.immutable, text.chain(binary))
        })
        .collect())
}

async fn list_secrets(client: Client, namespace: Option<&str>) -> AppResult<Vec<Value>> {
    let list = namespaced_api::<Secret>(client, namespace).list(&ListParams::default()).await?;
    Ok(list
        .items
        .into_iter()
        .map(|s| {
            let keys = s.data.unwrap_or_default().into_iter().map(|(k, v)| (k, v.0.len()));
            key_summary(s.metadata, s.type_, s.immutable, keys)
        })
        .collect())
}

/// Lists one kind of resource as raw Kubernetes JSON objects (ConfigMaps and
/// Secrets as key summaries without values). `namespace: None`
/// means all namespaces.
#[tauri::command]
pub async fn list_resources(
    cluster: State<'_, ClusterState>,
    kind: String,
    namespace: Option<String>,
) -> AppResult<Vec<Value>> {
    let client = cluster.client().await?;
    let ns = namespace.as_deref().filter(|n| !n.is_empty());
    match kind.as_str() {
        "pods" => list_namespaced::<Pod>(client, ns).await,
        "deployments" => list_namespaced::<Deployment>(client, ns).await,
        "statefulsets" => list_namespaced::<StatefulSet>(client, ns).await,
        "daemonsets" => list_namespaced::<DaemonSet>(client, ns).await,
        "replicasets" => list_namespaced::<ReplicaSet>(client, ns).await,
        "jobs" => list_namespaced::<Job>(client, ns).await,
        "cronjobs" => list_namespaced::<CronJob>(client, ns).await,
        "services" => list_namespaced::<Service>(client, ns).await,
        "ingresses" => list_namespaced::<Ingress>(client, ns).await,
        "networkpolicies" => list_namespaced::<NetworkPolicy>(client, ns).await,
        "endpointslices" => list_namespaced::<EndpointSlice>(client, ns).await,
        "configmaps" => list_config_maps(client, ns).await,
        "secrets" => list_secrets(client, ns).await,
        "horizontalpodautoscalers" => list_namespaced::<HorizontalPodAutoscaler>(client, ns).await,
        "persistentvolumeclaims" => list_namespaced::<PersistentVolumeClaim>(client, ns).await,
        // Cluster-scoped: the namespace does not apply.
        "persistentvolumes" => {
            let list = Api::<PersistentVolume>::all(client).list(&ListParams::default()).await?;
            list.items
                .into_iter()
                .map(|mut item| {
                    item.meta_mut().managed_fields = None;
                    serde_json::to_value(item).map_err(|e| AppError::Other(e.to_string()))
                })
                .collect()
        }
        "namespaces" => {
            let list = Api::<Namespace>::all(client).list(&ListParams::default()).await?;
            Ok(list.items.into_iter().map(|n| Value::String(n.name_any())).collect())
        }
        other => Err(AppError::Invalid(format!("unsupported resource kind: {other}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_summaries_carry_no_values() {
        let secret: Secret = serde_json::from_value(serde_json::json!({
            "metadata": {
                "name": "db",
                "annotations": { LAST_APPLIED: "{\"data\":{\"password\":\"aHVudGVyMg==\"}}", "team": "payments" },
            },
            "type": "Opaque",
            "data": { "password": "aHVudGVyMg==", "user": "YWRtaW4=" },
        }))
        .unwrap();
        let keys = secret.data.clone().unwrap().into_iter().map(|(k, v)| (k, v.0.len()));
        let summary = key_summary(secret.metadata, secret.type_, secret.immutable, keys);
        let text = summary.to_string();
        assert!(!text.contains("aHVudGVyMg") && !text.contains("hunter2"), "{text}");
        assert_eq!(summary["keys"], serde_json::json!([{ "name": "password", "bytes": 7 }, { "name": "user", "bytes": 5 }]));
        assert_eq!(summary["metadata"]["annotations"], serde_json::json!({ "team": "payments" }));
        assert_eq!(summary["type"], "Opaque");
        assert_eq!(summary["immutable"], false);
    }

    #[test]
    fn parses_quantities() {
        assert_eq!(parse_cpu("250m"), 0.25);
        assert_eq!(parse_cpu("2"), 2.0);
        assert!((parse_cpu("1500000n") - 0.0015).abs() < 1e-12);
        assert_eq!(parse_memory("128Mi"), 128.0 * 1024.0 * 1024.0);
        assert_eq!(parse_memory("1G"), 1e9);
        assert_eq!(parse_memory("1e9"), 1e9);
        assert_eq!(parse_memory("16318180Ki"), 16318180.0 * 1024.0);
    }

    #[test]
    fn splits_server_urls() {
        assert_eq!(
            split_server("https://10.0.0.5:6443").unwrap(),
            ("10.0.0.5".into(), 6443, String::new())
        );
        assert_eq!(
            split_server("https://k8s.example.com").unwrap(),
            ("k8s.example.com".into(), 443, String::new())
        );
        assert_eq!(
            split_server("https://[::1]:6443/prefix/").unwrap(),
            ("::1".into(), 6443, "/prefix".into())
        );
    }
}

#[cfg(test)]
mod exec_tests {
    use super::*;

    #[test]
    fn builds_remote_exec_plugin_command() {
        let exec: ExecConfig = serde_json::from_value(serde_json::json!({
            "apiVersion": "client.authentication.k8s.io/v1beta1",
            "command": "aws",
            "args": ["--region", "us-east-1", "eks", "get-token", "--cluster-name", "it's-prod"],
            "env": [{ "name": "AWS_PROFILE", "value": "prod" }, { "name": "BAD;NAME", "value": "x" }],
        }))
        .unwrap();
        let cmd = exec_plugin_command(&exec).unwrap();
        assert!(cmd.starts_with("sh -lc "));
        assert!(cmd.ends_with(" </dev/null"));
        assert!(cmd.contains("AWS_PROFILE="));
        assert!(!cmd.contains("BAD;NAME"), "unsafe env names are dropped");
        assert!(cmd.contains("get-token"));
    }
}

