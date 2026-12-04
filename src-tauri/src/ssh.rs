//! SSH session to the host that can reach the Kubernetes API server: login,
//! host-key verification against ~/.ssh/known_hosts, running commands, and
//! local port forwarding (like `ssh -L`).

use std::{
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::Duration,
};

use russh::{
    client::{self, AuthResult},
    keys::{
        self, known_hosts, HashAlg, PrivateKeyWithHashAlg, PublicKeyOrCertificate,
    },
    ChannelMsg, Disconnect,
};
use tokio::{net::TcpListener, task::JoinHandle};

use crate::{
    credentials::AuthMethod,
    error::{AppError, AppResult},
};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

/// Everything needed to open an SSH session.
pub struct SshTarget {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_method: AuthMethod,
    pub key_path: Option<String>,
    pub password: Option<String>,
    pub passphrase: Option<String>,
    /// SHA256 fingerprint of a host key the user has just agreed to trust. It
    /// is added to ~/.ssh/known_hosts when the server presents it.
    pub trusted_fingerprint: Option<String>,
}

struct Handler {
    host: String,
    port: u16,
    trusted_fingerprint: Option<String>,
    /// Why the host key was rejected, if it was.
    rejection: Arc<Mutex<Option<AppError>>>,
}

impl Handler {
    fn reject(&self, err: AppError) -> Result<bool, russh::Error> {
        *self.rejection.lock().unwrap() = Some(err);
        Ok(false)
    }
}

impl client::Handler for Handler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let key = match server_key {
            PublicKeyOrCertificate::PublicKey { key, .. } => key,
            PublicKeyOrCertificate::Certificate(_) => {
                return self.reject(AppError::Ssh(
                    "SSH host certificates are not supported yet".into(),
                ));
            }
        };
        let fingerprint = key.fingerprint(HashAlg::Sha256).to_string();
        let host = if self.port == 22 {
            self.host.clone()
        } else {
            format!("[{}]:{}", self.host, self.port)
        };

        match known_hosts::check_known_hosts(&self.host, self.port, key) {
            Ok(true) => Ok(true),
            Err(keys::Error::KeyChanged { line }) => self.reject(AppError::HostKeyChanged {
                host,
                fingerprint,
                line,
            }),
            // Not recorded yet (or no known_hosts file).
            _ => {
                if self.trusted_fingerprint.as_deref() == Some(fingerprint.as_str()) {
                    if let Err(e) = known_hosts::learn_known_hosts(&self.host, self.port, key) {
                        eprintln!("could not record host key in known_hosts: {e}");
                    }
                    Ok(true)
                } else {
                    self.reject(AppError::UnknownHostKey { host, fingerprint })
                }
            }
        }
    }
}

pub struct ExecOutput {
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub status: u32,
}

impl ExecOutput {
    pub fn stderr_text(&self) -> String {
        String::from_utf8_lossy(&self.stderr).trim().to_string()
    }
}

/// Where a forwarded local port leads, as seen from the SSH host.
#[derive(Debug, Clone)]
pub enum ForwardTo {
    Tcp { host: String, port: u16 },
    /// A Unix domain socket on the SSH host (needs `AllowStreamLocalForwarding`,
    /// which OpenSSH enables by default).
    Socket(String),
}

/// A forwarded Unix socket; see [`SshSession::forward_unix`].
pub struct UnixTunnel {
    /// Private (0700) directory holding the socket.
    pub dir: std::path::PathBuf,
    pub socket: std::path::PathBuf,
    task: JoinHandle<()>,
}

