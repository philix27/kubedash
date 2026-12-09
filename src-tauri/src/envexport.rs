//! Exporting a container's environment to a `.env` file.
//!
//! The file can hold secret values in plain text, so the whole flow lives in
//! one command the webview can't shortcut: the Mac's owner must authenticate
//! (Touch ID or password) first, the destination is picked in a native save
//! dialog (never passed in from the webview), and the file is written
//! readable by the current user only.

use std::{collections::BTreeMap, io::Write, path::PathBuf};

use k8s_openapi::api::core::v1::{ConfigMap, Container, Pod, Secret};
use kube::{api::Api, Client};
use serde::Serialize;
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;

use crate::{
    auth::{authenticate_owner, AuthOutcome},
    cluster::ClusterState,
    error::{AppError, AppResult},
    pods::is_dev_or_staging,
};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvExport {
    pub path: String,
    /// Variables written with a value.
    pub variables: usize,
    /// Variables left as a comment (hidden secrets, runtime fields, missing sources).
    pub skipped: usize,
    /// Secret values were written to the file.
    pub secrets_included: bool,
}

/// One line of the file, before formatting.
#[derive(Debug, PartialEq, Eq)]
enum Line {
    Value { name: String, value: String },
    /// A variable that can't be written, with the reason.
    Skipped { name: String, why: String },
}

/// Looks up Secrets and ConfigMaps once each.
struct Sources {
    secrets: Api<Secret>,
    config_maps: Api<ConfigMap>,
    secret_cache: BTreeMap<String, Option<BTreeMap<String, Vec<u8>>>>,
    config_cache: BTreeMap<String, Option<BTreeMap<String, String>>>,
}

impl Sources {
    fn new(client: Client, namespace: &str) -> Self {
        Self {
            secrets: Api::namespaced(client.clone(), namespace),
            config_maps: Api::namespaced(client, namespace),
            secret_cache: BTreeMap::new(),
            config_cache: BTreeMap::new(),
        }
    }

    /// Keys of a Secret, or None when it does not exist.
    async fn secret(&mut self, name: &str) -> AppResult<Option<BTreeMap<String, Vec<u8>>>> {
        if !self.secret_cache.contains_key(name) {
            let found = self.secrets.get_opt(name).await.map_err(|e| match e {
                kube::Error::Api(s) if s.code == 403 => {
                    AppError::Forbidden(format!("Your cluster user is not allowed to read secret {name}."))
                }
                e => e.into(),
            })?;
            let data = found.map(|s| s.data.unwrap_or_default().into_iter().map(|(k, v)| (k, v.0)).collect());
            self.secret_cache.insert(name.to_string(), data);
        }
        Ok(self.secret_cache[name].clone())
    }

    /// `data` of a ConfigMap, or None when it does not exist.
    async fn config_map(&mut self, name: &str) -> AppResult<Option<BTreeMap<String, String>>> {
        if !self.config_cache.contains_key(name) {
            let found = self.config_maps.get_opt(name).await.map_err(|e| match e {
                kube::Error::Api(s) if s.code == 403 => {
                    AppError::Forbidden(format!("Your cluster user is not allowed to read configmap {name}."))
                }
                e => e.into(),
            })?;
            self.config_cache.insert(name.to_string(), found.map(|c| c.data.unwrap_or_default()));
        }
        Ok(self.config_cache[name].clone())
    }
}

fn secret_line(name: String, secret: &str, key: &str, bytes: Option<&Vec<u8>>) -> Line {
    match bytes.map(|b| String::from_utf8(b.clone())) {
        Some(Ok(value)) => Line::Value { name, value },
        Some(Err(_)) => Line::Skipped { name, why: format!("secret {secret} · {key} is binary") },
        None => Line::Skipped { name, why: format!("secret {secret} · {key} not found") },
    }
}

