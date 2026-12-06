//! API documentation saved per connection: an OpenAPI / Swagger document
//! (pasted, or fetched from a URL) plus the environments to try it against.
//!
//! The webview may not make network requests itself (see the CSP in
//! tauri.conf.json), so fetching a document and sending a test request both
//! happen here, from this Mac, with the system's trust store and proxy
//! settings. Only http and https are allowed, and responses are capped.
//!
//! The document is stored in SQLite. Environments hold tokens and API keys in
//! their headers, so they are stored in the Keychain like every other secret.

use std::{sync::OnceLock, time::Duration};

use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::{
    db::Db,
    error::{AppError, AppResult},
    secrets::{SecretKind, SecretStore, Secrets},
};

/// Largest document that can be saved or fetched.
const MAX_SPEC_BYTES: usize = 16 * 1024 * 1024;
/// Largest response body kept from a test request.
const MAX_RESPONSE_BYTES: usize = 5 * 1024 * 1024;
const FETCH_TIMEOUT: Duration = Duration::from_secs(30);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ApiDoc {
    pub id: i64,
    pub credential_id: i64,
    pub name: String,
    /// Where the document was fetched from; None when it was pasted.
    pub source_url: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiDocInput {
    /// None creates a new entry.
    pub id: Option<i64>,
    pub credential_id: i64,
    pub name: String,
    pub source_url: Option<String>,
    /// The OpenAPI / Swagger document as text (JSON or YAML).
    pub spec: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct NameValue {
    pub name: String,
    pub value: String,
}

/// One place to send requests to, e.g. "dev" or "staging".
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ApiEnvironment {
    pub name: String,
    pub base_url: String,
    /// Sent with every request, e.g. Authorization.
    #[serde(default)]
    pub headers: Vec<NameValue>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiDocContent {
    #[serde(flatten)]
    pub doc: ApiDoc,
    pub spec: String,
    pub environments: Vec<ApiEnvironment>,
}

fn lock<'a>(db: &'a State<'_, Db>) -> AppResult<std::sync::MutexGuard<'a, Connection>> {
    db.0.lock().map_err(|_| AppError::Other("database lock poisoned".into()))
}

const SELECT: &str = "SELECT id, credential_id, name, source_url, updated_at FROM api_docs";

fn from_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<ApiDoc> {
    Ok(ApiDoc {
        id: r.get(0)?,
        credential_id: r.get(1)?,
        name: r.get(2)?,
        source_url: r.get(3)?,
        updated_at: r.get(4)?,
    })
}

fn get(conn: &Connection, id: i64) -> AppResult<ApiDoc> {
    conn.query_row(&format!("{SELECT} WHERE id = ?1"), [id], from_row)
        .optional()?
        .ok_or_else(|| AppError::NotFound(format!("API doc {id}")))
}

fn list(conn: &Connection, credential_id: i64) -> AppResult<Vec<ApiDoc>> {
    let mut stmt = conn.prepare(&format!("{SELECT} WHERE credential_id = ?1 ORDER BY name COLLATE NOCASE"))?;
    let rows = stmt.query_map([credential_id], from_row)?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/// Only http and https, with a host.
fn check_url(url: &str) -> AppResult<reqwest::Url> {
    let parsed = reqwest::Url::parse(url.trim()).map_err(|e| AppError::Invalid(format!("Not a valid URL: {e}")))?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none_or(str::is_empty) {
        return Err(AppError::Invalid("The URL must start with http:// or https://".into()));
    }
    Ok(parsed)
}

fn save(conn: &Connection, input: ApiDocInput) -> AppResult<ApiDoc> {
    let name = input.name.trim();
    if name.is_empty() {
        return Err(AppError::Invalid("Give the API doc a name".into()));
    }
    if input.spec.trim().is_empty() {
        return Err(AppError::Invalid("The API document is empty".into()));
    }
    if input.spec.len() > MAX_SPEC_BYTES {
        return Err(AppError::Invalid("The API document is larger than 16 MB".into()));
    }
    let source_url = input.source_url.map(|u| u.trim().to_string()).filter(|u| !u.is_empty());
    if let Some(url) = &source_url {
        check_url(url)?;
    }
    let id = match input.id {
        Some(id) => {
            get(conn, id)?;
            conn.execute(
                "UPDATE api_docs SET name = ?1, source_url = ?2, spec = ?3, updated_at = CURRENT_TIMESTAMP WHERE id = ?4",
                rusqlite::params![name, source_url, input.spec, id],
            )?;
            id
        }
        None => {
            conn.execute(
                "INSERT INTO api_docs (credential_id, name, source_url, spec) VALUES (?1, ?2, ?3, ?4)",
                rusqlite::params![input.credential_id, name, source_url, input.spec],
            )?;
            conn.last_insert_rowid()
        }
    };
    get(conn, id)
}

fn load_environments(store: &dyn SecretStore, id: i64) -> AppResult<Vec<ApiEnvironment>> {
    match store.get(id, SecretKind::ApiEnvironments)? {
        // Unreadable (written by a newer version?): start over rather than fail to open the doc.
        Some(json) => Ok(serde_json::from_str(&json).unwrap_or_default()),
        None => Ok(Vec::new()),
    }
}

fn store_environments(store: &dyn SecretStore, id: i64, environments: &[ApiEnvironment]) -> AppResult<()> {
    let mut seen = std::collections::BTreeSet::new();
    for env in environments {
        let name = env.name.trim();
        if name.is_empty() {
            return Err(AppError::Invalid("Every environment needs a name".into()));
        }
        if !seen.insert(name.to_lowercase()) {
            return Err(AppError::Invalid(format!("There are two environments named {name}")));
        }
        check_url(&env.base_url).map_err(|_| {
            AppError::Invalid(format!("Environment {name}: the base URL must start with http:// or https://"))
        })?;
    }
    if environments.is_empty() {
        return store.delete(id, SecretKind::ApiEnvironments);
    }
    let json = serde_json::to_string(environments).map_err(|e| AppError::Other(e.to_string()))?;
    store.set(id, SecretKind::ApiEnvironments, &json)
}

#[tauri::command]
pub fn list_api_docs(db: State<'_, Db>, credential_id: i64) -> AppResult<Vec<ApiDoc>> {
    list(&*lock(&db)?, credential_id)
}

/// The document itself and its environments, for opening it.
#[tauri::command]
pub fn get_api_doc(db: State<'_, Db>, secrets: State<'_, Secrets>, id: i64) -> AppResult<ApiDocContent> {
    let conn = lock(&db)?;
    let doc = get(&conn, id)?;
    let spec: String = conn.query_row("SELECT spec FROM api_docs WHERE id = ?1", [id], |r| r.get(0))?;
    Ok(ApiDocContent { doc, spec, environments: load_environments(secrets.0.as_ref(), id)? })
}

#[tauri::command]
pub fn save_api_doc(db: State<'_, Db>, input: ApiDocInput) -> AppResult<ApiDoc> {
    save(&*lock(&db)?, input)
}

#[tauri::command]
pub fn delete_api_doc(db: State<'_, Db>, secrets: State<'_, Secrets>, id: i64) -> AppResult<()> {
    let conn = lock(&db)?;
    get(&conn, id)?;
    secrets.0.delete(id, SecretKind::ApiEnvironments)?;
    conn.execute("DELETE FROM api_docs WHERE id = ?1", [id])?;
    Ok(())
}

#[tauri::command]
pub fn save_api_environments(
    db: State<'_, Db>,
    secrets: State<'_, Secrets>,
    id: i64,
    environments: Vec<ApiEnvironment>,
) -> AppResult<()> {
    get(&*lock(&db)?, id)?;
    store_environments(secrets.0.as_ref(), id, &environments)
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

fn client() -> AppResult<&'static reqwest::Client> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            // reqwest is built without a TLS crypto provider of its own; use
            // ring, as the rest of the app does.
            if rustls::crypto::CryptoProvider::get_default().is_none() {
                let _ = rustls::crypto::ring::default_provider().install_default();
            }
            reqwest::Client::builder()
                .user_agent(concat!("kubedash/", env!("CARGO_PKG_VERSION")))
                .connect_timeout(Duration::from_secs(15))
                .build()
                .map_err(|e| e.to_string())
        })
        .as_ref()
        .map_err(|e| AppError::Other(format!("Could not set up the HTTP client: {e}")))
}

/// Explains a failed request in terms of what the user can check.
fn http_error(e: reqwest::Error) -> AppError {
    let mut detail = e.to_string();
    // The useful part ("certificate has expired", "connection refused") is in the source chain.
    let mut source = std::error::Error::source(&e);
    while let Some(s) = source {
        detail = s.to_string();
        source = s.source();
    }
    let what = if e.is_timeout() {
        "The request timed out"
    } else if e.is_connect() {
        "Could not connect"
    } else {
        "The request failed"
    };
    AppError::Other(format!("{what}: {detail}"))
}

/// Reads a body up to `limit` bytes. The flag says whether more was left unread.
async fn read_capped(mut response: reqwest::Response, limit: usize) -> AppResult<(Vec<u8>, bool)> {
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(http_error)? {
        let room = limit - body.len();
        if chunk.len() > room {
            body.extend_from_slice(&chunk[..room]);
            return Ok((body, true));
        }
        body.extend_from_slice(&chunk);
    }
    Ok((body, false))
}

/// Downloads an OpenAPI / Swagger document as text.
#[tauri::command]
pub async fn fetch_api_spec(url: String) -> AppResult<String> {
    let url = check_url(&url)?;
    let response = client()?
        .get(url)
        .header("Accept", "application/json, application/yaml, text/yaml, */*")
        .timeout(FETCH_TIMEOUT)
        .send()
        .await
        .map_err(http_error)?;
    let status = response.status();
    if !status.is_success() {
        return Err(AppError::Other(format!("The server answered {status} for that URL")));
    }
    let (body, truncated) = read_capped(response, MAX_SPEC_BYTES).await?;
    if truncated {
        return Err(AppError::Invalid("The document is larger than 16 MB".into()));
    }
    String::from_utf8(body).map_err(|_| AppError::Invalid("The document is not text".into()))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiRequest {
    pub method: String,
    pub url: String,
    #[serde(default)]
    pub headers: Vec<NameValue>,
    pub body: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiResponse {
    pub status: u16,
    pub status_text: String,
    pub headers: Vec<NameValue>,
    /// The body as text; empty when it is binary.
    pub body: String,
    /// The body is not text and is left out.
    pub binary: bool,
    /// The body was longer than the limit and is cut off.
    pub truncated: bool,
    /// Bytes of body received (up to the limit).
    pub size_bytes: usize,
    pub duration_ms: u64,
    /// The address that answered, after redirects.
    pub url: String,
}

/// Sends one request from this Mac and returns what came back, whatever the
/// status. Only failures to get any response are errors.
#[tauri::command]
pub async fn send_api_request(request: ApiRequest) -> AppResult<ApiResponse> {
    let url = check_url(&request.url)?;
    let method = reqwest::Method::from_bytes(request.method.trim().to_ascii_uppercase().as_bytes())
        .map_err(|_| AppError::Invalid(format!("\"{}\" is not an HTTP method", request.method)))?;
    let mut builder = client()?.request(method, url).timeout(REQUEST_TIMEOUT);
    for h in &request.headers {
        let name = reqwest::header::HeaderName::from_bytes(h.name.trim().as_bytes())
            .map_err(|_| AppError::Invalid(format!("\"{}\" is not a valid header name", h.name)))?;
        let value = reqwest::header::HeaderValue::from_str(h.value.trim())
            .map_err(|_| AppError::Invalid(format!("The value of header {} has characters that can't be sent", h.name)))?;
        builder = builder.header(name, value);
    }
    if let Some(body) = request.body {
        builder = builder.body(body);
    }

    let started = std::time::Instant::now();
    let response = builder.send().await.map_err(http_error)?;
    let status = response.status();
    let final_url = response.url().to_string();
    let headers = response
        .headers()
        .iter()
        .map(|(name, value)| NameValue {
            name: name.to_string(),
            value: String::from_utf8_lossy(value.as_bytes()).into_owned(),
        })
        .collect();
    let (body, truncated) = read_capped(response, MAX_RESPONSE_BYTES).await?;
    let duration_ms = started.elapsed().as_millis() as u64;
    let size_bytes = body.len();
    // A cut-off body may end mid-character; that alone doesn't make it binary.
    let text = match String::from_utf8(body) {
        Ok(text) => Some(text),
        Err(e) if truncated && e.utf8_error().error_len().is_none() => {
            let valid = e.utf8_error().valid_up_to();
            let mut bytes = e.into_bytes();
            bytes.truncate(valid);
            String::from_utf8(bytes).ok()
        }
        Err(_) => None,
    };
    Ok(ApiResponse {
        status: status.as_u16(),
        status_text: status.canonical_reason().unwrap_or_default().to_string(),
        headers,
        binary: text.is_none(),
        body: text.unwrap_or_default(),
        truncated,
        size_bytes,
        duration_ms,
        url: final_url,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secrets::MemoryStore;

    fn conn() -> Connection {
        let path = std::env::temp_dir().join(format!("kubedash-apidocs-test-{}-{:?}.db", std::process::id(), std::thread::current().id()));
        let _ = std::fs::remove_file(&path);
        let conn = crate::db::open(&path).unwrap();
        conn.execute(
            "INSERT INTO ssh_credentials (id, name, host, username, auth_method) VALUES (1, 'c', 'h', 'u', 'key')",
            [],
        )
        .unwrap();
        conn
    }

    fn input(id: Option<i64>, name: &str, url: Option<&str>) -> ApiDocInput {
        ApiDocInput { id, credential_id: 1, name: name.into(), source_url: url.map(Into::into), spec: "{\"openapi\":\"3.0.0\"}".into() }
    }

    #[test]
    fn saves_lists_and_updates() {
        let conn = conn();
        let a = save(&conn, input(None, "  Payments ", Some("https://api.example.com/openapi.json"))).unwrap();
        save(&conn, input(None, "billing", None)).unwrap();
        assert_eq!(a.name, "Payments");
        assert_eq!(list(&conn, 1).unwrap().iter().map(|d| d.name.as_str()).collect::<Vec<_>>(), ["billing", "Payments"]);
        assert!(list(&conn, 2).unwrap().is_empty());

        let renamed = save(&conn, input(Some(a.id), "Payments v2", None)).unwrap();
        assert_eq!((renamed.id, renamed.name.as_str(), renamed.source_url), (a.id, "Payments v2", None));
        assert!(save(&conn, input(Some(999), "x", None)).is_err());
    }

    #[test]
    fn refuses_bad_docs() {
        let conn = conn();
        assert!(save(&conn, input(None, "  ", None)).is_err());
        assert!(save(&conn, input(None, "x", Some("file:///etc/passwd"))).is_err());
        assert!(save(&conn, ApiDocInput { spec: "  ".into(), ..input(None, "x", None) }).is_err());
    }

    #[test]
    fn only_http_urls() {
        assert!(check_url("https://api.example.com/v1").is_ok());
        assert!(check_url(" http://localhost:8080 ").is_ok());
        assert!(check_url("ftp://example.com").is_err());
        assert!(check_url("file:///etc/passwd").is_err());
        assert!(check_url("javascript:alert(1)").is_err());
        assert!(check_url("api.example.com").is_err());
    }

    #[test]
    fn environments_live_in_the_secret_store() {
        let store = MemoryStore::default();
        let env = |name: &str, url: &str| ApiEnvironment {
            name: name.into(),
            base_url: url.into(),
            headers: vec![NameValue { name: "Authorization".into(), value: "Bearer t0ken".into() }],
        };
        assert!(load_environments(&store, 7).unwrap().is_empty());
        let both = vec![env("dev", "https://dev.example.com"), env("staging", "https://staging.example.com")];
        store_environments(&store, 7, &both).unwrap();
        assert_eq!(load_environments(&store, 7).unwrap(), both);
        assert!(load_environments(&store, 8).unwrap().is_empty());

        assert!(store_environments(&store, 7, &[env("dev", "https://a"), env("Dev", "https://b")]).is_err());
        assert!(store_environments(&store, 7, &[env("", "https://a")]).is_err());
        assert!(store_environments(&store, 7, &[env("dev", "example.com")]).is_err());
        // A refused save leaves what was stored.
        assert_eq!(load_environments(&store, 7).unwrap(), both);

        store_environments(&store, 7, &[]).unwrap();
        assert!(load_environments(&store, 7).unwrap().is_empty());
    }
}
