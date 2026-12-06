use std::{fs, path::Path, sync::Mutex};

use rusqlite::Connection;

use crate::error::AppResult;

/// Shared SQLite connection, stored in Tauri's managed state.
pub struct Db(pub Mutex<Connection>);

/// Ordered list of schema migrations. Each entry runs once; progress is tracked
/// with SQLite's `PRAGMA user_version`. Only ever append to this list.
const MIGRATIONS: &[&str] = &[
    // v1: SSH credentials
    r#"
    CREATE TABLE ssh_credentials (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        name         TEXT    NOT NULL,
        host         TEXT    NOT NULL,
        port         INTEGER NOT NULL DEFAULT 22,
        username     TEXT    NOT NULL,
        auth_method  TEXT    NOT NULL CHECK (auth_method IN ('password', 'key')),
        password     TEXT,
        key_path     TEXT,
        passphrase   TEXT,
        created_at   TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at   TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_used_at TEXT
    );
    "#,
    // v2: secrets move to the OS Keychain. Only presence flags stay here; the
    // old password/passphrase columns are emptied at startup by
    // `credentials::migrate_plaintext_secrets` and no longer written.
    r#"
    ALTER TABLE ssh_credentials ADD COLUMN has_password   INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE ssh_credentials ADD COLUMN has_passphrase INTEGER NOT NULL DEFAULT 0;
    UPDATE ssh_credentials SET
        has_password   = (password   IS NOT NULL AND password   != ''),
        has_passphrase = (passphrase IS NOT NULL AND passphrase != '');
    "#,
    // v3: namespace last selected on the dashboard (NULL = all namespaces).
    r#"
    ALTER TABLE ssh_credentials ADD COLUMN last_namespace TEXT;
    "#,
    // v4: databases reached from an SSH host. Passwords are in the Keychain.
    r#"
    CREATE TABLE db_connections (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        credential_id INTEGER NOT NULL REFERENCES ssh_credentials(id) ON DELETE CASCADE,
        name          TEXT    NOT NULL,
        engine        TEXT    NOT NULL CHECK (engine IN ('postgres', 'mysql')),
        host          TEXT,
        port          INTEGER NOT NULL,
        socket_path   TEXT,
        username      TEXT    NOT NULL,
        database      TEXT,
        has_password  INTEGER NOT NULL DEFAULT 0,
        created_at    TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at    TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_used_at  TEXT
    );
    CREATE INDEX db_connections_credential ON db_connections(credential_id);
    "#,
    // v5: TLS settings for the hop from the SSH host to the database.
    r#"
    ALTER TABLE db_connections ADD COLUMN tls_mode TEXT NOT NULL DEFAULT 'prefer'
        CHECK (tls_mode IN ('prefer', 'require', 'verify'));
    ALTER TABLE db_connections ADD COLUMN ca_cert_path TEXT;
    "#,
    // v6: OpenAPI / Swagger documents saved per connection. Their
    // environments (base URLs and headers with tokens) are in the Keychain.
    r#"
    CREATE TABLE api_docs (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        credential_id INTEGER NOT NULL REFERENCES ssh_credentials(id) ON DELETE CASCADE,
        name          TEXT    NOT NULL,
        source_url    TEXT,
        spec          TEXT    NOT NULL,
        created_at    TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at    TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX api_docs_credential ON api_docs(credential_id);
    "#,
];

/// Opens (creating if needed) the database file at `path` and applies any
/// pending migrations.
pub fn open(path: &Path) -> AppResult<Connection> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }

    let mut conn = Connection::open(path)?;
    restrict_permissions(path)?;

    conn.pragma_update(None, "foreign_keys", "ON")?;
    // Overwrite deleted content with zeros instead of leaving it in free pages.
    conn.pragma_update(None, "secure_delete", "ON")?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    migrate(&mut conn)?;
    Ok(conn)
}

/// Every Keychain secret the database says exists, as (id, kind).
pub fn secret_items(conn: &Connection) -> AppResult<Vec<(i64, crate::secrets::SecretKind)>> {
    use crate::secrets::SecretKind;
    let mut items = Vec::new();
    let mut stmt = conn.prepare("SELECT id, has_password, has_passphrase FROM ssh_credentials")?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, bool>(1)?, r.get::<_, bool>(2)?)))?;
    for row in rows {
        let (id, pw, pp) = row?;
        if pw {
            items.push((id, SecretKind::Password));
        }
        if pp {
            items.push((id, SecretKind::Passphrase));
        }
    }
    let mut stmt = conn.prepare("SELECT id FROM db_connections WHERE has_password = 1")?;
    for id in stmt.query_map([], |r| r.get::<_, i64>(0))? {
        items.push((id?, SecretKind::DbPassword));
    }
    Ok(items)
}

fn migrate(conn: &mut Connection) -> AppResult<()> {
    let current: i64 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
    for (i, sql) in MIGRATIONS.iter().enumerate().skip(current as usize) {
        let tx = conn.transaction()?;
        tx.execute_batch(sql)?;
        tx.pragma_update(None, "user_version", (i + 1) as i64)?;
        tx.commit()?;
    }
    Ok(())
}

/// The database holds secrets, so make it readable by the current user only.
#[cfg(unix)]
fn restrict_permissions(path: &Path) -> AppResult<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    Ok(())
}

#[cfg(not(unix))]
fn restrict_permissions(_path: &Path) -> AppResult<()> {
    Ok(())
}
