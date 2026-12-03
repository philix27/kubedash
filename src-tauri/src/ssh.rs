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

    /// Runs `command` on the remote host. Returns (stdout, exit status).
    pub async fn exec(&self, command: &str) -> AppResult<(Vec<u8>, u32)> {
        let mut channel = self.handle.channel_open_session().await?;
        channel.exec(true, command).await?;
        let mut stdout = Vec::new();
        let mut status = None;
        while let Some(msg) = channel.wait().await {
            match msg {
                ChannelMsg::Data { ref data } => stdout.extend_from_slice(data),
                ChannelMsg::ExitStatus { exit_status } => status = Some(exit_status),
                _ => {}
            }
        }
        Ok((stdout, status.unwrap_or(255)))
    }

    /// Reads a file on the remote host.
    pub async fn read_file(&self, path: &str) -> AppResult<Vec<u8>> {
        let quoted = match path.strip_prefix("~/") {
            Some(rest) => format!("\"$HOME\"/{}", shell_quote(rest)),
            None => shell_quote(path),
        };
        let (out, status) = self.exec(&format!("cat -- {quoted}")).await?;
        if status != 0 {
            return Err(AppError::Ssh(format!("could not read {path} on the remote host")));
        }
        Ok(out)
    }

    /// Listens on 127.0.0.1:<random port> and forwards every connection
    /// through SSH to `remote_host:remote_port` (resolved on the remote side).
    pub async fn forward_local_port(
        &self,
        remote_host: String,
        remote_port: u16,
    ) -> AppResult<(u16, JoinHandle<()>)> {
        let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).await?;
        let local_port = listener.local_addr()?.port();
        let handle = self.handle.clone();

        let task = tokio::spawn(async move {
            while let Ok((mut socket, peer)) = listener.accept().await {
                let handle = handle.clone();
                let host = remote_host.clone();
                tokio::spawn(async move {
                    let channel = handle
                        .channel_open_direct_tcpip(
                            host,
                            remote_port as u32,
                            peer.ip().to_string(),
                            peer.port() as u32,
                        )
                        .await;
                    match channel {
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
