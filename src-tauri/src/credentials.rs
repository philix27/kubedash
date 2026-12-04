use std::path::Path;

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::{
    db::Db,
    error::{AppError, AppResult},
    secrets::{SecretKind, SecretStore, Secrets},
};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum AuthMethod {
    Password,
    Key,
}

impl AuthMethod {
    fn as_str(self) -> &'static str {
        match self {
            AuthMethod::Password => "password",
            AuthMethod::Key => "key",
        }
    }

    fn parse(s: &str) -> rusqlite::Result<Self> {
        match s {
            "password" => Ok(AuthMethod::Password),
            "key" => Ok(AuthMethod::Key),
            other => Err(rusqlite::Error::InvalidColumnType(
                0,
                format!("unknown auth_method {other}"),
                rusqlite::types::Type::Text,
            )),
        }
    }
}

/// What the frontend gets back. Secrets never leave the Rust side: only
/// whether one is stored in the Keychain.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshCredential {
    pub id: i64,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_method: AuthMethod,
    pub key_path: Option<String>,
    pub has_password: bool,
    pub has_passphrase: bool,
    pub created_at: String,
    pub updated_at: String,
    pub last_used_at: Option<String>,
    /// Namespace last selected on the dashboard; None = all namespaces.
    pub last_namespace: Option<String>,
}

/// Payload for creating (`id: None`) or updating a credential.
///
/// On update, a `None` / empty `password` or `passphrase` keeps the stored
/// value, so the user does not have to re-type secrets to edit other fields.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshCredentialInput {
    pub id: Option<i64>,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_method: AuthMethod,
    pub password: Option<String>,
    pub key_path: Option<String>,
    pub passphrase: Option<String>,
}

const SELECT_COLUMNS: &str = "id, name, host, port, username, auth_method, key_path,
     has_password, has_passphrase, created_at, updated_at, last_used_at, last_namespace";

fn from_row(row: &Row) -> rusqlite::Result<SshCredential> {
    let method: String = row.get(5)?;
    Ok(SshCredential {
        id: row.get(0)?,
        name: row.get(1)?,
        host: row.get(2)?,
        port: row.get(3)?,
        username: row.get(4)?,
        auth_method: AuthMethod::parse(&method)?,
        key_path: row.get(6)?,
        has_password: row.get(7)?,
        has_passphrase: row.get(8)?,
        created_at: row.get(9)?,
        updated_at: row.get(10)?,
        last_used_at: row.get(11)?,
        last_namespace: row.get(12)?,
    })
}

/// Validated, normalized form of [`SshCredentialInput`].
struct Normalized {
    name: String,
    host: String,
    port: u16,
    username: String,
    auth_method: AuthMethod,
    password: Option<String>,
    key_path: Option<String>,
    passphrase: Option<String>,
}

fn normalize(input: SshCredentialInput) -> AppResult<Normalized> {
    let host = input.host.trim().to_string();
    let username = input.username.trim().to_string();
    if host.is_empty() {
        return Err(AppError::Invalid("Host is required".into()));
    }
    if username.is_empty() {
        return Err(AppError::Invalid("Username is required".into()));
    }
    if input.port == 0 {
        return Err(AppError::Invalid("Port must be between 1 and 65535".into()));
    }

    let name = match input.name.trim() {
        "" => format!("{username}@{host}"),
        n => n.to_string(),
    };

    // Secrets are kept verbatim (leading/trailing spaces may be intentional).
    let password = input.password.filter(|p| !p.is_empty());
    let passphrase = input.passphrase.filter(|p| !p.is_empty());

    let (password, key_path, passphrase) = match input.auth_method {
        AuthMethod::Password => (password, None, None),
        AuthMethod::Key => {
            let key_path = input
                .key_path
                .map(|p| p.trim().to_string())
                .filter(|p| !p.is_empty())
                .ok_or_else(|| AppError::Invalid("Select a private key (.pem) file".into()))?;
            let p = Path::new(&key_path);
            if !p.is_file() {
                return Err(AppError::Invalid(format!("Key file not found: {key_path}")));
            }
            std::fs::File::open(p).map_err(|e| {
                AppError::Invalid(format!("Cannot read key file {key_path}: {e}"))
            })?;
            (None, Some(key_path), passphrase)
        }
    };

    Ok(Normalized {
        name,
        host,
        port: input.port,
        username,
        auth_method: input.auth_method,
        password,
        key_path,
        passphrase,
    })
}

