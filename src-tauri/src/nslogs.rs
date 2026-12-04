//! Logs of a whole namespace: recent output of every container of every pod
//! (or of chosen pods), merged into one timeline.
//!
//! Each container is read separately with Kubernetes' own timestamps, then
//! the lines are ordered by time. Everything is capped (lines per container,
//! bytes per container, lines in total) so a noisy namespace can't exhaust
//! memory; when a cap is hit the newest lines are kept and the result says so.

use chrono::DateTime;
use futures::{stream, StreamExt};
use k8s_openapi::api::core::v1::Pod;
use kube::{
    api::{Api, ListParams, LogParams},
    ResourceExt,
};
use serde::Serialize;
use tauri::State;

use crate::{
    cluster::ClusterState,
    error::{AppError, AppResult},
};

/// Longest period that can be asked for.
const MAX_SINCE_SECONDS: i64 = 24 * 60 * 60;
/// Newest lines kept per container.
const MAX_CONTAINER_LINES: i64 = 5_000;
const MAX_CONTAINER_BYTES: i64 = 4 * 1024 * 1024;
/// Newest lines kept overall.
const MAX_TOTAL_LINES: usize = 50_000;
/// Containers read at the same time.
const CONCURRENCY: usize = 8;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NamespaceLogs {
    /// Where lines come from: `pod` or `pod/container`.
    pub sources: Vec<String>,
    /// Short name of each source for display: the workload's name instead of
    /// the pod's generated one (`invest`, not `invest-997798db9-t684`).
    pub source_labels: Vec<String>,
    /// Lines in time order, each starting with its RFC 3339 timestamp.
    pub lines: Vec<String>,
    /// For each line, the index of its source in `sources`.
    pub line_sources: Vec<u32>,
    /// A cap was hit, so older lines are missing.
    pub truncated: bool,
    /// Containers that could not be read, with the reason.
    pub skipped: Vec<String>,
    pub pods: usize,
    pub containers: usize,
}

/// The name of what runs the pod, without the suffixes Kubernetes generates:
/// the Deployment for `web-7d9f8c6b5-x2x4z`, the StatefulSet for `db-0`, the
/// DaemonSet or Job for `agent-k8xzp`. A pod without a controller keeps its name.
fn workload_name(pod: &Pod) -> String {
    let name = pod.name_any();
    let Some(owner) = pod.metadata.owner_references.iter().flatten().find(|o| o.controller == Some(true)) else {
        return name;
    };
    if owner.kind != "ReplicaSet" {
        return owner.name.clone();
    }
    // A Deployment's ReplicaSet is `<deployment>-<pod-template-hash>`.
    let hash = pod.metadata.labels.as_ref().and_then(|l| l.get("pod-template-hash"));
    hash.and_then(|h| owner.name.strip_suffix(&format!("-{h}")))
        .or_else(|| owner.name.rsplit_once('-').map(|(base, _)| base))
        .filter(|base| !base.is_empty())
        .unwrap_or(&owner.name)
        .to_string()
}

/// Nanoseconds since the epoch of the timestamp a log line starts with.
fn line_time(line: &str) -> Option<i64> {
    let stamp = line.split(' ').next()?;
    DateTime::parse_from_rfc3339(stamp).ok()?.timestamp_nanos_opt()
}

/// Merges per-source log text into one timeline. A line without a timestamp
/// (it should not happen) stays right after the line before it. Returns the
/// lines, each line's source index, and whether older lines were dropped.
fn merge(logs: Vec<(u32, String)>, max_lines: usize) -> (Vec<String>, Vec<u32>, bool) {
    let mut all: Vec<(i64, u32, String)> = Vec::new();
    for (source, text) in logs {
        let mut last = i64::MIN;
        for line in text.lines() {
            if line.is_empty() {
                continue;
            }
            last = line_time(line).unwrap_or(last);
            all.push((last, source, line.to_string()));
        }
    }
    // Stable: lines of one source with equal times keep their order.
    all.sort_by_key(|(time, _, _)| *time);
    let truncated = all.len() > max_lines;
    if truncated {
        all.drain(..all.len() - max_lines);
    }
    let mut lines = Vec::with_capacity(all.len());
    let mut line_sources = Vec::with_capacity(all.len());
    for (_, source, line) in all {
        lines.push(line);
        line_sources.push(source);
    }
    (lines, line_sources, truncated)
}

