//! Importing keys into a Secret from pasted JSON or `.env` text (dev and
//! staging namespaces only).
//!
//! Two steps, so nothing is written before the user has seen what it does:
//! - preview: parse the text and compare it with the live Secret, key by key
//!   (new / changed / unchanged), plus the keys only the cluster has;
//! - apply: one merge patch holding only the chosen keys, then a rollout
//!   restart of the workload.
//!
//! A merge patch adds and overwrites the named keys and never removes others,
//! so keys missing from the pasted text stay as they are. The Secret's
//! resourceVersion from the preview is a precondition of the patch: if the
//! Secret changed in between, the import is refused instead of applied on top
//! of something the user didn't see. Values never travel back to the webview;
//! the preview only reports each key's status.

use std::collections::{BTreeMap, BTreeSet};

use base64::Engine;
use k8s_openapi::{
    api::core::v1::{Container, Secret},
    ByteString,
};
use kube::{
    api::{Api, Patch, PatchParams},
    Client,
};
use serde::Serialize;
use serde_json::{json, Value};
use tauri::State;

use crate::{
    cluster::ClusterState,
    envedit::{controller_of, managed_by, owning_workload, patch_workload, require_dev_or_staging, Workload, WorkloadKind},
    error::{AppError, AppResult},
};

/// Kubernetes' limit for a Secret's total size.
const MAX_SECRET_BYTES: usize = 1024 * 1024;

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum KeyStatus {
    /// Not in the Secret yet.
    New,
    /// In the Secret with a different value.
    Changed,
    /// In the Secret with the same value.
    Unchanged,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ImportKey {
    pub key: String,
    pub status: KeyStatus,
    /// The pasted value is empty.
    pub empty: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportPreview {
    pub secret: String,
    /// Passed back on apply so a Secret changed meanwhile is not overwritten.
    pub resource_version: Option<String>,
    /// The Secret is marked `immutable` and can't be changed.
    pub immutable: bool,
    /// Pasted keys, in the order given.
    pub keys: Vec<ImportKey>,
    /// Keys the Secret has that the pasted text doesn't. They are left alone.
    pub cluster_only: Vec<String>,
    /// The container loads every key of the Secret (`envFrom`), so new keys
    /// reach it without a change to the workload.
    pub all_keys_exposed: bool,
    pub workload_kind: WorkloadKind,
    pub workload_name: String,
    /// Tool that appears to manage the Secret and may overwrite the import.
    pub managed_by: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    pub secret: String,
    pub added: usize,
    pub updated: usize,
    pub workload_kind: WorkloadKind,
    pub workload_name: String,
    pub restarted: bool,
    /// The Secret was updated but the restart failed, with the reason.
    pub restart_error: Option<String>,
}

fn valid_secret_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 253
        && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
}

/// A flat JSON object. Strings are taken as they are, numbers and booleans as
/// their text; anything else has no obvious single value and is refused.
fn parse_json(text: &str) -> AppResult<Vec<(String, String)>> {
    let value: Value = serde_json::from_str(text)
        .map_err(|e| AppError::Invalid(format!("Not valid JSON (line {}, column {})", e.line(), e.column())))?;
    let Value::Object(map) = value else {
        return Err(AppError::Invalid("The JSON must be an object of key/value pairs".into()));
    };
    map.into_iter()
        .map(|(key, v)| match v {
            Value::String(s) => Ok((key, s)),
            Value::Number(n) => Ok((key, n.to_string())),
            Value::Bool(b) => Ok((key, b.to_string())),
            Value::Null => Err(AppError::Invalid(format!("{key} is null; give it a value or remove it"))),
            Value::Array(_) | Value::Object(_) => Err(AppError::Invalid(format!(
                "{key} is a nested value; only strings, numbers and booleans can be imported"
            ))),
        })
        .collect()
}

/// `.env` text as this app exports it and as dotenv files usually look:
/// `KEY=value`, optional `export `, `#` comments, single quotes (literal) and
/// double quotes (with escapes, may span lines). Errors name the line, never
/// its content.
fn parse_dotenv(text: &str) -> AppResult<Vec<(String, String)>> {
    let mut out = Vec::new();
    let mut lines = text.lines().enumerate();
    while let Some((i, raw)) = lines.next() {
        let n = i + 1;
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let line = line.strip_prefix("export ").map(str::trim_start).unwrap_or(line);
        let Some((key, rest)) = line.split_once('=') else {
            return Err(AppError::Invalid(format!("Line {n} is not KEY=value")));
        };
        let key = key.trim().to_string();
        let rest = rest.trim_start();

        let value = if let Some(body) = rest.strip_prefix('"') {
            // Double-quoted: read up to the closing quote, across lines if needed.
            let mut value = String::new();
            let mut body = body.to_string();
            let mut closed = false;
            loop {
                let mut chars = body.chars();
                while let Some(c) = chars.next() {
                    match c {
                        '"' => {
                            closed = true;
                            break;
                        }
                        '\\' => match chars.next() {
                            Some('n') => value.push('\n'),
                            Some('r') => value.push('\r'),
                            Some('t') => value.push('\t'),
                            Some(c @ ('\\' | '"' | '$' | '`')) => value.push(c),
                            Some(c) => {
                                value.push('\\');
                                value.push(c);
                            }
                            None => value.push('\\'),
                        },
                        c => value.push(c),
                    }
                }
                if closed {
                    let tail = chars.as_str().trim();
                    if !tail.is_empty() && !tail.starts_with('#') {
                        return Err(AppError::Invalid(format!("Line {n}: unexpected text after the closing quote")));
                    }
                    break;
                }
                match lines.next() {
                    Some((_, next)) => {
                        value.push('\n');
                        body = next.to_string();
                    }
                    None => return Err(AppError::Invalid(format!("Line {n}: the quoted value is never closed"))),
                }
            }
            value
        } else if let Some(body) = rest.strip_prefix('\'') {
            let Some((value, tail)) = body.split_once('\'') else {
                return Err(AppError::Invalid(format!("Line {n}: the quoted value is never closed")));
            };
            let tail = tail.trim();
            if !tail.is_empty() && !tail.starts_with('#') {
                return Err(AppError::Invalid(format!("Line {n}: unexpected text after the closing quote")));
            }
            value.to_string()
        } else {
            // Bare: a `#` after whitespace starts a comment.
            let end = rest
                .char_indices()
                .find(|&(i, c)| c == '#' && rest[..i].ends_with(char::is_whitespace))
                .map_or(rest.len(), |(i, _)| i);
            rest[..end].trim_end().to_string()
        };
        out.push((key, value));
    }
    Ok(out)
}

/// Parses pasted text: a JSON object when it starts with `{`, `.env` otherwise.
fn parse_import(text: &str) -> AppResult<Vec<(String, String)>> {
    let trimmed = text.trim_start_matches('\u{feff}').trim();
    let entries = if trimmed.starts_with('{') { parse_json(trimmed)? } else { parse_dotenv(trimmed)? };
    if entries.is_empty() {
        return Err(AppError::Invalid("No keys found. Paste a JSON object or KEY=value lines.".into()));
    }
    let mut seen = BTreeSet::new();
    for (key, _) in &entries {
        if !valid_secret_key(key) {
            return Err(AppError::Invalid(format!(
                "\"{key}\" is not a valid Secret key (letters, digits, '-', '_' and '.' only)"
            )));
        }
        if !seen.insert(key) {
            return Err(AppError::Invalid(format!("{key} appears more than once")));
        }
    }
    Ok(entries)
}

type SecretData = BTreeMap<String, ByteString>;

/// Status of every pasted key, and the keys only the Secret has.
fn diff(existing: &SecretData, entries: &[(String, String)]) -> (Vec<ImportKey>, Vec<String>) {
    let keys = entries
        .iter()
        .map(|(key, value)| ImportKey {
            key: key.clone(),
            status: match existing.get(key) {
                None => KeyStatus::New,
                Some(current) if current.0 == value.as_bytes() => KeyStatus::Unchanged,
                Some(_) => KeyStatus::Changed,
            },
            empty: value.is_empty(),
        })
        .collect();
    let pasted: BTreeSet<&String> = entries.iter().map(|(k, _)| k).collect();
    let cluster_only = existing.keys().filter(|k| !pasted.contains(k)).cloned().collect();
    (keys, cluster_only)
}

/// What to send for the chosen keys.
#[derive(Debug, Default, PartialEq, Eq)]
struct Selection {
    /// Raw values per key; unchanged keys are left out.
    values: BTreeMap<String, String>,
    added: usize,
    updated: usize,
}

fn select(existing: &SecretData, entries: &[(String, String)], chosen: &[String]) -> AppResult<Selection> {
    let by_key: BTreeMap<&String, &String> = entries.iter().map(|(k, v)| (k, v)).collect();
    let mut selection = Selection::default();
    for key in chosen {
        let Some(value) = by_key.get(key) else {
            return Err(AppError::Invalid(format!("{key} is not in the pasted text")));
        };
        match existing.get(key) {
            Some(current) if current.0 == value.as_bytes() => continue,
            Some(_) => selection.updated += 1,
            None => selection.added += 1,
        }
        selection.values.insert(key.clone(), (*value).clone());
    }
    if selection.values.is_empty() {
        return Err(AppError::Invalid("Nothing to import: no selected key differs from the Secret".into()));
    }
    let untouched: usize = existing
        .iter()
        .filter(|(k, _)| !selection.values.contains_key(*k))
        .map(|(k, v)| k.len() + v.0.len())
        .sum();
    let incoming: usize = selection.values.iter().map(|(k, v)| k.len() + v.len()).sum();
    if untouched + incoming > MAX_SECRET_BYTES {
        return Err(AppError::Invalid("The Secret would exceed Kubernetes' 1 MiB limit".into()));
    }
    Ok(selection)
}

/// Whether the container uses the Secret at all, and whether it loads every
/// key of it through `envFrom`.
fn secret_usage(container: &Container, secret: &str) -> (bool, bool) {
    let all_keys = container
        .env_from
        .iter()
        .flatten()
        .any(|f| f.secret_ref.as_ref().is_some_and(|r| r.name == secret));
    let by_key = container.env.iter().flatten().any(|e| {
        e.value_from
            .as_ref()
            .and_then(|v| v.secret_key_ref.as_ref())
            .is_some_and(|r| r.name == secret)
    });
    (all_keys || by_key, all_keys)
}

/// Everything both steps need: the workload, how its container uses the
/// Secret, and the Secret itself.
struct Context {
    workload: Workload,
    all_keys_exposed: bool,
    api: Api<Secret>,
    secret: Secret,
}

async fn context(client: &Client, namespace: &str, pod: &str, container: &str, secret: &str) -> AppResult<Context> {
    let workload = owning_workload(client, namespace, pod).await?;
    let spec = workload.template.spec.clone().unwrap_or_default();
    let c = spec
        .containers
        .iter()
        .chain(spec.init_containers.iter().flatten())
        .find(|c| c.name == container)
        .ok_or_else(|| {
            AppError::NotFound(format!("container {container} in {:?} {}", workload.kind, workload.name))
        })?;
    let (used, all_keys_exposed) = secret_usage(c, secret);
    if !used {
        return Err(AppError::Forbidden(format!(
            "Secret {secret} is not used by container {container}; refusing to modify it"
        )));
    }
    let api: Api<Secret> = Api::namespaced(client.clone(), namespace);
    let found = api.get_opt(secret).await.map_err(|e| match e {
        kube::Error::Api(s) if s.code == 403 => AppError::Forbidden(format!(
            "Your cluster user is not allowed to read secret {secret} in {namespace}."
        )),
        e => e.into(),
    })?;
    let secret = found.ok_or_else(|| AppError::NotFound(format!("secret {secret} in {namespace}")))?;
    Ok(Context { workload, all_keys_exposed, api, secret })
}

/// Compares pasted JSON / `.env` text with a Secret the container uses.
/// Nothing is written.
#[tauri::command]
pub async fn secret_import_preview(
    cluster: State<'_, ClusterState>,
    namespace: String,
    pod: String,
    container: String,
    secret: String,
    text: String,
) -> AppResult<ImportPreview> {
    require_dev_or_staging(&namespace)?;
    let entries = parse_import(&text)?;
    let client = cluster.client().await?;
    let ctx = context(&client, &namespace, &pod, &container, &secret).await?;
    let (keys, cluster_only) = diff(&ctx.secret.data.clone().unwrap_or_default(), &entries);
    let meta = &ctx.secret.metadata;
    Ok(ImportPreview {
        secret,
        resource_version: meta.resource_version.clone(),
        immutable: ctx.secret.immutable.unwrap_or(false),
        keys,
        cluster_only,
        all_keys_exposed: ctx.all_keys_exposed,
        workload_kind: ctx.workload.kind,
        workload_name: ctx.workload.name,
        // An owner (e.g. an ExternalSecret) rewrites the Secret just like a deploy tool.
        managed_by: controller_of(meta).map(|(kind, _)| kind).or_else(|| managed_by(meta)),
    })
}

/// Writes the chosen keys of the pasted text to the Secret in one merge
/// patch, then (optionally) restarts the workload so its pods read them.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn secret_import_apply(
    cluster: State<'_, ClusterState>,
    namespace: String,
    pod: String,
    container: String,
    secret: String,
    text: String,
    keys: Vec<String>,
    resource_version: Option<String>,
    restart: bool,
) -> AppResult<ImportResult> {
    require_dev_or_staging(&namespace)?;
    let entries = parse_import(&text)?;
    let client = cluster.client().await?;
    let ctx = context(&client, &namespace, &pod, &container, &secret).await?;
    let changed_meanwhile =
        || AppError::Invalid(format!("Secret {secret} was changed by someone else meanwhile. Compare again."));
    if ctx.secret.immutable.unwrap_or(false) {
        return Err(AppError::Invalid(format!("Secret {secret} is immutable and can't be changed")));
    }
    if resource_version.is_some() && resource_version != ctx.secret.metadata.resource_version {
        return Err(changed_meanwhile());
    }
    let selection = select(&ctx.secret.data.clone().unwrap_or_default(), &entries, &keys)?;

    let b64 = base64::engine::general_purpose::STANDARD;
    let data: BTreeMap<&String, String> = selection.values.iter().map(|(k, v)| (k, b64.encode(v))).collect();
    let body = json!({
        "metadata": { "resourceVersion": ctx.secret.metadata.resource_version },
        "data": data,
    });
    ctx.api
        .patch(&secret, &PatchParams::default(), &Patch::Merge(body))
        .await
        .map_err(|e| match e {
            kube::Error::Api(s) if s.code == 409 => changed_meanwhile(),
            kube::Error::Api(s) if s.code == 403 => {
                AppError::Forbidden(format!("Your cluster user may not modify secret {secret}: {}", s.message))
            }
            e => e.into(),
        })?;

    // The Secret is written; a failed restart is reported, not turned into an
    // error that would suggest nothing happened.
    let mut restart_error = None;
    if restart {
        let w = &ctx.workload;
        let restarted_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
        let body = json!({
            "metadata": { "resourceVersion": w.meta.resource_version },
            "spec": { "template": {
                "metadata": { "annotations": { "kubectl.kubernetes.io/restartedAt": restarted_at } },
            }},
        });
        if let Err(e) = patch_workload(&client, &namespace, w, &body).await {
            restart_error = Some(e.to_string());
        }
    }

    Ok(ImportResult {
        secret,
        added: selection.added,
        updated: selection.updated,
        workload_kind: ctx.workload.kind,
        workload_name: ctx.workload.name,
        restarted: restart && restart_error.is_none(),
        restart_error,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pairs(list: &[(&str, &str)]) -> Vec<(String, String)> {
        list.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    fn data(list: &[(&str, &str)]) -> SecretData {
        list.iter().map(|(k, v)| (k.to_string(), ByteString(v.as_bytes().to_vec()))).collect()
    }

    #[test]
    fn parses_json_objects() {
        let got = parse_import(r#"{ "B": "two", "A": 1, "C": true, "D": "" }"#).unwrap();
        let got: BTreeMap<_, _> = got.into_iter().collect();
        assert_eq!(got["A"], "1");
        assert_eq!(got["B"], "two");
        assert_eq!(got["C"], "true");
        assert_eq!(got["D"], "");
    }

    #[test]
    fn refuses_json_without_a_single_value_per_key() {
        assert!(parse_import(r#"{ "A": null }"#).is_err());
        assert!(parse_import(r#"{ "A": { "x": 1 } }"#).is_err());
        assert!(parse_import(r#"{ "A": [1] }"#).is_err());
        assert!(parse_import(r#"{ "A": "x", }"#).is_err());
        assert!(parse_import("{}").is_err());
    }

    #[test]
    fn parses_dotenv() {
        let text = "# header\n\nPLAIN=abc\nexport EXPORTED=1\nSPACED = padded  \nEMPTY=\n\
                    URL=postgres://u:p@h/db?x=1#frag\nCOMMENTED=value # note\n\
                    DQ=\"a \\\"b\\\" \\$c \\\\ d\\ne\" # note\nSQ='lit \\n $x' \n\
                    PEM=\"line1\nline2\"\nAFTER=ok\n";
        let got: BTreeMap<_, _> = parse_import(text).unwrap().into_iter().collect();
        assert_eq!(got["PLAIN"], "abc");
        assert_eq!(got["EXPORTED"], "1");
        assert_eq!(got["SPACED"], "padded");
        assert_eq!(got["EMPTY"], "");
        assert_eq!(got["URL"], "postgres://u:p@h/db?x=1#frag");
        assert_eq!(got["COMMENTED"], "value");
        assert_eq!(got["DQ"], "a \"b\" $c \\ d\ne");
        assert_eq!(got["SQ"], "lit \\n $x");
        assert_eq!(got["PEM"], "line1\nline2");
        assert_eq!(got["AFTER"], "ok");
        assert_eq!(got.len(), 10);
    }

    /// What the Export button writes can be imported back unchanged.
    #[test]
    fn reads_back_this_apps_export() {
        let values = ["plain", "", "with space", "a#b", "tab\there", "q\"uote's", "$HOME `cmd`", "back\\slash", "two\nlines\r\n", "x # y"];
        let text: String =
            values.iter().enumerate().map(|(i, v)| format!("K{i}={}\n", crate::envexport::quote(v))).collect();
        let got = parse_import(&text).unwrap();
        assert_eq!(got.iter().map(|(_, v)| v.as_str()).collect::<Vec<_>>(), values);
    }

    #[test]
    fn refuses_bad_dotenv() {
        assert!(parse_import("JUST_A_WORD").is_err());
        assert!(parse_import("A=\"never closed").is_err());
        assert!(parse_import("A='never closed").is_err());
        assert!(parse_import("A=\"x\" trailing").is_err());
        assert!(parse_import("A=1\nA=2").is_err());
        assert!(parse_import("BAD KEY=1").is_err());
        assert!(parse_import("# only a comment\n").is_err());
    }

    #[test]
    fn errors_do_not_echo_values() {
        let err = parse_import("OK=1\nhunter2-without-equals").unwrap_err().to_string();
        assert!(err.contains("Line 2"), "{err}");
        assert!(!err.contains("hunter2"), "{err}");
    }

    #[test]
    fn diffs_against_the_secret() {
        let existing = data(&[("SAME", "1"), ("DIFF", "old"), ("ONLY_CLUSTER", "x")]);
        let (keys, cluster_only) = diff(&existing, &pairs(&[("NEW", ""), ("SAME", "1"), ("DIFF", "new")]));
        assert_eq!(
            keys,
            vec![
                ImportKey { key: "NEW".into(), status: KeyStatus::New, empty: true },
                ImportKey { key: "SAME".into(), status: KeyStatus::Unchanged, empty: false },
                ImportKey { key: "DIFF".into(), status: KeyStatus::Changed, empty: false },
            ]
        );
        assert_eq!(cluster_only, vec!["ONLY_CLUSTER".to_string()]);
    }

    #[test]
    fn selects_only_chosen_keys_that_differ() {
        let existing = data(&[("SAME", "1"), ("DIFF", "old"), ("ONLY_CLUSTER", "x")]);
        let entries = pairs(&[("NEW", "n"), ("SAME", "1"), ("DIFF", "new"), ("SKIPPED", "s")]);
        let chosen = ["NEW".to_string(), "SAME".to_string(), "DIFF".to_string()];
        let s = select(&existing, &entries, &chosen).unwrap();
        assert_eq!((s.added, s.updated), (1, 1));
        assert_eq!(s.values.keys().collect::<Vec<_>>(), ["DIFF", "NEW"]);
        // Never a key the cluster has and the text doesn't, nor an unticked one.
        assert!(!s.values.contains_key("ONLY_CLUSTER"));
        assert!(!s.values.contains_key("SKIPPED"));

        assert!(select(&existing, &entries, &["SAME".to_string()]).is_err());
        assert!(select(&existing, &entries, &["NOT_PASTED".to_string()]).is_err());
        assert!(select(&existing, &entries, &[]).is_err());
    }

    #[test]
    fn refuses_an_oversized_secret() {
        let big = "x".repeat(MAX_SECRET_BYTES);
        assert!(select(&SecretData::new(), &pairs(&[("BIG", &big)]), &["BIG".to_string()]).is_err());
    }

    #[test]
    fn detects_how_the_container_uses_a_secret() {
        let c: Container = serde_json::from_value(json!({
            "name": "app",
            "env": [{ "name": "DB_PASSWORD", "valueFrom": { "secretKeyRef": { "name": "db", "key": "password" } } }],
            "envFrom": [{ "secretRef": { "name": "app-secrets" } }, { "configMapRef": { "name": "shared" } }],
        }))
        .unwrap();
        assert_eq!(secret_usage(&c, "app-secrets"), (true, true));
        assert_eq!(secret_usage(&c, "db"), (true, false));
        assert_eq!(secret_usage(&c, "shared"), (false, false));
        assert_eq!(secret_usage(&c, "other"), (false, false));
    }
}