pub fn get(conn: &Connection, id: i64) -> AppResult<SshCredential> {
    get_by_id(conn, id)
}

fn get_by_id(conn: &Connection, id: i64) -> AppResult<SshCredential> {
    conn.query_row(
        &format!("SELECT {SELECT_COLUMNS} FROM ssh_credentials WHERE id = ?1"),
        [id],
        from_row,
    )
    .optional()?
    .ok_or_else(|| AppError::NotFound(format!("credential {id}")))
}

/// What to do with one stored secret during a save.
enum SecretAction {
    Set(String),
    Keep,
    Delete,
}

impl SecretAction {
    /// Applies the action to the store and returns whether a secret now exists.
    fn apply(
        self,
        store: &dyn SecretStore,
        id: i64,
        kind: SecretKind,
        had: bool,
    ) -> AppResult<bool> {
        match self {
            SecretAction::Set(v) => store.set(id, kind, &v).map(|_| true),
            SecretAction::Keep => Ok(had),
            SecretAction::Delete => store.delete(id, kind).map(|_| false),
        }
    }
}

fn save(conn: &mut Connection, store: &dyn SecretStore, input: SshCredentialInput) -> AppResult<SshCredential> {
    let id = input.id;
    let n = normalize(input)?;
    let existing = id.map(|id| get_by_id(conn, id)).transpose()?;

    // Decide what happens to each secret.
    let password = match (n.auth_method, n.password) {
        (AuthMethod::Password, Some(p)) => SecretAction::Set(p),
        (AuthMethod::Password, None) => match &existing {
            Some(e) if e.auth_method == AuthMethod::Password && e.has_password => {
                SecretAction::Keep
            }
            _ => return Err(AppError::Invalid("Password is required".into())),
        },
        (AuthMethod::Key, _) => SecretAction::Delete,
    };
    let passphrase = match (n.auth_method, n.passphrase) {
        (AuthMethod::Key, Some(p)) => SecretAction::Set(p),
        // Same key file as before: keep its passphrase.
        (AuthMethod::Key, None)
            if existing.as_ref().is_some_and(|e| {
                e.auth_method == AuthMethod::Key && e.key_path == n.key_path
            }) =>
        {
            SecretAction::Keep
        }
        _ => SecretAction::Delete,
    };

    // The row and the Keychain change together: if a Keychain write fails, the
    // transaction is dropped and the row change is rolled back.
    let tx = conn.transaction()?;
    let id = match id {
        None => {
            tx.execute(
                "INSERT INTO ssh_credentials (name, host, port, username, auth_method, key_path)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![n.name, n.host, n.port, n.username, n.auth_method.as_str(), n.key_path],
            )?;
            tx.last_insert_rowid()
        }
        Some(id) => {
            tx.execute(
                "UPDATE ssh_credentials SET
                   name = ?1, host = ?2, port = ?3, username = ?4, auth_method = ?5,
                   key_path = ?6, updated_at = CURRENT_TIMESTAMP
                 WHERE id = ?7",
                params![n.name, n.host, n.port, n.username, n.auth_method.as_str(), n.key_path, id],
            )?;
            id
        }
    };

    let had_password = existing.as_ref().is_some_and(|e| e.has_password);
    let had_passphrase = existing.as_ref().is_some_and(|e| e.has_passphrase);
    let has_password = password.apply(store, id, SecretKind::Password, had_password)?;
    let has_passphrase = passphrase.apply(store, id, SecretKind::Passphrase, had_passphrase)?;

    tx.execute(
        "UPDATE ssh_credentials SET has_password = ?1, has_passphrase = ?2 WHERE id = ?3",
        params![has_password, has_passphrase, id],
    )?;
    tx.commit()?;

    get_by_id(conn, id)
}

