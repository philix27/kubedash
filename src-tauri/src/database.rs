//! Databases reachable from the SSH host (PostgreSQL, MySQL / MariaDB).
//!
//! Connection details are saved per SSH credential in SQLite; passwords go to
//! the Keychain. A database is reached through the cluster's SSH session: a
//! local port is forwarded to the database's host:port or Unix socket *as seen
//! from the SSH host*. Sessions are read-only: the app only lists tables and
//! previews rows.

use std::{collections::HashMap, sync::Arc, time::Duration};

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::{
    mysql::{MySqlConnectOptions, MySqlPool, MySqlPoolOptions, MySqlSslMode},
    postgres::{PgConnectOptions, PgPool, PgPoolOptions, PgSslMode},
    Executor, Row as _,
};
use tauri::State;
use tokio::sync::Mutex;

use crate::{
    cluster::ClusterState,
    db::Db,
    error::{AppError, AppResult},
    secrets::{SecretKind, SecretStore, Secrets},
    ssh::{shell_quote, ForwardTo, SshSession, UnixTunnel},
};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
/// Most rows a preview returns.
const MAX_PREVIEW_ROWS: u32 = 500;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Engine {
    Postgres,
    Mysql,
}

impl Engine {
    fn as_str(self) -> &'static str {
        match self {
            Engine::Postgres => "postgres",
            Engine::Mysql => "mysql",
        }
    }

    fn parse(s: &str) -> rusqlite::Result<Self> {
        match s {
            "postgres" => Ok(Engine::Postgres),
            "mysql" => Ok(Engine::Mysql),
            other => Err(rusqlite::Error::InvalidColumnType(
                0,
                format!("unknown engine {other}"),
                rusqlite::types::Type::Text,
            )),
        }
    }

    fn default_port(self) -> u16 {
        match self {
            Engine::Postgres => 5432,
            Engine::Mysql => 3306,
        }
    }
}

/// How the connection to the database server itself is encrypted. The SSH
/// tunnel only covers the hop to the SSH host; when the database is on
/// another machine (e.g. RDS), the hop from there is protected only by TLS.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TlsMode {
    /// TLS if the server offers it, certificate not checked.
    #[default]
    Prefer,
    /// TLS required, certificate not checked.
    Require,
    /// TLS required; certificate and host name are verified against the
    /// system's trusted CAs or the given CA file.
    Verify,
}

impl TlsMode {
    fn as_str(self) -> &'static str {
        match self {
            TlsMode::Prefer => "prefer",
            TlsMode::Require => "require",
            TlsMode::Verify => "verify",
        }
    }

    fn parse(s: &str) -> Self {
        match s {
            "require" => TlsMode::Require,
            "verify" => TlsMode::Verify,
            _ => TlsMode::Prefer,
        }
    }
}

// ---------------------------------------------------------------------------
// Saved connections
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DbConnection {
    pub id: i64,
    pub credential_id: i64,
    pub name: String,
    pub engine: Engine,
    /// Host as seen from the SSH host; None when a socket is used.
    pub host: Option<String>,
    pub port: u16,
    pub socket_path: Option<String>,
    pub username: String,
    pub database: Option<String>,
    pub has_password: bool,
    pub last_used_at: Option<String>,
    pub tls_mode: TlsMode,
    /// Local CA certificate file (PEM) used with `TlsMode::Verify`.
    pub ca_cert_path: Option<String>,
}

/// Create (`id: None`) or update. On update a blank password keeps the stored
/// one; `clearPassword` removes it.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbConnectionInput {
    pub id: Option<i64>,
    pub credential_id: i64,
    pub name: String,
    pub engine: Engine,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub socket_path: Option<String>,
    pub username: String,
    pub password: Option<String>,
    #[serde(default)]
    pub clear_password: bool,
    pub database: Option<String>,
    #[serde(default)]
    pub tls_mode: TlsMode,
    pub ca_cert_path: Option<String>,
}

const SELECT: &str = "SELECT id, credential_id, name, engine, host, port, socket_path, username, database,
    has_password, last_used_at, tls_mode, ca_cert_path FROM db_connections";

