use serde::{ser::SerializeStruct, Serialize, Serializer};

/// Error type returned by every Tauri command.
///
/// Serialized as `{ code, message, fingerprint? }` so the frontend can show the
/// message and react to specific cases (e.g. asking to trust a host key).
#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("database error: {0}")]
    Db(#[from] rusqlite::Error),

    #[error("io error: {0}")]
    Io(#[from] std::io::Error),

    #[error("{0}")]
    Invalid(String),

    #[error("not found: {0}")]
    NotFound(String),

    #[error("SSH: {0}")]
    Ssh(String),

    /// The server's host key is not in ~/.ssh/known_hosts. The user may
    /// choose to trust it and retry.
    #[error("The authenticity of host {host} can't be established. Key fingerprint is {fingerprint}.")]
    UnknownHostKey { host: String, fingerprint: String },

    /// The server's host key differs from the one in ~/.ssh/known_hosts.
    #[error(
        "WARNING: the host key for {host} has changed (now {fingerprint}). This could mean someone \
         is intercepting the connection. Fix line {line} of ~/.ssh/known_hosts if the change is expected."
    )]
    HostKeyChanged {
        host: String,
        fingerprint: String,
        line: usize,
    },

    #[error("Kubernetes: {0}")]
    Kube(String),

    #[error("Database: {0}")]
    Database(String),

    #[error("Not connected to a cluster")]
    NotConnected,

    #[error("{0}")]
    Forbidden(String),

    #[error("{0}")]
    Other(String),
}

impl AppError {
    fn code(&self) -> &'static str {
        match self {
            AppError::Db(_) => "db",
            AppError::Io(_) => "io",
            AppError::Invalid(_) => "invalid",
            AppError::NotFound(_) => "not_found",
            AppError::Ssh(_) => "ssh",
            AppError::UnknownHostKey { .. } => "unknown_host_key",
            AppError::HostKeyChanged { .. } => "host_key_changed",
            AppError::Kube(_) => "kube",
            AppError::Database(_) => "database",
            AppError::NotConnected => "not_connected",
            AppError::Forbidden(_) => "forbidden",
            AppError::Other(_) => "other",
        }
    }
}

impl Serialize for AppError {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut s = serializer.serialize_struct("AppError", 3)?;
        s.serialize_field("code", self.code())?;
        s.serialize_field("message", &self.to_string())?;
        match self {
            AppError::UnknownHostKey { fingerprint, .. }
            | AppError::HostKeyChanged { fingerprint, .. } => {
                s.serialize_field("fingerprint", fingerprint)?
            }
            _ => s.skip_field("fingerprint")?,
        }
        s.end()
    }
}

impl From<russh::Error> for AppError {
    fn from(e: russh::Error) -> Self {
        AppError::Ssh(e.to_string())
    }
}

impl From<kube::Error> for AppError {
    fn from(e: kube::Error) -> Self {
        AppError::Kube(e.to_string())
    }
}

impl From<sqlx::Error> for AppError {
    fn from(e: sqlx::Error) -> Self {
        match e {
            sqlx::Error::Database(db) => AppError::Database(db.message().to_string()),
            sqlx::Error::Tls(e) => AppError::Database(format!(
                "TLS failed: {e}. If the certificate can't be verified, choose the server's CA file \
                 (for RDS, Amazon's global-bundle.pem) or use a TLS mode that doesn't verify."
            )),
            sqlx::Error::PoolTimedOut => AppError::Database(
                "timed out connecting. Check the host, port or socket as seen from the SSH host.".into(),
            ),
            e => AppError::Database(e.to_string()),
        }
    }
}

pub type AppResult<T> = Result<T, AppError>;