fn delete(conn: &Connection, store: &dyn SecretStore, id: i64) -> AppResult<()> {
    get_by_id(conn, id)?;
    // Remove the secrets first: if that fails, the row stays and the user can
    // retry instead of leaving orphaned Keychain items behind.
    store.delete(id, SecretKind::Password)?;
    store.delete(id, SecretKind::Passphrase)?;
    // Its database connections go with it (ON DELETE CASCADE): drop their
    // Keychain passwords too.
    crate::database::delete_passwords_for_credential(conn, store, id)?;
    conn.execute("DELETE FROM ssh_credentials WHERE id = ?1", [id])?;
    Ok(())
}

/// Connection details for an unsaved form, used by "Test connection".
/// Validates like a save. When editing, a blank password / passphrase falls
/// back to the stored one (same rules as saving).
pub struct TestTarget {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_method: AuthMethod,
    pub key_path: Option<String>,
    pub password: Option<String>,
    pub passphrase: Option<String>,
}

pub fn test_target(
    conn: &Connection,
    store: &dyn SecretStore,
    input: SshCredentialInput,
) -> AppResult<TestTarget> {
    let id = input.id;
    let n = normalize(input)?;
    let existing = id.map(|id| get_by_id(conn, id)).transpose()?;

    let password = match n.auth_method {
        AuthMethod::Key => None,
        AuthMethod::Password => match (n.password, &existing) {
            (Some(p), _) => Some(p),
            (None, Some(e)) if e.auth_method == AuthMethod::Password && e.has_password => {
                store.get(e.id, SecretKind::Password)?
            }
            _ => return Err(AppError::Invalid("Password is required".into())),
        },
    };
    let passphrase = match (n.auth_method, n.passphrase, &existing) {
        (AuthMethod::Key, Some(p), _) => Some(p),
        (AuthMethod::Key, None, Some(e))
            if e.auth_method == AuthMethod::Key && e.key_path == n.key_path && e.has_passphrase =>
        {
            store.get(e.id, SecretKind::Passphrase)?
        }
        _ => None,
    };

    Ok(TestTarget {
        host: n.host,
        port: n.port,
        username: n.username,
        auth_method: n.auth_method,
        key_path: n.key_path,
        password,
        passphrase,
    })
}

/// Reads a credential's secrets from the Keychain, for opening the SSH
/// session. Never exposed as a command: secrets must not reach the webview.
pub fn load_secrets(
    store: &dyn SecretStore,
    id: i64,
) -> AppResult<(Option<String>, Option<String>)> {
    Ok((
        store.get(id, SecretKind::Password)?,
        store.get(id, SecretKind::Passphrase)?,
    ))
}

/// One-time move of secrets saved by earlier versions (plain text in SQLite)
/// into the Keychain. Afterwards the old columns are cleared and the file is
/// rewritten so the plain-text values do not linger on disk.
pub fn migrate_plaintext_secrets(conn: &mut Connection, store: &dyn SecretStore) -> AppResult<()> {
    let rows: Vec<(i64, Option<String>, Option<String>)> = {
        let mut stmt = conn.prepare(
            "SELECT id, password, passphrase FROM ssh_credentials
             WHERE password IS NOT NULL OR passphrase IS NOT NULL",
        )?;
        stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .collect::<Result<_, _>>()?
    };
    if rows.is_empty() {
        return Ok(());
    }

    let tx = conn.transaction()?;
    for (id, password, passphrase) in rows {
        if let Some(p) = password.filter(|p| !p.is_empty()) {
            store.set(id, SecretKind::Password, &p)?;
        }
        if let Some(p) = passphrase.filter(|p| !p.is_empty()) {
            store.set(id, SecretKind::Passphrase, &p)?;
        }
        tx.execute(
            "UPDATE ssh_credentials SET password = NULL, passphrase = NULL WHERE id = ?1",
            [id],
        )?;
    }
    tx.commit()?;

    conn.execute_batch("VACUUM;")?;
    conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))?;
    Ok(())
}