fn from_row(row: &Row) -> rusqlite::Result<DbConnection> {
    let engine: String = row.get(3)?;
    Ok(DbConnection {
        id: row.get(0)?,
        credential_id: row.get(1)?,
        name: row.get(2)?,
        engine: Engine::parse(&engine)?,
        host: row.get(4)?,
        port: row.get(5)?,
        socket_path: row.get(6)?,
        username: row.get(7)?,
        database: row.get(8)?,
        has_password: row.get(9)?,
        last_used_at: row.get(10)?,
        tls_mode: TlsMode::parse(&row.get::<_, String>(11)?),
        ca_cert_path: row.get(12)?,
    })
}

fn get(conn: &Connection, id: i64) -> AppResult<DbConnection> {
    conn.query_row(&format!("{SELECT} WHERE id = ?1"), [id], from_row)
        .optional()?
        .ok_or_else(|| AppError::NotFound(format!("database connection {id}")))
}

fn trimmed(s: Option<String>) -> Option<String> {
    s.map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

/// Validated form of the input (everything but the password).
struct Normalized {
    name: String,
    engine: Engine,
    host: Option<String>,
    port: u16,
    socket_path: Option<String>,
    username: String,
    database: Option<String>,
    tls_mode: TlsMode,
    ca_cert_path: Option<String>,
}

fn normalize(input: &DbConnectionInput) -> AppResult<Normalized> {
    let username = input.username.trim().to_string();
    if username.is_empty() {
        return Err(AppError::Invalid("Database user is required".into()));
    }
    let socket_path = trimmed(input.socket_path.clone());
    let host = if socket_path.is_some() { None } else { trimmed(input.host.clone()) };
    if socket_path.is_none() && host.is_none() {
        return Err(AppError::Invalid("Enter a host or a socket path".into()));
    }
    if let Some(p) = &socket_path {
        if !p.starts_with('/') {
            return Err(AppError::Invalid("The socket path must be absolute, e.g. /var/run/mysqld/mysqld.sock".into()));
        }
    }
    let port = match input.port {
        Some(0) => return Err(AppError::Invalid("Port must be between 1 and 65535".into())),
        Some(p) => p,
        None => input.engine.default_port(),
    };
    let database = trimmed(input.database.clone());
    let ca_cert_path = match input.tls_mode {
        TlsMode::Verify => trimmed(input.ca_cert_path.clone()),
        _ => None,
    };
    if let Some(p) = &ca_cert_path {
        std::fs::File::open(p).map_err(|e| AppError::Invalid(format!("Cannot read CA certificate {p}: {e}")))?;
    }
    let name = match input.name.trim() {
        "" => {
            let place = host.clone().unwrap_or_else(|| "socket".into());
            match &database {
                Some(db) => format!("{db} @ {place}"),
                None => format!("{username} @ {place}"),
            }
        }
        n => n.to_string(),
    };
    Ok(Normalized {
        name,
        engine: input.engine,
        host,
        port,
        socket_path,
        username,
        database,
        tls_mode: input.tls_mode,
        ca_cert_path,
    })
}

fn save(conn: &mut Connection, store: &dyn SecretStore, input: DbConnectionInput) -> AppResult<DbConnection> {
    let n = normalize(&input)?;
    let password = input.password.clone().filter(|p| !p.is_empty());
    let tx = conn.transaction()?;
    let id = match input.id {
        Some(id) => {
            let existing = get(&tx, id)?;
            if existing.credential_id != input.credential_id {
                return Err(AppError::Invalid("Connection belongs to another host".into()));
            }
            tx.execute(
                "UPDATE db_connections SET name=?2, engine=?3, host=?4, port=?5, socket_path=?6,
                 username=?7, database=?8, tls_mode=?9, ca_cert_path=?10, updated_at=CURRENT_TIMESTAMP WHERE id=?1",
                params![id, n.name, n.engine.as_str(), n.host, n.port, n.socket_path, n.username, n.database,
                    n.tls_mode.as_str(), n.ca_cert_path],
            )?;
            id
        }
        None => {
            tx.execute(
                "INSERT INTO db_connections (credential_id, name, engine, host, port, socket_path, username, database,
                     tls_mode, ca_cert_path)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                params![input.credential_id, n.name, n.engine.as_str(), n.host, n.port, n.socket_path, n.username, n.database,
                    n.tls_mode.as_str(), n.ca_cert_path],
            )?;
            tx.last_insert_rowid()
        }
    };
    if let Some(p) = &password {
        store.set(id, SecretKind::DbPassword, p)?;
        tx.execute("UPDATE db_connections SET has_password=1 WHERE id=?1", [id])?;
    } else if input.clear_password {
        store.delete(id, SecretKind::DbPassword)?;
        tx.execute("UPDATE db_connections SET has_password=0 WHERE id=?1", [id])?;
    }
    tx.commit()?;
    get(conn, id)
}