impl Drop for UnixTunnel {
    fn drop(&mut self) {
        self.task.abort();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

async fn open_channel(
    handle: &client::Handle<Handler>,
    to: &ForwardTo,
    originator: &str,
    originator_port: u16,
) -> Result<russh::Channel<client::Msg>, russh::Error> {
    match to {
        ForwardTo::Tcp { host, port } => {
            handle
                .channel_open_direct_tcpip(host.clone(), *port as u32, originator.to_string(), originator_port as u32)
                .await
        }
        ForwardTo::Socket(path) => handle.channel_open_direct_streamlocal(path.clone()).await,
    }
}

/// Cheap to clone: clones share one SSH connection.
#[derive(Clone)]
pub struct SshSession {
    handle: Arc<client::Handle<Handler>>,
}

impl SshSession {
    pub async fn connect(target: SshTarget) -> AppResult<Self> {
        let config = Arc::new(client::Config {
            keepalive_interval: Some(Duration::from_secs(30)),
            ..Default::default()
        });
        let rejection = Arc::new(Mutex::new(None));
        let handler = Handler {
            host: target.host.clone(),
            port: target.port,
            trusted_fingerprint: target.trusted_fingerprint.clone(),
            rejection: rejection.clone(),
        };

        let addr = (target.host.as_str(), target.port);
        let connected = tokio::time::timeout(CONNECT_TIMEOUT, client::connect(config, addr, handler))
            .await
            .map_err(|_| {
                AppError::Ssh(format!(
                    "timed out connecting to {}:{}",
                    target.host, target.port
                ))
            })?;
        let mut handle = match connected {
            Ok(h) => h,
            Err(e) => {
                // Prefer the specific host-key reason over russh's generic error.
                return Err(rejection.lock().unwrap().take().unwrap_or_else(|| e.into()));
            }
        };

        let result = match target.auth_method {
            AuthMethod::Password => {
                let password = target
                    .password
                    .ok_or_else(|| AppError::Invalid("No password saved for this connection".into()))?;
                handle.authenticate_password(&target.username, password).await?
            }
            AuthMethod::Key => {
                let path = target
                    .key_path
                    .ok_or_else(|| AppError::Invalid("No key file set for this connection".into()))?;
                let key = keys::load_secret_key(&path, target.passphrase.as_deref()).map_err(|e| match e {
                    keys::Error::KeyIsEncrypted => AppError::Invalid(
                        "The private key is encrypted. Edit the connection and add its passphrase.".into(),
                    ),
                    e => AppError::Invalid(format!("Could not load key {path}: {e}")),
                })?;
                let hash = handle.best_supported_rsa_hash().await?.flatten();
                handle
                    .authenticate_publickey(
                        &target.username,
                        PrivateKeyWithHashAlg::new(Arc::new(key), hash),
                    )
                    .await?
            }
        };
        if !matches!(result, AuthResult::Success) {
            return Err(AppError::Ssh(format!(
                "authentication failed for {}@{}",
                target.username, target.host
            )));
        }

        Ok(Self {
            handle: Arc::new(handle),
        })
    }

    /// Runs `command` on the remote host and collects its output.
    pub async fn exec(&self, command: &str) -> AppResult<ExecOutput> {
        let mut channel = self.handle.channel_open_session().await?;
        channel.exec(true, command).await?;
        let mut out = ExecOutput {
            stdout: Vec::new(),
            stderr: Vec::new(),
            status: 255,
        };
        while let Some(msg) = channel.wait().await {
            match msg {
                ChannelMsg::Data { ref data } => out.stdout.extend_from_slice(data),
                // ext = 1 is stderr
                ChannelMsg::ExtendedData { ref data, ext: 1 } => out.stderr.extend_from_slice(data),
                ChannelMsg::ExitStatus { exit_status } => out.status = exit_status,
                _ => {}
            }
        }
        Ok(out)
    }

    /// Reads a file on the remote host.
    pub async fn read_file(&self, path: &str) -> AppResult<Vec<u8>> {
        let quoted = match path.strip_prefix("~/") {
            Some(rest) => format!("\"$HOME\"/{}", shell_quote(rest)),
            None => shell_quote(path),
        };
        let out = self.exec(&format!("cat -- {quoted}")).await?;
        if out.status != 0 {
            return Err(AppError::Ssh(format!(
                "could not read {path} on the remote host: {}",
                out.stderr_text()
            )));
        }
        Ok(out.stdout)
    }

    /// Listens on 127.0.0.1:<random port> and forwards every connection
    /// through SSH to `remote_host:remote_port` (resolved on the remote side).
    pub async fn forward_local_port(
        &self,
        remote_host: String,
        remote_port: u16,
    ) -> AppResult<(u16, JoinHandle<()>)> {
        self.forward_local(ForwardTo::Tcp {
            host: remote_host,
            port: remote_port,
        })
        .await
    }

    /// Listens on 127.0.0.1:<random port> and forwards every connection
    /// through SSH to `to`. Any local process can connect to that port, so use
    /// this only where the far end authenticates every client itself (the
    /// Kubernetes API server); prefer [`Self::forward_unix`] otherwise.
    pub async fn forward_local(&self, to: ForwardTo) -> AppResult<(u16, JoinHandle<()>)> {
        let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).await?;
        let local_port = listener.local_addr()?.port();
        let handle = self.handle.clone();

        let task = tokio::spawn(async move {
            while let Ok((mut socket, peer)) = listener.accept().await {
                let handle = handle.clone();
                let to = to.clone();
                tokio::spawn(async move {
                    match open_channel(&handle, &to, &peer.ip().to_string(), peer.port()).await {
                        Ok(channel) => {
                            let mut stream = channel.into_stream();
                            let _ = tokio::io::copy_bidirectional(&mut socket, &mut stream).await;
                        }
                        Err(e) => eprintln!("SSH tunnel: could not open channel: {e}"),
                    }
                });
            }
        });

        Ok((local_port, task))
    }

    /// Like [`Self::forward_local`], but listens on a Unix socket named
    /// `file_name` inside a new directory only the current user can open
    /// (0700), so other users and sandboxed apps can't use the tunnel.
    /// Dropping the returned [`UnixTunnel`] stops it and removes the directory.
    pub async fn forward_unix(&self, to: ForwardTo, file_name: &str) -> AppResult<UnixTunnel> {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("kubedash-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir); // left over from a crashed run with the same pid
        // mode() applies at creation: never a moment where others can enter.
        std::fs::DirBuilder::new().mode(0o700).create(&dir)?;
        let socket = dir.join(file_name);
        // macOS limits socket paths to 104 bytes.
        if socket.as_os_str().len() > 100 {
            let _ = std::fs::remove_dir_all(&dir);
            return Err(AppError::Other(format!("tunnel socket path too long: {}", socket.display())));
        }
        let listener = match tokio::net::UnixListener::bind(&socket) {
            Ok(l) => l,
            Err(e) => {
                let _ = std::fs::remove_dir_all(&dir);
                return Err(e.into());
            }
        };
        std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600))?;

        let handle = self.handle.clone();
        let task = tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let handle = handle.clone();
                let to = to.clone();
                tokio::spawn(async move {
                    match open_channel(&handle, &to, "127.0.0.1", 0).await {
                        Ok(channel) => {
                            let mut stream = channel.into_stream();
                            let _ = tokio::io::copy_bidirectional(&mut socket, &mut stream).await;
                        }
                        Err(e) => eprintln!("SSH tunnel: could not open channel: {e}"),
                    }
                });
            }
        });

        Ok(UnixTunnel { dir, socket, task })
    }

    pub async fn disconnect(&self) {
        let _ = self
            .handle
            .disconnect(Disconnect::ByApplication, "", "en")
            .await;
    }
}

/// Quotes `s` for a POSIX shell.
pub fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}
