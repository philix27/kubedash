//! Storage for SSH passwords and key passphrases.
//!
//! Secrets live in the OS credential store (the macOS Keychain), never in
//! SQLite. Each secret is one Keychain item: service = the app identifier,
//! account = `ssh-credential:<id>:<kind>`, or `db-connection:<id>:password`
//! for database passwords (the id is then the database connection's id), or
//! `api-doc:<id>:environments` for an API doc's environments.

use crate::error::{AppError, AppResult};

const SERVICE: &str = "com.kubedash.app";
/// Service name used before the app was renamed from "kubedaash".
const LEGACY_SERVICE: &str = "com.kubedaash.app";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SecretKind {
    Password,
    Passphrase,
    /// Password of a saved database connection.
    DbPassword,
    /// Environments of a saved API doc (they hold tokens), as one JSON value.
    ApiEnvironments,
}

impl SecretKind {
    fn as_str(self) -> &'static str {
        match self {
            SecretKind::Password => "password",
            SecretKind::Passphrase => "passphrase",
            SecretKind::DbPassword => "password",
            SecretKind::ApiEnvironments => "environments",
        }
    }
}

fn account(credential_id: i64, kind: SecretKind) -> String {
    match kind {
        SecretKind::DbPassword => format!("db-connection:{credential_id}:{}", kind.as_str()),
        SecretKind::ApiEnvironments => format!("api-doc:{credential_id}:{}", kind.as_str()),
        _ => format!("ssh-credential:{credential_id}:{}", kind.as_str()),
    }
}

pub trait SecretStore: Send + Sync {
    fn set(&self, credential_id: i64, kind: SecretKind, value: &str) -> AppResult<()>;
    fn get(&self, credential_id: i64, kind: SecretKind) -> AppResult<Option<String>>;
    /// Deleting a secret that does not exist is not an error.
    fn delete(&self, credential_id: i64, kind: SecretKind) -> AppResult<()>;
}

/// Tauri managed state wrapping the active store.
pub struct Secrets(pub Box<dyn SecretStore>);

/// Backed by the macOS Keychain (via the `keyring` crate).
pub struct KeychainStore;

impl KeychainStore {
    fn entry(credential_id: i64, kind: SecretKind) -> AppResult<keyring::Entry> {
        keyring::Entry::new(SERVICE, &account(credential_id, kind)).map_err(keychain_err)
    }
}

fn keychain_err(e: keyring::Error) -> AppError {
    AppError::Other(format!("Keychain error: {e}"))
}

impl SecretStore for KeychainStore {
    fn set(&self, credential_id: i64, kind: SecretKind, value: &str) -> AppResult<()> {
        Self::entry(credential_id, kind)?
            .set_password(value)
            .map_err(keychain_err)
    }

    fn get(&self, credential_id: i64, kind: SecretKind) -> AppResult<Option<String>> {
        match Self::entry(credential_id, kind)?.get_password() {
            Ok(v) => Ok(Some(v)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(keychain_err(e)),
        }
    }

    fn delete(&self, credential_id: i64, kind: SecretKind) -> AppResult<()> {
        match Self::entry(credential_id, kind)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(keychain_err(e)),
        }
    }
}

/// Moves secrets saved under the pre-rename Keychain service to the current
/// one. `items` are the (id, kind) pairs the database says exist. Safe to run
/// on every start: only items still under the old service are touched.
pub fn migrate_legacy_keychain(items: &[(i64, SecretKind)]) -> AppResult<usize> {
    let mut moved = 0;
    for &(id, kind) in items {
        let old = keyring::Entry::new(LEGACY_SERVICE, &account(id, kind)).map_err(keychain_err)?;
        let value = match old.get_password() {
            Ok(v) => v,
            Err(keyring::Error::NoEntry) => continue,
            Err(e) => return Err(keychain_err(e)),
        };
        if KeychainStore.get(id, kind)?.is_none() {
            KeychainStore.set(id, kind, &value)?;
        }
        match old.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => {}
            Err(e) => return Err(keychain_err(e)),
        }
        moved += 1;
    }
    Ok(moved)
}

/// In-memory store for tests, so they never touch the real Keychain.
#[cfg(test)]
#[derive(Default)]
pub struct MemoryStore(std::sync::Mutex<std::collections::HashMap<String, String>>);

#[cfg(test)]
impl SecretStore for MemoryStore {
    fn set(&self, credential_id: i64, kind: SecretKind, value: &str) -> AppResult<()> {
        self.0
            .lock()
            .unwrap()
            .insert(account(credential_id, kind), value.to_string());
        Ok(())
    }

    fn get(&self, credential_id: i64, kind: SecretKind) -> AppResult<Option<String>> {
        Ok(self.0.lock().unwrap().get(&account(credential_id, kind)).cloned())
    }

    fn delete(&self, credential_id: i64, kind: SecretKind) -> AppResult<()> {
        self.0.lock().unwrap().remove(&account(credential_id, kind));
        Ok(())
    }
}