/// Keychain cleanup before an SSH credential (and, by cascade, its database
/// connections) is deleted.
pub fn delete_passwords_for_credential(conn: &Connection, store: &dyn SecretStore, credential_id: i64) -> AppResult<()> {
    let mut stmt = conn.prepare("SELECT id FROM db_connections WHERE credential_id = ?1")?;
    let ids = stmt
        .query_map([credential_id], |r| r.get::<_, i64>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for id in ids {
        store.delete(id, SecretKind::DbPassword)?;
    }
    Ok(())
}

fn lock<'a>(db: &'a State<'_, Db>) -> AppResult<std::sync::MutexGuard<'a, Connection>> {
    db.0.lock().map_err(|e| AppError::Other(e.to_string()))
}

#[tauri::command]
pub fn list_db_connections(db: State<'_, Db>, credential_id: i64) -> AppResult<Vec<DbConnection>> {
    let conn = lock(&db)?;
    let mut stmt = conn.prepare(&format!("{SELECT} WHERE credential_id = ?1 ORDER BY name COLLATE NOCASE"))?;
    let rows = stmt
        .query_map([credential_id], from_row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

#[tauri::command]
pub async fn save_db_connection(
    db: State<'_, Db>,
    secrets: State<'_, Secrets>,
    sessions: State<'_, DbSessions>,
    input: DbConnectionInput,
) -> AppResult<DbConnection> {
    let id = input.id;
    let saved = {
        let mut conn = lock(&db)?;
        save(&mut conn, secrets.0.as_ref(), input)?
    };
    // An open session still uses the old settings.
    if let Some(id) = id {
        sessions.close(id).await;
    }
    Ok(saved)
}

#[tauri::command]
pub async fn delete_db_connection(
    db: State<'_, Db>,
    secrets: State<'_, Secrets>,
    sessions: State<'_, DbSessions>,
    id: i64,
) -> AppResult<()> {
    sessions.close(id).await;
    let conn = lock(&db)?;
    get(&conn, id)?;
    secrets.0.delete(id, SecretKind::DbPassword)?;
    conn.execute("DELETE FROM db_connections WHERE id = ?1", [id])?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

#[derive(Clone)]
enum Pool {
    Postgres(PgPool),
    Mysql(MySqlPool),
}

impl Pool {
    async fn close(&self) {
        match self {
            Pool::Postgres(p) => p.close().await,
            Pool::Mysql(p) => p.close().await,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DbSessionInfo {
    pub connection_id: i64,
    pub engine: Engine,
    pub server_version: String,
    /// Database the session is in (None for MySQL without a default database).
    pub database: Option<String>,
    pub user: String,
}

struct DbSession {
    pool: Pool,
    /// Stops and removes itself when the session is dropped.
    _tunnel: UnixTunnel,
    info: DbSessionInfo,
}

/// Open database sessions, keyed by saved connection id.
#[derive(Default)]
pub struct DbSessions(Mutex<HashMap<i64, Arc<DbSession>>>);

impl DbSessions {
    async fn get(&self, id: i64) -> AppResult<Arc<DbSession>> {
        self.0
            .lock()
            .await
            .get(&id)
            .cloned()
            .ok_or_else(|| AppError::Database("Not connected to this database. Reconnect it.".into()))
    }

    async fn close(&self, id: i64) {
        let session = self.0.lock().await.remove(&id);
        if let Some(s) = session {
            shutdown(&s).await;
        }
    }

    pub async fn close_all(&self) {
        let all: Vec<_> = self.0.lock().await.drain().map(|(_, s)| s).collect();
        for s in all {
            shutdown(&s).await;
        }
    }
}

async fn shutdown(s: &DbSession) {
    // The tunnel goes when the last reference to the session is dropped.
    s.pool.close().await;
}

/// Where the tunnel should lead. A Postgres socket may be given as its
/// directory (`/var/run/postgresql`); libpq then uses `.s.PGSQL.<port>` in it.
async fn forward_target(ssh: &SshSession, engine: Engine, host: Option<&str>, port: u16, socket: Option<&str>) -> AppResult<ForwardTo> {
    match socket {
        Some(path) => {
            let mut path = path.trim_end_matches('/').to_string();
            if engine == Engine::Postgres {
                let out = ssh.exec(&format!("test -d {}", shell_quote(&path))).await?;
                if out.status == 0 {
                    path = format!("{path}/.s.PGSQL.{port}");
                }
            }
            let out = ssh.exec(&format!("test -S {}", shell_quote(&path))).await?;
            if out.status != 0 {
                return Err(AppError::Database(format!("{path} is not a socket on the SSH host (or is not visible to this user)")));
            }
            Ok(ForwardTo::Socket(path))
        }
        None => Ok(ForwardTo::Tcp {
            host: host.unwrap_or("127.0.0.1").to_string(),
            port,
        }),
    }
}

/// Opens a tunnel and a small read-only pool, and reads server details.
async fn open(ssh: &SshSession, id: i64, n: &Normalized, password: Option<String>) -> AppResult<DbSession> {
    let to = forward_target(ssh, n.engine, n.host.as_deref(), n.port, n.socket_path.as_deref()).await?;
    // A private Unix socket, not a TCP port: no other local user or app can
    // ride the tunnel (e.g. to a database that trusts the SSH user via peer
    // auth). For Postgres the file name must be `.s.PGSQL.<port>`.
    let file_name = match n.engine {
        Engine::Postgres => format!(".s.PGSQL.{}", n.port),
        Engine::Mysql => "mysql.sock".to_string(),
    };
    let tunnel = ssh.forward_unix(to, &file_name).await?;
    // Name the server certificate must carry when TLS is verified.
    let tls_host = n.host.clone().unwrap_or_else(|| "localhost".into());

    let connected = async {
        let (pool, info) = match n.engine {
            Engine::Postgres => {
                let mut opts = PgConnectOptions::new_without_pgpass()
                    .host(&tls_host)
                    .port(n.port)
                    .socket(&tunnel.dir)
                    .username(&n.username)
                    .ssl_mode(match n.tls_mode {
                        TlsMode::Prefer => PgSslMode::Prefer,
                        TlsMode::Require => PgSslMode::Require,
                        TlsMode::Verify => PgSslMode::VerifyFull,
                    })
                    .application_name("kubedash");
                if let Some(ca) = &n.ca_cert_path {
                    opts = opts.ssl_root_cert(ca);
                }
                if let Some(p) = &password {
                    opts = opts.password(p);
                }
                if let Some(d) = &n.database {
                    opts = opts.database(d);
                }
                let pool = PgPoolOptions::new()
                    .max_connections(2)
                    .acquire_timeout(CONNECT_TIMEOUT)
                    .after_connect(|c, _| {
                        Box::pin(async move {
                            c.execute("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY; SET statement_timeout = '30s'")
                                .await?;
                            Ok(())
                        })
                    })
                    .connect_with(opts)
                    .await?;
                let row = sqlx::query("SELECT current_setting('server_version'), current_database()::text, current_user::text")
                    .fetch_one(&pool)
                    .await?;
                let info = DbSessionInfo {
                    connection_id: id,
                    engine: n.engine,
                    server_version: format!("PostgreSQL {}", row.try_get::<String, _>(0)?),
                    database: Some(row.try_get(1)?),
                    user: row.try_get(2)?,
                };
                (Pool::Postgres(pool), info)
            }
            Engine::Mysql => {
                let mut opts = MySqlConnectOptions::new()
                    .host(&tls_host)
                    .port(n.port)
                    .socket(&tunnel.socket)
                    .username(&n.username)
                    .ssl_mode(match n.tls_mode {
                        TlsMode::Prefer => MySqlSslMode::Preferred,
                        TlsMode::Require => MySqlSslMode::Required,
                        TlsMode::Verify => MySqlSslMode::VerifyIdentity,
                    });
                if let Some(ca) = &n.ca_cert_path {
                    opts = opts.ssl_ca(ca);
                }
                if let Some(p) = &password {
                    opts = opts.password(p);
                }
                if let Some(d) = &n.database {
                    opts = opts.database(d);
                }
                let pool = MySqlPoolOptions::new()
                    .max_connections(2)
                    .acquire_timeout(CONNECT_TIMEOUT)
                    .after_connect(|c, _| {
                        Box::pin(async move {
                            c.execute("SET SESSION TRANSACTION READ ONLY").await?;
                            Ok(())
                        })
                    })
                    .connect_with(opts)
                    .await?;
                let row = sqlx::query("SELECT CAST(VERSION() AS CHAR), CAST(DATABASE() AS CHAR), CAST(CURRENT_USER() AS CHAR)")
                    .fetch_one(&pool)
                    .await?;
                let version: String = row.try_get(0)?;
                let label = if version.to_lowercase().contains("mariadb") { "MariaDB" } else { "MySQL" };
                let info = DbSessionInfo {
                    connection_id: id,
                    engine: n.engine,
                    server_version: format!("{label} {}", version.split('-').next().unwrap_or(&version)),
                    database: row.try_get(1)?,
                    user: row.try_get(2)?,
                };
                (Pool::Mysql(pool), info)
            }
        };
        AppResult::Ok((pool, info))
    }
    .await;

    // On error the tunnel is dropped here, which stops it.
    let (pool, info) = connected?;
    Ok(DbSession { pool, _tunnel: tunnel, info })
}

/// Connects a saved database (or returns the session already open).
#[tauri::command]
pub async fn open_database(
    db: State<'_, Db>,
    secrets: State<'_, Secrets>,
    cluster: State<'_, ClusterState>,
    sessions: State<'_, DbSessions>,
    id: i64,
) -> AppResult<DbSessionInfo> {
    if let Ok(s) = sessions.get(id).await {
        return Ok(s.info.clone());
    }
    let saved = {
        let conn = lock(&db)?;
        get(&conn, id)?
    };
    let password = secrets.0.get(id, SecretKind::DbPassword)?;
    let ssh = cluster.ssh().await?;
    let n = Normalized {
        name: saved.name,
        engine: saved.engine,
        host: saved.host,
        port: saved.port,
        socket_path: saved.socket_path,
        username: saved.username,
        database: saved.database,
        tls_mode: saved.tls_mode,
        ca_cert_path: saved.ca_cert_path,
    };
    let session = open(&ssh, id, &n, password).await?;
    let info = session.info.clone();

    let previous = sessions.0.lock().await.insert(id, Arc::new(session));
    if let Some(p) = previous {
        // Opened twice concurrently: keep the newest.
        shutdown(&p).await;
    }
    if let Ok(conn) = lock(&db) {
        let _ = conn.execute("UPDATE db_connections SET last_used_at=CURRENT_TIMESTAMP WHERE id=?1", [id]);
    }
    Ok(info)
}

#[tauri::command]
pub async fn close_database(sessions: State<'_, DbSessions>, id: i64) -> AppResult<()> {
    sessions.close(id).await;
    Ok(())
}

/// "Test connection" on the form: connects with the form's values (a blank
/// password on an existing connection uses the saved one), then disconnects.
#[tauri::command]
pub async fn test_db_connection(
    secrets: State<'_, Secrets>,
    cluster: State<'_, ClusterState>,
    input: DbConnectionInput,
) -> AppResult<DbSessionInfo> {
    let n = normalize(&input)?;
    let password = match input.password.clone().filter(|p| !p.is_empty()) {
        Some(p) => Some(p),
        None if input.clear_password => None,
        None => match input.id {
            Some(id) => secrets.0.get(id, SecretKind::DbPassword)?,
            None => None,
        },
    };
    let ssh = cluster.ssh().await?;
    let session = open(&ssh, input.id.unwrap_or(0), &n, password).await?;
    let info = session.info.clone();
    shutdown(&session).await;
    Ok(info)
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TableInfo {
    pub schema: String,
    pub name: String,
    /// table, view, materialized view, foreign table, ...
    pub kind: String,
    /// The server's estimate; None when unknown (e.g. never analyzed, views).
    pub rows: Option<i64>,
    /// Data + indexes, in bytes.
    pub size_bytes: Option<i64>,
}

#[tauri::command]
pub async fn list_db_tables(sessions: State<'_, DbSessions>, id: i64) -> AppResult<Vec<TableInfo>> {
    let session = sessions.get(id).await?;
    match &session.pool {
        Pool::Postgres(pool) => {
            let rows = sqlx::query(
                "SELECT n.nspname::text, c.relname::text,
                        CASE c.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'table' WHEN 'v' THEN 'view'
                             WHEN 'm' THEN 'materialized view' WHEN 'f' THEN 'foreign table' END,
                        CASE WHEN c.relkind IN ('r','p','m') AND c.reltuples >= 0 THEN c.reltuples::int8 END,
                        CASE WHEN c.relkind IN ('r','p','m') THEN pg_total_relation_size(c.oid) END
                 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE c.relkind IN ('r','p','v','m','f')
                   AND NOT c.relispartition
                   AND n.nspname NOT IN ('pg_catalog', 'information_schema')
                   AND n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp%'
                 ORDER BY 1, 2",
            )
            .fetch_all(pool)
            .await?;
            rows.iter()
                .map(|r| {
                    Ok(TableInfo {
                        schema: r.try_get(0)?,
                        name: r.try_get(1)?,
                        kind: r.try_get(2)?,
                        rows: r.try_get(3)?,
                        size_bytes: r.try_get(4)?,
                    })
                })
                .collect()
        }
        Pool::Mysql(pool) => {
            let rows = sqlx::query(
                "SELECT CAST(TABLE_SCHEMA AS CHAR), CAST(TABLE_NAME AS CHAR),
                        CAST(CASE TABLE_TYPE WHEN 'BASE TABLE' THEN 'table' WHEN 'VIEW' THEN 'view'
                             WHEN 'SYSTEM VIEW' THEN 'system view' ELSE LOWER(TABLE_TYPE) END AS CHAR),
                        CAST(TABLE_ROWS AS SIGNED), CAST(DATA_LENGTH + INDEX_LENGTH AS SIGNED)
                 FROM information_schema.TABLES
                 WHERE TABLE_SCHEMA = DATABASE()
                    OR (DATABASE() IS NULL AND TABLE_SCHEMA NOT IN
                        ('mysql', 'information_schema', 'performance_schema', 'sys'))
                 ORDER BY 1, 2",
            )
            .fetch_all(pool)
            .await?;
            rows.iter()
                .map(|r| {
                    let kind: String = r.try_get(2)?;
                    let is_view = kind.contains("view");
                    Ok(TableInfo {
                        schema: r.try_get(0)?,
                        name: r.try_get(1)?,
                        rows: if is_view { None } else { r.try_get(3)? },
                        size_bytes: if is_view { None } else { r.try_get(4)? },
                        kind,
                    })
                })
                .collect()
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnInfo {
    pub name: String,
    pub data_type: String,
    pub nullable: bool,
    pub default: Option<String>,
    pub primary_key: bool,
}

async fn columns(pool: &Pool, schema: &str, table: &str) -> AppResult<Vec<ColumnInfo>> {
    let cols = match pool {
        Pool::Postgres(pool) => {
            let rows = sqlx::query(
                "SELECT a.attname::text, format_type(a.atttypid, a.atttypmod), NOT a.attnotnull,
                        pg_get_expr(d.adbin, d.adrelid), COALESCE(a.attnum = ANY(i.indkey), false)
                 FROM pg_attribute a
                 JOIN pg_class c ON c.oid = a.attrelid
                 JOIN pg_namespace n ON n.oid = c.relnamespace
                 LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
                 LEFT JOIN pg_index i ON i.indrelid = c.oid AND i.indisprimary
                 WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped
                 ORDER BY a.attnum",
            )
            .bind(schema)
            .bind(table)
            .fetch_all(pool)
            .await?;
            rows.iter()
                .map(|r| {
                    Ok(ColumnInfo {
                        name: r.try_get(0)?,
                        data_type: r.try_get(1)?,
                        nullable: r.try_get(2)?,
                        default: r.try_get(3)?,
                        primary_key: r.try_get(4)?,
                    })
                })
                .collect::<AppResult<Vec<_>>>()?
        }
        Pool::Mysql(pool) => {
            let rows = sqlx::query(
                "SELECT CAST(COLUMN_NAME AS CHAR), CAST(COLUMN_TYPE AS CHAR), IS_NULLABLE = 'YES',
                        CAST(COLUMN_DEFAULT AS CHAR), COLUMN_KEY = 'PRI'
                 FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
                 ORDER BY ORDINAL_POSITION",
            )
            .bind(schema)
            .bind(table)
            .fetch_all(pool)
            .await?;
            rows.iter()
                .map(|r| {
                    Ok(ColumnInfo {
                        name: r.try_get(0)?,
                        data_type: r.try_get(1)?,
                        nullable: r.try_get::<i64, _>(2)? != 0,
                        default: r.try_get(3)?,
                        primary_key: r.try_get::<i64, _>(4)? != 0,
                    })
                })
                .collect::<AppResult<Vec<_>>>()?
        }
    };
    if cols.is_empty() {
        return Err(AppError::NotFound(format!("table {schema}.{table}")));
    }
    Ok(cols)
}

#[tauri::command]
pub async fn db_table_columns(
    sessions: State<'_, DbSessions>,
    id: i64,
    schema: String,
    table: String,
) -> AppResult<Vec<ColumnInfo>> {
    let session = sessions.get(id).await?;
    columns(&session.pool, &schema, &table).await
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TablePreview {
    pub columns: Vec<ColumnInfo>,
    /// One JSON object per row, keyed by column name.
    pub rows: Vec<Value>,
    /// True when the table may have more rows than returned.
    pub truncated: bool,
}

fn quote_pg(ident: &str) -> String {
    format!("\"{}\"", ident.replace('"', "\"\""))
}

fn quote_mysql(ident: &str) -> String {
    format!("`{}`", ident.replace('`', "``"))
}

fn quote_mysql_str(s: &str) -> String {
    format!("'{}'", s.replace('\\', "\\\\").replace('\'', "''"))
}

/// The first `limit` rows of a table or view.
#[tauri::command]
pub async fn db_table_preview(
    sessions: State<'_, DbSessions>,
    id: i64,
    schema: String,
    table: String,
    limit: Option<u32>,
) -> AppResult<TablePreview> {
    let session = sessions.get(id).await?;
    let limit = limit.unwrap_or(100).clamp(1, MAX_PREVIEW_ROWS);
    // Also confirms the table exists, so the identifiers below are real names.
    let cols = columns(&session.pool, &schema, &table).await?;

    let raw: Vec<String> = match &session.pool {
        Pool::Postgres(pool) => {
            let sql = format!(
                "SELECT row_to_json(t)::text FROM (SELECT * FROM {}.{} LIMIT $1) t",
                quote_pg(&schema),
                quote_pg(&table)
            );
            // Identifiers are quoted and were just confirmed to name a real table.
            sqlx::query_scalar(sqlx::AssertSqlSafe(sql)).bind(limit as i64 + 1).fetch_all(pool).await?
        }
        Pool::Mysql(pool) => {
            let pairs = cols
                .iter()
                .map(|c| format!("{}, {}", quote_mysql_str(&c.name), quote_mysql(&c.name)))
                .collect::<Vec<_>>()
                .join(", ");
            let sql = format!(
                "SELECT CAST(JSON_OBJECT({pairs}) AS CHAR) FROM {}.{} LIMIT ?",
                quote_mysql(&schema),
                quote_mysql(&table)
            );
            // Identifiers are quoted and were just confirmed to name a real table.
            sqlx::query_scalar(sqlx::AssertSqlSafe(sql)).bind(limit as i64 + 1).fetch_all(pool).await?
        }
    };

    let truncated = raw.len() > limit as usize;
    let rows = raw
        .iter()
        .take(limit as usize)
        .map(|s| serde_json::from_str(s).map_err(|e| AppError::Database(format!("bad row JSON: {e}"))))
        .collect::<AppResult<Vec<Value>>>()?;
    Ok(TablePreview {
        columns: cols,
        rows,
        truncated,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secrets::MemoryStore;

    fn conn() -> Connection {
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let path = std::env::temp_dir()
            .join(format!("kubedash-dbtest-{}", std::process::id()))
            .join(format!("{n}.db"));
        let c = crate::db::open(&path).unwrap();
        c.execute(
            "INSERT INTO ssh_credentials (name, host, username, auth_method) VALUES ('h', 'h', 'u', 'password')",
            [],
        )
        .unwrap();
        c
    }

    fn input() -> DbConnectionInput {
        DbConnectionInput {
            id: None,
            credential_id: 1,
            name: String::new(),
            engine: Engine::Postgres,
            host: Some(" localhost ".into()),
            port: None,
            socket_path: None,
            username: " app ".into(),
            password: Some("s3cret".into()),
            clear_password: false,
            database: Some("orders".into()),
            tls_mode: TlsMode::Prefer,
            ca_cert_path: None,
        }
    }

    #[test]
    fn saves_with_defaults_and_keychain_password() {
        let mut c = conn();
        let store = MemoryStore::default();
        let saved = save(&mut c, &store, input()).unwrap();
        assert_eq!(saved.port, 5432);
        assert_eq!(saved.host.as_deref(), Some("localhost"));
        assert_eq!(saved.username, "app");
        assert_eq!(saved.name, "orders @ localhost");
        assert!(saved.has_password);
        assert_eq!(store.get(saved.id, SecretKind::DbPassword).unwrap().as_deref(), Some("s3cret"));

        // Blank password on update keeps it; clear_password removes it.
        let mut edit = input();
        edit.id = Some(saved.id);
        edit.password = None;
        assert!(save(&mut c, &store, edit).unwrap().has_password);
        let mut edit = input();
        edit.id = Some(saved.id);
        edit.password = None;
        edit.clear_password = true;
        assert!(!save(&mut c, &store, edit).unwrap().has_password);
        assert_eq!(store.get(saved.id, SecretKind::DbPassword).unwrap(), None);
    }

    #[test]
    fn socket_wins_over_host_and_must_be_absolute() {
        let mut c = conn();
        let store = MemoryStore::default();
        let mut i = input();
        i.engine = Engine::Mysql;
        i.socket_path = Some("/var/run/mysqld/mysqld.sock".into());
        let saved = save(&mut c, &store, i).unwrap();
        assert_eq!(saved.host, None);
        assert_eq!(saved.port, 3306);

        let mut i = input();
        i.socket_path = Some("mysqld.sock".into());
        assert!(save(&mut c, &store, i).is_err());

        let mut i = input();
        i.host = None;
        assert!(save(&mut c, &store, i).is_err());
    }

    #[test]
    fn credential_delete_cleans_up_passwords() {
        let mut c = conn();
        let store = MemoryStore::default();
        let saved = save(&mut c, &store, input()).unwrap();
        delete_passwords_for_credential(&c, &store, 1).unwrap();
        assert_eq!(store.get(saved.id, SecretKind::DbPassword).unwrap(), None);
        c.execute("DELETE FROM ssh_credentials WHERE id = 1", []).unwrap();
        let left: i64 = c.query_row("SELECT COUNT(*) FROM db_connections", [], |r| r.get(0)).unwrap();
        assert_eq!(left, 0);
    }

    #[test]
    fn identifiers_are_quoted() {
        assert_eq!(quote_pg(r#"we"ird"#), r#""we""ird""#);
        assert_eq!(quote_mysql("we`ird"), "`we``ird`");
        assert_eq!(quote_mysql_str(r"it's\"), r"'it''s\\'");
    }
}