/// Resolves the container's environment in the order Kubernetes applies it:
/// `envFrom` sources first, then `env` entries.
async fn resolve(sources: &mut Sources, c: &Container, include_secrets: bool) -> AppResult<Vec<Line>> {
    const HIDDEN: &str = "hidden outside dev and staging namespaces";
    let mut lines = Vec::new();
    for from in c.env_from.iter().flatten() {
        let prefix = from.prefix.clone().unwrap_or_default();
        if let Some(r) = &from.config_map_ref {
            match sources.config_map(&r.name).await? {
                Some(data) => lines.extend(
                    data.into_iter().map(|(k, value)| Line::Value { name: format!("{prefix}{k}"), value }),
                ),
                None => lines.push(Line::Skipped {
                    name: format!("{prefix}*"),
                    why: format!("configmap {} not found", r.name),
                }),
            }
        }
        if let Some(r) = &from.secret_ref {
            if !include_secrets {
                lines.push(Line::Skipped {
                    name: format!("{prefix}*"),
                    why: format!("all keys of secret {}: {HIDDEN}", r.name),
                });
                continue;
            }
            match sources.secret(&r.name).await? {
                Some(data) => lines.extend(
                    data.iter().map(|(k, v)| secret_line(format!("{prefix}{k}"), &r.name, k, Some(v))),
                ),
                None => lines.push(Line::Skipped {
                    name: format!("{prefix}*"),
                    why: format!("secret {} not found", r.name),
                }),
            }
        }
    }
    for e in c.env.iter().flatten() {
        let name = e.name.clone();
        let Some(from) = e.value_from.as_ref().filter(|_| e.value.is_none()) else {
            lines.push(Line::Value { name, value: e.value.clone().unwrap_or_default() });
            continue;
        };
        if let Some(r) = &from.secret_key_ref {
            if include_secrets {
                let data = sources.secret(&r.name).await?;
                lines.push(secret_line(name, &r.name, &r.key, data.as_ref().and_then(|d| d.get(&r.key))));
            } else {
                lines.push(Line::Skipped { name, why: format!("secret {} · {}: {HIDDEN}", r.name, r.key) });
            }
        } else if let Some(r) = &from.config_map_key_ref {
            match sources.config_map(&r.name).await?.and_then(|mut d| d.remove(&r.key)) {
                Some(value) => lines.push(Line::Value { name, value }),
                None => lines.push(Line::Skipped { name, why: format!("configmap {} · {} not found", r.name, r.key) }),
            }
        } else if let Some(r) = &from.field_ref {
            lines.push(Line::Skipped { name, why: format!("set at runtime from {}", r.field_path) });
        } else if let Some(r) = &from.resource_field_ref {
            lines.push(Line::Skipped { name, why: format!("set at runtime from {}", r.resource) });
        } else {
            lines.push(Line::Skipped { name, why: "set at runtime".into() });
        }
    }
    Ok(dedupe(lines))
}

/// A later definition of a name wins, as in the container.
fn dedupe(lines: Vec<Line>) -> Vec<Line> {
    let name_of = |l: &Line| match l {
        Line::Value { name, .. } | Line::Skipped { name, .. } => name.clone(),
    };
    let mut last: BTreeMap<String, usize> = BTreeMap::new();
    for (i, l) in lines.iter().enumerate() {
        last.insert(name_of(l), i);
    }
    lines.into_iter().enumerate().filter(|(i, l)| last[&name_of(l)] == *i).map(|(_, l)| l).collect()
}

/// Bare when safe, otherwise double-quoted with the escapes dotenv parsers
/// and shells agree on.
pub(crate) fn quote(value: &str) -> String {
    let bare = !value.is_empty()
        && value.chars().all(|c| c.is_ascii_alphanumeric() || "_-./:@%+,=".contains(c));
    if bare {
        return value.to_string();
    }
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for c in value.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '$' => out.push_str("\\$"),
            '`' => out.push_str("\\`"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn render(header: &[String], lines: &[Line]) -> String {
    let mut out = String::new();
    for h in header {
        out.push_str(&format!("# {h}\n"));
    }
    out.push('\n');
    for l in lines {
        match l {
            Line::Value { name, value } => out.push_str(&format!("{name}={}\n", quote(value))),
            Line::Skipped { name, why } => out.push_str(&format!("# {name}= ({})\n", why.replace('\n', " "))),
        }
    }
    out
}

/// Writes `content` to `path`, readable and writable by the current user only.
fn write_private(path: &PathBuf, content: &str) -> std::io::Result<()> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // An existing file keeps its old mode on open; tighten it too.
        file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    }
    file.write_all(content.as_bytes())
}

