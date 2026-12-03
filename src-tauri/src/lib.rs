mod cluster;
mod credentials;
mod db;
mod error;
mod secrets;
mod ssh;

use std::sync::Mutex;

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            // e.g. ~/Library/Application Support/com.kubedaash.app/kubedaash.db on macOS
            let db_path = app.path().app_data_dir()?.join("kubedaash.db");
            let mut conn = db::open(&db_path)?;

            // Passwords and passphrases live in the macOS Keychain.
            let store = secrets::KeychainStore;
            credentials::migrate_plaintext_secrets(&mut conn, &store)?;

            app.manage(db::Db(Mutex::new(conn)));
            app.manage(secrets::Secrets(Box::new(store)));
            app.manage(cluster::ClusterState::default());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            credentials::list_ssh_credentials,
            credentials::save_ssh_credential,
            credentials::delete_ssh_credential,
            credentials::touch_ssh_credential,
            cluster::connect_cluster,
            cluster::test_connection,
            cluster::disconnect_cluster,
            cluster::cluster_overview,
            cluster::list_resources,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