fn lock<'a>(db: &'a State<'_, Db>) -> AppResult<std::sync::MutexGuard<'a, Connection>> {
    db.0.lock().map_err(|e| AppError::Other(e.to_string()))
}

#[tauri::command]
pub fn list_ssh_credentials(db: State<'_, Db>) -> AppResult<Vec<SshCredential>> {
    let conn = lock(&db)?;
    let mut stmt = conn.prepare(&format!(
        "SELECT {SELECT_COLUMNS} FROM ssh_credentials
         ORDER BY last_used_at IS NULL, last_used_at DESC, name COLLATE NOCASE"
    ))?;
    let rows = stmt.query_map([], from_row)?.collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

#[tauri::command]
pub fn save_ssh_credential(
    db: State<'_, Db>,
    secrets: State<'_, Secrets>,
    input: SshCredentialInput,
) -> AppResult<SshCredential> {
    let mut conn = lock(&db)?;
    save(&mut conn, secrets.0.as_ref(), input)
}

#[tauri::command]
pub fn delete_ssh_credential(
    db: State<'_, Db>,
    secrets: State<'_, Secrets>,
    id: i64,
) -> AppResult<()> {
    let conn = lock(&db)?;
    delete(&conn, secrets.0.as_ref(), id)
}

/// Records that a credential was used to log in, so the list shows recent ones
/// first. Returns the updated credential.
#[tauri::command]
pub fn touch_ssh_credential(db: State<'_, Db>, id: i64) -> AppResult<SshCredential> {
    let conn = lock(&db)?;
    conn.execute(
        "UPDATE ssh_credentials SET last_used_at = CURRENT_TIMESTAMP WHERE id = ?1",
        [id],
    )?;
    get_by_id(&conn, id)
}

fn store_last_namespace(conn: &Connection, id: i64, namespace: Option<String>) -> AppResult<()> {
    let namespace = namespace.map(|n| n.trim().to_string()).filter(|n| !n.is_empty());
    let n = conn.execute(
        "UPDATE ssh_credentials SET last_namespace = ?1 WHERE id = ?2",
        params![namespace, id],
    )?;
    if n == 0 {
        return Err(AppError::NotFound(format!("credential {id}")));
    }
    Ok(())
}

/// Remembers the dashboard's namespace for this connection, so the next
/// login starts there. `None` means all namespaces.
#[tauri::command]
pub fn set_last_namespace(db: State<'_, Db>, id: i64, namespace: Option<String>) -> AppResult<()> {
    let conn = lock(&db)?;
    store_last_namespace(&conn, id, namespace)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secrets::MemoryStore;

    fn conn() -> Connection {
        // Unique per test, even when tests run in parallel.
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let path = std::env::temp_dir()
            .join(format!("kubedaash-test-{}", std::process::id()))
            .join(format!("{n}.db"));
        crate::db::open(&path).unwrap()
    }

    fn input(method: AuthMethod) -> SshCredentialInput {
        SshCredentialInput {
            id: None,
            name: String::new(),
            host: " 10.0.0.1 ".into(),
            port: 22,
            username: "ubuntu".into(),
            auth_method: method,
            password: None,
            key_path: None,
            passphrase: None,
        }
    }

    fn temp_key() -> String {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let key = std::env::temp_dir().join(format!("kubedaash-{nanos}.pem"));
        std::fs::write(&key, "dummy").unwrap();
        key.to_string_lossy().to_string()
    }

    #[test]
    fn password_lives_in_store_not_db() {
        let mut c = conn();
        let s = MemoryStore::default();
        assert!(save(&mut c, &s, input(AuthMethod::Password)).is_err(), "password required");

        let mut i = input(AuthMethod::Password);
        i.password = Some("s3cret".into());
        let saved = save(&mut c, &s, i).unwrap();
        assert_eq!(saved.name, "ubuntu@10.0.0.1");
        assert_eq!(saved.host, "10.0.0.1");
        assert!(saved.has_password);
        assert_eq!(s.get(saved.id, SecretKind::Password).unwrap().as_deref(), Some("s3cret"));
        let in_db: Option<String> = c
            .query_row("SELECT password FROM ssh_credentials WHERE id = ?1", [saved.id], |r| r.get(0))
            .unwrap();
        assert_eq!(in_db, None);

        // Blank password on update keeps the stored one.
        let mut i = input(AuthMethod::Password);
        i.id = Some(saved.id);
        i.name = "prod".into();
        let updated = save(&mut c, &s, i).unwrap();
        assert_eq!(updated.name, "prod");
        assert!(updated.has_password);
        assert_eq!(s.get(saved.id, SecretKind::Password).unwrap().as_deref(), Some("s3cret"));

        delete(&c, &s, saved.id).unwrap();
        assert_eq!(s.get(saved.id, SecretKind::Password).unwrap(), None);
    }

    #[test]
    fn switching_auth_methods_cleans_up_secrets() {
        let mut c = conn();
        let s = MemoryStore::default();
        let key = temp_key();

        let mut i = input(AuthMethod::Key);
        i.key_path = Some("/definitely/missing.pem".into());
        assert!(save(&mut c, &s, i).is_err(), "missing key file rejected");

        let mut i = input(AuthMethod::Password);
        i.password = Some("pw".into());
        let saved = save(&mut c, &s, i).unwrap();

        // Password -> key: password removed, passphrase stored.
        let mut i = input(AuthMethod::Key);
        i.id = Some(saved.id);
        i.key_path = Some(key.clone());
        i.passphrase = Some("pp".into());
        let updated = save(&mut c, &s, i).unwrap();
        assert!(!updated.has_password && updated.has_passphrase);
        assert_eq!(s.get(saved.id, SecretKind::Password).unwrap(), None);

        // Blank passphrase with the same key keeps it.
        let mut i = input(AuthMethod::Key);
        i.id = Some(saved.id);
        i.key_path = Some(key.clone());
        assert!(save(&mut c, &s, i).unwrap().has_passphrase);
        assert_eq!(s.get(saved.id, SecretKind::Passphrase).unwrap().as_deref(), Some("pp"));

        // Key -> password without a password is rejected.
        let mut i = input(AuthMethod::Password);
        i.id = Some(saved.id);
        assert!(save(&mut c, &s, i).is_err());

        std::fs::remove_file(&key).ok();
    }

    #[test]
    fn remembers_last_namespace() {
        let mut c = conn();
        let s = MemoryStore::default();
        let mut i = input(AuthMethod::Password);
        i.password = Some("pw".into());
        let saved = save(&mut c, &s, i).unwrap();
        assert_eq!(saved.last_namespace, None, "defaults to all namespaces");

        store_last_namespace(&c, saved.id, Some("payments-dev".into())).unwrap();
        assert_eq!(get_by_id(&c, saved.id).unwrap().last_namespace.as_deref(), Some("payments-dev"));

        store_last_namespace(&c, saved.id, None).unwrap();
        assert_eq!(get_by_id(&c, saved.id).unwrap().last_namespace, None);

        assert!(store_last_namespace(&c, 9999, None).is_err());
    }

    #[test]
    fn plaintext_secrets_are_moved_to_store() {
        let mut c = conn();
        let s = MemoryStore::default();
        c.execute(
            "INSERT INTO ssh_credentials (name, host, username, auth_method, password, has_password)
             VALUES ('old', 'h', 'u', 'password', 'legacy', 1)",
            [],
        )
        .unwrap();
        let id = c.last_insert_rowid();

        migrate_plaintext_secrets(&mut c, &s).unwrap();

        assert_eq!(s.get(id, SecretKind::Password).unwrap().as_deref(), Some("legacy"));
        let left: Option<String> = c
            .query_row("SELECT password FROM ssh_credentials WHERE id = ?1", [id], |r| r.get(0))
            .unwrap();
        assert_eq!(left, None);
        assert!(get_by_id(&c, id).unwrap().has_password);
    }
}