/// Exports one container's environment variables to a `.env` file the user
/// picks, after they authenticate with Touch ID or their password.
/// Returns None when the user cancels the prompt or the save dialog.
/// Secret values are only included in dev and staging namespaces.
#[tauri::command]
pub async fn export_container_env(
    app: AppHandle,
    cluster: State<'_, ClusterState>,
    namespace: String,
    pod: String,
    container: String,
) -> AppResult<Option<EnvExport>> {
    let client = cluster.client().await?;
    let spec = Api::<Pod>::namespaced(client.clone(), &namespace).get(&pod).await?.spec.unwrap_or_default();
    let c: Container = spec
        .containers
        .into_iter()
        .chain(spec.init_containers.unwrap_or_default())
        .find(|c| c.name == container)
        .ok_or_else(|| AppError::NotFound(format!("container {container} in pod {pod}")))?;

    // 1. Who is asking? Nothing is read or written before this passes.
    let reason = format!("export the environment variables of {pod}");
    let outcome = tauri::async_runtime::spawn_blocking(move || authenticate_owner(&reason))
        .await
        .map_err(|e| AppError::Other(e.to_string()))?
        .map_err(AppError::Forbidden)?;
    if outcome == AuthOutcome::Cancelled {
        return Ok(None);
    }

    // 2. Resolve the values.
    let include_secrets = is_dev_or_staging(&namespace);
    let lines = resolve(&mut Sources::new(client, &namespace), &c, include_secrets).await?;
    let variables = lines.iter().filter(|l| matches!(l, Line::Value { .. })).count();
    let secrets_included = include_secrets
        && (c.env_from.iter().flatten().any(|f| f.secret_ref.is_some())
            || c.env.iter().flatten().any(|e| e.value_from.as_ref().is_some_and(|v| v.secret_key_ref.is_some())));
    let mut header = vec![
        format!("Environment of pod {namespace}/{pod}, container {container}"),
        format!("Exported by kubedash on {}", chrono::Utc::now().format("%Y-%m-%d %H:%M UTC")),
    ];
    if secrets_included {
        header.push("Contains secret values in plain text. Do not commit or share this file.".into());
    }
    let content = render(&header, &lines);

    // 3. Where to? Asked natively so the webview never chooses the path.
    let dialog = app
        .dialog()
        .file()
        .set_title("Export environment variables")
        .set_file_name(format!("{pod}-{container}.env"))
        .add_filter("Environment file", &["env"]);
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.blocking_save_file())
        .await
        .map_err(|e| AppError::Other(e.to_string()))?;
    let Some(picked) = picked else { return Ok(None) };
    let path = picked.into_path().map_err(|e| AppError::Other(e.to_string()))?;

    write_private(&path, &content)?;
    Ok(Some(EnvExport {
        path: path.to_string_lossy().into_owned(),
        variables,
        skipped: lines.len() - variables,
        secrets_included,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quotes_only_when_needed() {
        assert_eq!(quote("info"), "info");
        assert_eq!(quote("https://a.example:8443/x?y"), "\"https://a.example:8443/x?y\"");
        assert_eq!(quote("postgres://u@h:5432/db"), "postgres://u@h:5432/db");
        assert_eq!(quote(""), "\"\"");
        assert_eq!(quote("two words"), "\"two words\"");
        assert_eq!(quote("a\"b$c\\d\ne"), "\"a\\\"b\\$c\\\\d\\ne\"");
    }

    #[test]
    fn later_definitions_win() {
        let v = |n: &str, v: &str| Line::Value { name: n.into(), value: v.into() };
        let lines = dedupe(vec![v("A", "1"), v("B", "2"), v("A", "3")]);
        assert_eq!(lines, vec![v("B", "2"), v("A", "3")]);
    }

    #[test]
    fn renders_values_and_skipped_lines() {
        let out = render(
            &["hello".into()],
            &[
                Line::Value { name: "LOG_LEVEL".into(), value: "debug".into() },
                Line::Skipped { name: "POD_IP".into(), why: "set at runtime from status.podIP".into() },
            ],
        );
        assert_eq!(out, "# hello\n\nLOG_LEVEL=debug\n# POD_IP= (set at runtime from status.podIP)\n");
    }

    #[test]
    fn written_file_is_private() {
        let path = std::env::temp_dir().join(format!("kubedash-export-test-{}.env", std::process::id()));
        std::fs::write(&path, "old").unwrap();
        write_private(&path, "A=1\n").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "A=1\n");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        std::fs::remove_file(&path).unwrap();
    }
}
