//! Editing a pod's environment variables (dev and staging namespaces only).
//!
//! A pod's env can't be changed in place, and pods are replaced all the time,
//! so edits go to what owns the pod:
//! - literal variables → the owning Deployment / StatefulSet / DaemonSet's pod
//!   template (Kubernetes then rolls out new pods);
//! - secret-backed variables → the referenced Secret's key, followed by a
//!   rollout restart of the workload (env is read at container start);
//! - configmap-backed variables → the referenced ConfigMap's key, likewise
//!   followed by a rollout restart.
//!
//! Changes are sent as strategic-merge patches containing only the edited
//! entries, with the workload's resourceVersion as a precondition, so fields
//! this app doesn't model are never dropped and concurrent edits are refused.

use std::collections::BTreeMap;

use base64::Engine;
use k8s_openapi::{
    api::{
        apps::v1::{DaemonSet, Deployment, ReplicaSet, StatefulSet},
        core::v1::{ConfigMap, Container, Pod, PodTemplateSpec, Secret},
    },
    apimachinery::pkg::apis::meta::v1::ObjectMeta,
};
use kube::{
    api::{Api, Patch, PatchParams},
    Client,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::State;

use crate::{
    cluster::ClusterState,
    error::{AppError, AppResult},
    pods::is_dev_or_staging,
};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum WorkloadKind {
    Deployment,
    StatefulSet,
    DaemonSet,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditTarget {
    pub kind: WorkloadKind,
    pub name: String,
    /// "Helm", "Argo CD", "Flux" … when another tool appears to manage the
    /// workload and may overwrite manual changes.
    pub managed_by: Option<String>,
}

/// Detects deployment tools from the usual labels / annotations.
pub(crate) fn managed_by(meta: &ObjectMeta) -> Option<String> {
    let labels = meta.labels.clone().unwrap_or_default();
    let annotations = meta.annotations.clone().unwrap_or_default();
    let has = |m: &BTreeMap<String, String>, k: &str| m.contains_key(k);
    if has(&annotations, "argocd.argoproj.io/tracking-id") || has(&labels, "argocd.argoproj.io/instance") {
        return Some("Argo CD".into());
    }
    if labels.keys().chain(annotations.keys()).any(|k| k.contains("toolkit.fluxcd.io")) {
        return Some("Flux".into());
    }
    if has(&annotations, "meta.helm.sh/release-name")
        || labels.get("app.kubernetes.io/managed-by").is_some_and(|v| v.eq_ignore_ascii_case("helm"))
        || has(&labels, "helm.sh/chart")
    {
        return Some("Helm".into());
    }
    labels
        .get("app.kubernetes.io/managed-by")
        .filter(|v| !v.is_empty())
        .cloned()
}

pub(crate) fn controller_of(meta: &ObjectMeta) -> Option<(String, String)> {
    meta.owner_references
        .as_ref()?
        .iter()
        .find(|o| o.controller == Some(true))
        .map(|o| (o.kind.clone(), o.name.clone()))
}

/// A workload with what editing needs from it.
pub(crate) struct Workload {
    pub(crate) kind: WorkloadKind,
    pub(crate) name: String,
    pub(crate) meta: ObjectMeta,
    pub(crate) template: PodTemplateSpec,
}

async fn get_workload(client: &Client, ns: &str, kind: WorkloadKind, name: &str) -> AppResult<Workload> {
    let (meta, template) = match kind {
        WorkloadKind::Deployment => {
            let d = Api::<Deployment>::namespaced(client.clone(), ns).get(name).await?;
            (d.metadata, d.spec.map(|s| s.template))
        }
        WorkloadKind::StatefulSet => {
            let s = Api::<StatefulSet>::namespaced(client.clone(), ns).get(name).await?;
            (s.metadata, s.spec.map(|s| s.template))
        }
        WorkloadKind::DaemonSet => {
            let d = Api::<DaemonSet>::namespaced(client.clone(), ns).get(name).await?;
            (d.metadata, d.spec.map(|s| s.template))
        }
    };
    Ok(Workload {
        kind,
        name: name.to_string(),
        meta,
        template: template.unwrap_or_default(),
    })
}

/// Finds the Deployment / StatefulSet / DaemonSet that manages a pod.
pub(crate) async fn owning_workload(client: &Client, ns: &str, pod: &str) -> AppResult<Workload> {
    let pod = Api::<Pod>::namespaced(client.clone(), ns).get(pod).await?;
    let (kind, name) = controller_of(&pod.metadata).ok_or_else(|| {
        AppError::Invalid(
            "This pod has no controller (it was created directly), so there is nothing to make the change persist on."
                .into(),
        )
    })?;
    match kind.as_str() {
        "ReplicaSet" => {
            let rs = Api::<ReplicaSet>::namespaced(client.clone(), ns).get(&name).await?;
            match controller_of(&rs.metadata) {
                Some((k, d)) if k == "Deployment" => get_workload(client, ns, WorkloadKind::Deployment, &d).await,
                _ => Err(AppError::Invalid(format!(
                    "Pod is managed by ReplicaSet {name} without a Deployment; editing it would not update running pods."
                ))),
            }
        }
        "StatefulSet" => get_workload(client, ns, WorkloadKind::StatefulSet, &name).await,
        "DaemonSet" => get_workload(client, ns, WorkloadKind::DaemonSet, &name).await,
        other => Err(AppError::Invalid(format!(
            "Editing environment variables of pods owned by a {other} is not supported."
        ))),
    }
}

pub(crate) fn require_dev_or_staging(namespace: &str) -> AppResult<()> {
    if is_dev_or_staging(namespace) {
        Ok(())
    } else {
        Err(AppError::Forbidden(format!(
            "Environment variables can only be edited in dev and staging namespaces (a name part that is \"dev\" or \"staging\"); {namespace} is not one."
        )))
    }
}

/// What editing this pod's env would change, for the UI to show beforehand.
#[tauri::command]
pub async fn env_edit_target(
    cluster: State<'_, ClusterState>,
    namespace: String,
    pod: String,
) -> AppResult<EditTarget> {
    require_dev_or_staging(&namespace)?;
    let client = cluster.client().await?;
    let w = owning_workload(&client, &namespace, &pod).await?;
    Ok(EditTarget {
        kind: w.kind,
        managed_by: managed_by(&w.meta),
        name: w.name,
    })
}

/// A configmap-backed environment variable with its current value.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigEnv {
    /// Environment variable name as the container sees it.
    pub name: String,
    pub config_map: String,
    pub key: String,
    /// None when the ConfigMap or key does not exist (e.g. an optional ref).
    pub value: Option<String>,
    /// Set when the variable comes from `envFrom` (all keys of a ConfigMap).
    pub from_env_from: bool,
    /// The ConfigMap is marked `immutable` and can't be changed.
    pub immutable: bool,
}

/// Resolves the configmap-backed environment variables of one container:
/// `env[].valueFrom.configMapKeyRef` and `envFrom[].configMapRef` (every key
/// of `data`; `binaryData` is never exposed as environment). Used by the env
/// editor, so limited to dev and staging namespaces like editing itself.
#[tauri::command]
pub async fn container_config_values(
    cluster: State<'_, ClusterState>,
    namespace: String,
    pod: String,
    container: String,
) -> AppResult<Vec<ConfigEnv>> {
    require_dev_or_staging(&namespace)?;
    let client = cluster.client().await?;
    let spec = Api::<Pod>::namespaced(client.clone(), &namespace)
        .get(&pod)
        .await?
        .spec
        .unwrap_or_default();
    let c: Container = spec
        .containers
        .into_iter()
        .chain(spec.init_containers.unwrap_or_default())
        .find(|c| c.name == container)
        .ok_or_else(|| AppError::NotFound(format!("container {container} in pod {pod}")))?;

    let api: Api<ConfigMap> = Api::namespaced(client, &namespace);
    let mut cache: BTreeMap<String, Option<ConfigMap>> = BTreeMap::new();
    let mut names: Vec<String> = c
        .env_from
        .iter()
        .flatten()
        .filter_map(|f| f.config_map_ref.as_ref().map(|r| r.name.clone()))
        .chain(c.env.iter().flatten().filter_map(|e| {
            e.value_from.as_ref()?.config_map_key_ref.as_ref().map(|r| r.name.clone())
        }))
        .collect();
    names.sort();
    names.dedup();
    for name in names {
        let cm = api.get_opt(&name).await.map_err(|e| match e {
            kube::Error::Api(s) if s.code == 403 => AppError::Forbidden(format!(
                "Your cluster user is not allowed to read configmap {name} in {namespace}."
            )),
            e => e.into(),
        })?;
        cache.insert(name, cm);
    }
    let immutable = |name: &str| cache.get(name).and_then(|c| c.as_ref()).and_then(|c| c.immutable).unwrap_or(false);
    let data = |name: &str| cache.get(name).and_then(|c| c.as_ref()).and_then(|c| c.data.clone()).unwrap_or_default();

    let mut out = Vec::new();
    for from in c.env_from.unwrap_or_default() {
        let Some(r) = from.config_map_ref else { continue };
        let prefix = from.prefix.unwrap_or_default();
        for (key, value) in data(&r.name) {
            out.push(ConfigEnv {
                name: format!("{prefix}{key}"),
                config_map: r.name.clone(),
                key,
                value: Some(value),
                from_env_from: true,
                immutable: immutable(&r.name),
            });
        }
    }
    for env in c.env.unwrap_or_default() {
        let Some(r) = env.value_from.and_then(|v| v.config_map_key_ref) else { continue };
        out.push(ConfigEnv {
            name: env.name,
            value: data(&r.name).remove(&r.key),
            immutable: immutable(&r.name),
            config_map: r.name,
            key: r.key,
            from_env_from: false,
        });
    }
    Ok(out)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum EnvChange {
    /// Add or update a literal `name=value` variable.
    SetValue { name: String, value: String },
    /// Remove a variable entry (literal or reference) by name.
    Remove { name: String },
    /// Update one key of a Secret the container already references.
    SetSecret { secret: String, key: String, value: String },
    /// Update one key of a ConfigMap the container already references.
    SetConfigMap { config_map: String, key: String, value: String },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvUpdateResult {
    pub kind: WorkloadKind,
    pub name: String,
    pub secrets_updated: Vec<String>,
    pub config_maps_updated: Vec<String>,
    /// Pods are being replaced with the new environment.
    pub restarted: bool,
}

fn valid_env_name(name: &str) -> bool {
    let mut chars = name.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_alphabetic() || c == '_' || c == '-' || c == '.')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.')
}

/// New values per key, per Secret / ConfigMap name.
type KeyUpdates = BTreeMap<String, BTreeMap<String, String>>;

/// Checks the changes against the container and splits them into the env
/// patch entries, secret updates and configmap updates.
fn plan(container: &Container, changes: &[EnvChange]) -> AppResult<(Vec<Value>, KeyUpdates, KeyUpdates)> {
    let env = container.env.clone().unwrap_or_default();
    let referenced_secrets: Vec<String> = env
        .iter()
        .filter_map(|e| e.value_from.as_ref()?.secret_key_ref.as_ref().map(|r| r.name.clone()))
        .chain(
            container
                .env_from
                .iter()
                .flatten()
                .filter_map(|f| f.secret_ref.as_ref().map(|r| r.name.clone())),
        )
        .collect();

    let referenced_config_maps: Vec<String> = env
        .iter()
        .filter_map(|e| e.value_from.as_ref()?.config_map_key_ref.as_ref().map(|r| r.name.clone()))
        .chain(
            container
                .env_from
                .iter()
                .flatten()
                .filter_map(|f| f.config_map_ref.as_ref().map(|r| r.name.clone())),
        )
        .collect();

    let mut entries = Vec::new();
    let mut secrets = KeyUpdates::new();
    let mut config_maps = KeyUpdates::new();
    for change in changes {
        match change {
            EnvChange::SetValue { name, value } => {
                if !valid_env_name(name) {
                    return Err(AppError::Invalid(format!("\"{name}\" is not a valid environment variable name")));
                }
                if env.iter().any(|e| &e.name == name && e.value_from.is_some()) {
                    return Err(AppError::Invalid(format!(
                        "{name} comes from a secret or configmap; edit its source instead"
                    )));
                }
                entries.push(json!({ "name": name, "value": value }));
            }
            EnvChange::Remove { name } => {
                if !env.iter().any(|e| &e.name == name) {
                    return Err(AppError::Invalid(format!(
                        "{name} is not set directly on the container (it may come from envFrom)"
                    )));
                }
                entries.push(json!({ "name": name, "$patch": "delete" }));
            }
            EnvChange::SetSecret { secret, key, value } => {
                if !referenced_secrets.contains(secret) {
                    return Err(AppError::Forbidden(format!(
                        "Secret {secret} is not used by container {}; refusing to modify it",
                        container.name
                    )));
                }
                secrets.entry(secret.clone()).or_default().insert(key.clone(), value.clone());
            }
            EnvChange::SetConfigMap { config_map, key, value } => {
                if !referenced_config_maps.contains(config_map) {
                    return Err(AppError::Forbidden(format!(
                        "ConfigMap {config_map} is not used by container {}; refusing to modify it",
                        container.name
                    )));
                }
                config_maps.entry(config_map.clone()).or_default().insert(key.clone(), value.clone());
            }
        }
    }
    Ok((entries, secrets, config_maps))
}

pub(crate) async fn patch_workload(client: &Client, ns: &str, w: &Workload, body: &Value) -> AppResult<()> {
    let pp = PatchParams::default();
    let patch = Patch::Strategic(body);
    let res = match w.kind {
        WorkloadKind::Deployment => Api::<Deployment>::namespaced(client.clone(), ns).patch(&w.name, &pp, &patch).await.map(|_| ()),
        WorkloadKind::StatefulSet => Api::<StatefulSet>::namespaced(client.clone(), ns).patch(&w.name, &pp, &patch).await.map(|_| ()),
        WorkloadKind::DaemonSet => Api::<DaemonSet>::namespaced(client.clone(), ns).patch(&w.name, &pp, &patch).await.map(|_| ()),
    };
    res.map_err(|e| match e {
        kube::Error::Api(s) if s.code == 409 => AppError::Invalid(format!(
            "{:?} {} was changed by someone else meanwhile. Reload and try again.",
            w.kind, w.name
        )),
        kube::Error::Api(s) if s.code == 403 => AppError::Forbidden(format!(
            "Your cluster user may not modify {:?} {}: {}",
            w.kind, w.name, s.message
        )),
        e => e.into(),
    })
}

/// Applies env changes for one container of a pod's owning workload, then
/// rolls the workload so new pods pick them up.
#[tauri::command]
pub async fn update_container_env(
    cluster: State<'_, ClusterState>,
    namespace: String,
    pod: String,
    container: String,
    changes: Vec<EnvChange>,
) -> AppResult<EnvUpdateResult> {
    require_dev_or_staging(&namespace)?;
    if changes.is_empty() {
        return Err(AppError::Invalid("No changes to apply".into()));
    }
    let client = cluster.client().await?;
    let w = owning_workload(&client, &namespace, &pod).await?;

    let spec = w.template.spec.clone().unwrap_or_default();
    let (list, c) = if let Some(c) = spec.containers.iter().find(|c| c.name == container) {
        ("containers", c.clone())
    } else if let Some(c) = spec.init_containers.iter().flatten().find(|c| c.name == container) {
        ("initContainers", c.clone())
    } else {
        return Err(AppError::NotFound(format!(
            "container {container} in {:?} {}",
            w.kind, w.name
        )));
    };
    let (entries, secret_updates, config_map_updates) = plan(&c, &changes)?;

    // 0. ConfigMaps (merge patch on `data`, plain text).
    let config_maps_api: Api<ConfigMap> = Api::namespaced(client.clone(), &namespace);
    for (config_map, keys) in &config_map_updates {
        config_maps_api
            .patch(config_map, &PatchParams::default(), &Patch::Merge(json!({ "data": keys })))
            .await
            .map_err(|e| match e {
                kube::Error::Api(s) if s.code == 403 => AppError::Forbidden(format!(
                    "Your cluster user may not modify configmap {config_map}: {}",
                    s.message
                )),
                kube::Error::Api(s) if s.code == 404 => {
                    AppError::NotFound(format!("configmap {config_map} in {namespace}"))
                }
                kube::Error::Api(s) if s.code == 422 => AppError::Invalid(format!(
                    "ConfigMap {config_map} can't be changed (it may be immutable): {}",
                    s.message
                )),
                e => e.into(),
            })?;
    }

    // 1. Secrets (merge patch on `data`, values base64-encoded).
    let secrets_api: Api<Secret> = Api::namespaced(client.clone(), &namespace);
    let b64 = base64::engine::general_purpose::STANDARD;
    for (secret, keys) in &secret_updates {
        let data: BTreeMap<&String, String> = keys.iter().map(|(k, v)| (k, b64.encode(v))).collect();
        secrets_api
            .patch(secret, &PatchParams::default(), &Patch::Merge(json!({ "data": data })))
            .await
            .map_err(|e| match e {
                kube::Error::Api(s) if s.code == 403 => {
                    AppError::Forbidden(format!("Your cluster user may not modify secret {secret}: {}", s.message))
                }
                e => e.into(),
            })?;
    }

    // 2. Workload: env entries + restart annotation (always, so a pure secret
    //    or configmap change also rolls the pods). resourceVersion makes it conditional.
    let restarted_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    let mut container_patch = json!({ "name": container });
    if !entries.is_empty() {
        container_patch["env"] = Value::Array(entries);
    }
    let body = json!({
        "metadata": { "resourceVersion": w.meta.resource_version },
        "spec": { "template": {
            "metadata": { "annotations": { "kubectl.kubernetes.io/restartedAt": restarted_at } },
            "spec": { list: [container_patch] },
        }},
    });
    patch_workload(&client, &namespace, &w, &body).await?;

    Ok(EnvUpdateResult {
        kind: w.kind,
        name: w.name,
        secrets_updated: secret_updates.into_keys().collect(),
        config_maps_updated: config_map_updates.into_keys().collect(),
        restarted: true,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn container() -> Container {
        serde_json::from_value(json!({
            "name": "app",
            "env": [
                { "name": "LOG_LEVEL", "value": "info" },
                { "name": "DB_PASSWORD", "valueFrom": { "secretKeyRef": { "name": "db", "key": "password" } } },
                { "name": "REGION", "valueFrom": { "configMapKeyRef": { "name": "app-config", "key": "region" } } },
            ],
            "envFrom": [{ "secretRef": { "name": "app-secrets" } }, { "configMapRef": { "name": "shared-config" } }],
        }))
        .unwrap()
    }

    #[test]
    fn plans_literal_and_secret_changes() {
        let (entries, secrets, config_maps) = plan(
            &container(),
            &[
                EnvChange::SetValue { name: "LOG_LEVEL".into(), value: "debug".into() },
                EnvChange::SetValue { name: "NEW_FLAG".into(), value: "1".into() },
                EnvChange::SetSecret { secret: "db".into(), key: "password".into(), value: "s3cret".into() },
                EnvChange::SetSecret { secret: "app-secrets".into(), key: "API_KEY".into(), value: "k".into() },
                EnvChange::SetConfigMap { config_map: "app-config".into(), key: "region".into(), value: "eu".into() },
                EnvChange::SetConfigMap { config_map: "shared-config".into(), key: "MODE".into(), value: "x".into() },
            ],
        )
        .unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0], json!({ "name": "LOG_LEVEL", "value": "debug" }));
        assert_eq!(secrets["db"]["password"], "s3cret");
        assert_eq!(secrets["app-secrets"]["API_KEY"], "k");
        assert_eq!(config_maps["app-config"]["region"], "eu");
        assert_eq!(config_maps["shared-config"]["MODE"], "x");
    }

    #[test]
    fn refuses_unsafe_changes() {
        let c = container();
        // Secret not referenced by this container.
        assert!(plan(&c, &[EnvChange::SetSecret { secret: "other".into(), key: "x".into(), value: "y".into() }]).is_err());
        // ConfigMap not referenced by this container.
        assert!(plan(&c, &[EnvChange::SetConfigMap { config_map: "other".into(), key: "x".into(), value: "y".into() }]).is_err());
        // Overwriting a secret-backed variable with a literal.
        assert!(plan(&c, &[EnvChange::SetValue { name: "DB_PASSWORD".into(), value: "x".into() }]).is_err());
        // Invalid name.
        assert!(plan(&c, &[EnvChange::SetValue { name: "1BAD NAME".into(), value: "x".into() }]).is_err());
        // Removing something not set directly.
        assert!(plan(&c, &[EnvChange::Remove { name: "API_KEY".into() }]).is_err());
        // Removing a reference entry is allowed.
        let (entries, _, _) = plan(&c, &[EnvChange::Remove { name: "DB_PASSWORD".into() }]).unwrap();
        assert_eq!(entries[0], json!({ "name": "DB_PASSWORD", "$patch": "delete" }));
    }

    #[test]
    fn detects_managing_tools() {
        let meta = |labels: Value, annotations: Value| -> ObjectMeta {
            serde_json::from_value(json!({ "labels": labels, "annotations": annotations })).unwrap()
        };
        assert_eq!(managed_by(&meta(json!({"app.kubernetes.io/managed-by": "Helm"}), json!({}))).as_deref(), Some("Helm"));
        assert_eq!(managed_by(&meta(json!({}), json!({"argocd.argoproj.io/tracking-id": "x"}))).as_deref(), Some("Argo CD"));
        assert_eq!(managed_by(&meta(json!({"kustomize.toolkit.fluxcd.io/name": "x"}), json!({}))).as_deref(), Some("Flux"));
        assert_eq!(managed_by(&meta(json!({"app": "web"}), json!({}))), None);
    }
}

#[cfg(test)]
#[test]
fn json_key_is_the_variable_value() {
    let list = "initContainers";
    let v = json!({ "spec": { list: [1] } });
    assert!(v["spec"].get("initContainers").is_some(), "{v}");
}
