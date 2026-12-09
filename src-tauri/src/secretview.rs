//! One Secret, key by key: for the sheet opened from the Secrets list.
//!
//! - The key list (names and sizes) is available in every namespace, like the
//!   Secrets list itself.
//! - A value is sent to the webview only for the one key asked for, and only
//!   in dev and staging namespaces, the same rule as revealing a pod's secret
//!   variables.
//! - Changing a value has the same limit and happens only after the Mac's owner
//!   authenticates (Touch ID or password). That check lives in the command
//!   that writes, so the webview can't skip it.

use std::collections::BTreeMap;

use base64::Engine;
use k8s_openapi::api::core::v1::Secret;
use kube::{
    api::{Api, Patch, PatchParams},
    Client,
};
use serde::Serialize;
use serde_json::json;
use tauri::State;

use crate::{
    auth::{authenticate_owner, AuthOutcome},
    cluster::ClusterState,
    envedit::{controller_of, managed_by},
    error::{AppError, AppResult},
    pods::is_dev_or_staging,
};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretKey {
    pub name: String,
    /// Size of the decoded value.
    pub bytes: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretDetail {
    pub name: String,
    pub namespace: String,
    /// e.g. "Opaque" or "kubernetes.io/tls".
    #[serde(rename = "type")]
    pub type_: Option<String>,
    pub immutable: bool,
    /// Tool that appears to manage the Secret and may overwrite manual edits.
    pub managed_by: Option<String>,
    pub keys: Vec<SecretKey>,
    /// Values can be shown and changed here (a dev or staging namespace).
    pub values_allowed: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretValue {
    pub value: String,
    /// The value is not valid UTF-8 and is given base64-encoded.
    pub binary: bool,
}

async fn get_secret(client: Client, namespace: &str, name: &str) -> AppResult<(Api<Secret>, Secret)> {
    let api: Api<Secret> = Api::namespaced(client, namespace);
    let found = api.get_opt(name).await.map_err(|e| match e {
        kube::Error::Api(s) if s.code == 403 => AppError::Forbidden(format!(
            "Your cluster user is not allowed to read secret {name} in {namespace}."
        )),
        e => e.into(),
    })?;
    let secret = found.ok_or_else(|| AppError::NotFound(format!("secret {name} in {namespace}")))?;
    Ok((api, secret))
}

fn require_allowed(namespace: &str, what: &str) -> AppResult<()> {
    if is_dev_or_staging(namespace) {
        Ok(())
    } else {
        Err(AppError::Forbidden(format!(
            "Secret values can only be {what} in dev and staging namespaces (a name part that is \"dev\" or \"staging\"); {namespace} is not one."
        )))
    }
}

/// The value as text, or base64 when it is not UTF-8.
fn decode(bytes: &[u8]) -> SecretValue {
    match std::str::from_utf8(bytes) {
        Ok(text) => SecretValue { value: text.to_string(), binary: false },
        Err(_) => SecretValue { value: base64::engine::general_purpose::STANDARD.encode(bytes), binary: true },
    }
}

/// A Secret's keys with their sizes. No values.
#[tauri::command]
pub async fn secret_detail(
    cluster: State<'_, ClusterState>,
    namespace: String,
    name: String,
) -> AppResult<SecretDetail> {
    let (_, secret) = get_secret(cluster.client().await?, &namespace, &name).await?;
    let meta = &secret.metadata;
    Ok(SecretDetail {
        type_: secret.type_.clone(),
        immutable: secret.immutable.unwrap_or(false),
        managed_by: controller_of(meta).map(|(kind, _)| kind).or_else(|| managed_by(meta)),
        keys: secret
            .data
            .unwrap_or_default()
            .into_iter()
            .map(|(name, value)| SecretKey { name, bytes: value.0.len() })
            .collect(),
        values_allowed: is_dev_or_staging(&namespace),
        name,
        namespace,
    })
}

/// The value of one key. Dev and staging namespaces only.
#[tauri::command]
pub async fn reveal_secret_key(
    cluster: State<'_, ClusterState>,
    namespace: String,
    name: String,
    key: String,
) -> AppResult<SecretValue> {
    require_allowed(&namespace, "shown")?;
    let (_, secret) = get_secret(cluster.client().await?, &namespace, &name).await?;
    let data = secret.data.unwrap_or_default();
    let bytes = data.get(&key).ok_or_else(|| AppError::NotFound(format!("key {key} in secret {name}")))?;
    Ok(decode(&bytes.0))
}

/// Replaces the value of one existing key, after the Mac's owner
/// authenticates. Resolves to false when they cancel the prompt. Workloads
/// read the new value the next time their pods start.
#[tauri::command]
pub async fn update_secret_key(
    cluster: State<'_, ClusterState>,
    namespace: String,
    name: String,
    key: String,
    value: String,
) -> AppResult<bool> {
    require_allowed(&namespace, "changed")?;
    let client = cluster.client().await?;

    // 1. Who is asking? Nothing is read or written before this passes.
    let reason = format!("change {key} in secret {name}");
    let outcome = tauri::async_runtime::spawn_blocking(move || authenticate_owner(&reason))
        .await
        .map_err(|e| AppError::Other(e.to_string()))?
        .map_err(AppError::Forbidden)?;
    if outcome == AuthOutcome::Cancelled {
        return Ok(false);
    }

    // 2. Only an existing key of a mutable Secret.
    let (api, secret) = get_secret(client, &namespace, &name).await?;
    if secret.immutable.unwrap_or(false) {
        return Err(AppError::Invalid(format!("Secret {name} is immutable and can't be changed")));
    }
    if !secret.data.as_ref().is_some_and(|d| d.contains_key(&key)) {
        return Err(AppError::NotFound(format!("key {key} in secret {name}")));
    }

    // 3. Merge patch: just this key, encoded once; every other key is untouched.
    let data = BTreeMap::from([(&key, base64::engine::general_purpose::STANDARD.encode(&value))]);
    api.patch(&name, &PatchParams::default(), &Patch::Merge(json!({ "data": data })))
        .await
        .map_err(|e| match e {
            kube::Error::Api(s) if s.code == 403 => {
                AppError::Forbidden(format!("Your cluster user may not modify secret {name}: {}", s.message))
            }
            e => e.into(),
        })?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn values_are_text_or_base64() {
        let text = decode("pässword".as_bytes());
        assert_eq!((text.value.as_str(), text.binary), ("pässword", false));
        let binary = decode(&[0xff, 0xfe, 0x00]);
        assert_eq!((binary.value.as_str(), binary.binary), ("//4A", true));
    }

    #[test]
    fn values_are_dev_and_staging_only() {
        assert!(require_allowed("payments-dev", "shown").is_ok());
        assert!(require_allowed("staging", "changed").is_ok());
        assert!(require_allowed("prod", "shown").is_err());
        assert!(require_allowed("devops", "changed").is_err());
    }
}