/// Fetches the last `since_seconds` of logs of every container in the
/// namespace, or only of the named pods when `pods` is given and not empty.
#[tauri::command]
pub async fn namespace_logs(
    cluster: State<'_, ClusterState>,
    namespace: String,
    since_seconds: i64,
    pods: Option<Vec<String>>,
) -> AppResult<NamespaceLogs> {
    if namespace.is_empty() {
        return Err(AppError::Invalid("Pick a namespace to read logs from".into()));
    }
    let since_seconds = since_seconds.clamp(1, MAX_SINCE_SECONDS);
    let api: Api<Pod> = Api::namespaced(cluster.client().await?, &namespace);
    let wanted = pods.filter(|p| !p.is_empty());
    let mut found: Vec<Pod> = api.list(&ListParams::default()).await?.items;
    if let Some(wanted) = &wanted {
        found.retain(|p| wanted.contains(&p.name_any()));
    }
    found.sort_by_key(|p| p.name_any());

    // One source per container; the container name is left out when the pod
    // has only one.
    let mut sources: Vec<String> = Vec::new();
    let mut source_labels: Vec<String> = Vec::new();
    let mut targets: Vec<(u32, String, String)> = Vec::new();
    for pod in &found {
        let spec = pod.spec.clone().unwrap_or_default();
        let containers: Vec<String> = spec
            .init_containers
            .iter()
            .flatten()
            .chain(spec.containers.iter())
            .map(|c| c.name.clone())
            .collect();
        for container in &containers {
            let named = |name: String| if containers.len() == 1 { name } else { format!("{name}/{container}") };
            targets.push((sources.len() as u32, pod.name_any(), container.clone()));
            sources.push(named(pod.name_any()));
            source_labels.push(named(workload_name(pod)));
        }
    }

    let results: Vec<(u32, Result<String, kube::Error>)> = stream::iter(targets)
        .map(|(source, pod, container)| {
            let api = api.clone();
            async move {
                let lp = LogParams {
                    container: Some(container),
                    timestamps: true,
                    since_seconds: Some(since_seconds),
                    tail_lines: Some(MAX_CONTAINER_LINES),
                    limit_bytes: Some(MAX_CONTAINER_BYTES),
                    ..Default::default()
                };
                (source, api.logs(&pod, &lp).await)
            }
        })
        .buffer_unordered(CONCURRENCY)
        .collect()
        .await;

    let mut logs = Vec::new();
    let mut skipped = Vec::new();
    let mut truncated = false;
    for (source, result) in results {
        match result {
            Ok(text) => {
                truncated |= text.lines().count() as i64 >= MAX_CONTAINER_LINES
                    || text.len() as i64 >= MAX_CONTAINER_BYTES;
                logs.push((source, text));
            }
            // Usually a container that has not started yet.
            Err(kube::Error::Api(s)) => skipped.push(format!("{}: {}", sources[source as usize], s.message)),
            Err(e) => skipped.push(format!("{}: {e}", sources[source as usize])),
        }
    }
    // Fetch order is arbitrary; make ties between sources deterministic.
    logs.sort_by_key(|(source, _)| *source);
    skipped.sort();

    let containers = sources.len();
    let (lines, line_sources, cut) = merge(logs, MAX_TOTAL_LINES);
    Ok(NamespaceLogs {
        sources,
        source_labels,
        lines,
        line_sources,
        truncated: truncated || cut,
        skipped,
        pods: found.len(),
        containers,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_pods_after_their_workload() {
        let pod = |name: &str, owner: Option<(&str, &str)>, hash: Option<&str>| -> Pod {
            serde_json::from_value(serde_json::json!({
                "metadata": {
                    "name": name,
                    "labels": hash.map(|h| serde_json::json!({ "pod-template-hash": h })),
                    "ownerReferences": owner.map(|(kind, owner)| serde_json::json!([
                        { "apiVersion": "v1", "kind": kind, "name": owner, "uid": "u", "controller": true }
                    ])),
                },
            }))
            .unwrap()
        };
        let rs = Some(("ReplicaSet", "invest-997798db9"));
        assert_eq!(workload_name(&pod("invest-997798db9-t684", rs, Some("997798db9"))), "invest");
        assert_eq!(workload_name(&pod("invest-997798db9-t684", rs, None)), "invest");
        assert_eq!(workload_name(&pod("in-invest-api-5d4f-abcde", Some(("ReplicaSet", "in-invest-api-5d4f")), Some("5d4f"))), "in-invest-api");
        assert_eq!(workload_name(&pod("db-0", Some(("StatefulSet", "db")), None)), "db");
        assert_eq!(workload_name(&pod("agent-k8xzp", Some(("DaemonSet", "agent")), None)), "agent");
        assert_eq!(workload_name(&pod("debug-shell", None, None)), "debug-shell");
    }

    #[test]
    fn merges_sources_by_time() {
        let a = "2026-01-01T10:00:00.100000000Z a1\n2026-01-01T10:00:02.000000000Z a2\n";
        let b = "2026-01-01T10:00:01Z b1\ncontinuation without a stamp\n2026-01-01T12:00:03+02:00 b2\n";
        let (lines, sources, truncated) = merge(vec![(0, a.into()), (1, b.into())], 100);
        let text: Vec<&str> = lines.iter().map(|l| l.rsplit(' ').next().unwrap()).collect();
        assert_eq!(text, ["a1", "b1", "stamp", "a2", "b2"]);
        assert_eq!(sources, [0, 1, 1, 0, 1]);
        assert!(!truncated);
    }

    #[test]
    fn keeps_the_newest_lines_when_over_the_cap() {
        let a = "2026-01-01T10:00:00Z old\n2026-01-01T10:00:05Z new\n";
        let b = "2026-01-01T10:00:03Z mid\n";
        let (lines, sources, truncated) = merge(vec![(0, a.into()), (1, b.into())], 2);
        assert_eq!(lines, ["2026-01-01T10:00:03Z mid", "2026-01-01T10:00:05Z new"]);
        assert_eq!(sources, [1, 0]);
        assert!(truncated);
    }

    #[test]
    fn equal_times_keep_each_sources_order() {
        let a = "2026-01-01T10:00:00Z first\n2026-01-01T10:00:00Z second\n";
        let (lines, _, _) = merge(vec![(0, a.into())], 10);
        assert!(lines[0].ends_with("first") && lines[1].ends_with("second"));
    }
}
