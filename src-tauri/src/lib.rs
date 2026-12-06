mod apidocs;
mod auth;
mod cluster;
mod credentials;
mod database;
mod db;
mod envedit;
mod envexport;
mod error;
mod live;
mod nslogs;
mod pods;
mod secretimport;
mod secretview;
mod secrets;
mod ssh;
mod windows;

use std::sync::Mutex;

use tauri::Manager;

/// The app was called "kubedaash" (identifier com.kubedaash.app) before. On
/// the first start under the new name, copy the saved connections database
/// over from the old data folder. The old folder is left in place.
fn migrate_legacy_data_dir(data_dir: &std::path::Path, db_path: &std::path::Path) -> std::io::Result<()> {
    if db_path.exists() {
        return Ok(());
    }
    let Some(legacy_dir) = data_dir.parent().map(|p| p.join("com.kubedaash.app")) else {
        return Ok(());
    };
    let legacy_db = legacy_dir.join("kubedaash.db");
    if !legacy_db.exists() {
        return Ok(());
    }
    std::fs::create_dir_all(data_dir)?;
    // WAL mode: the -wal file may hold committed changes not yet in the main file.
    for suffix in ["-wal", "-shm"] {
        let from = legacy_dir.join(format!("kubedaash.db{suffix}"));
        if from.exists() {
            std::fs::copy(&from, data_dir.join(format!("kubedash.db{suffix}")))?;
        }
    }
    std::fs::copy(&legacy_db, db_path)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            // e.g. ~/Library/Application Support/com.kubedash.app/kubedash.db on macOS
            let data_dir = app.path().app_data_dir()?;
            let db_path = data_dir.join("kubedash.db");
            migrate_legacy_data_dir(&data_dir, &db_path)?;
            let mut conn = db::open(&db_path)?;
            if let Err(e) = secrets::migrate_legacy_keychain(&db::secret_items(&conn)?) {
                eprintln!("could not move Keychain items from the old app name: {e}");
            }

            // Passwords and passphrases live in the macOS Keychain.
            let store = secrets::KeychainStore;
            credentials::migrate_plaintext_secrets(&mut conn, &store)?;

            app.manage(db::Db(Mutex::new(conn)));
            app.manage(secrets::Secrets(Box::new(store)));
            app.manage(cluster::ClusterState::default());
            app.manage(pods::LogStreams::default());
            app.manage(database::DbSessions::default());
            app.manage(windows::WindowContents::default());
            app.manage(live::LiveLists::default());
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                let app = window.app_handle();
                if window.label() == windows::MAIN_WINDOW {
                    // The main window owns the session: the others close with it.
                    windows::close_extra(app);
                } else {
                    windows::forget(app, window.label());
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            windows::open_window,
            windows::window_context,
            credentials::list_ssh_credentials,
            credentials::save_ssh_credential,
            credentials::delete_ssh_credential,
            credentials::touch_ssh_credential,
            credentials::set_last_namespace,
            cluster::connect_cluster,
            cluster::test_connection,
            cluster::disconnect_cluster,
            cluster::connection_status,
            cluster::cluster_overview,
            live::list_resources,
            pods::get_pod,
            pods::pod_events,
            pods::pod_metrics,
            pods::pod_logs,
            pods::start_log_stream,
            pods::stop_log_stream,
            pods::reveal_container_secrets,
            pods::pod_action,
        nslogs::namespace_logs,
            envedit::env_edit_target,
            envedit::update_container_env,
            envedit::container_config_values,
            envexport::export_container_env,
        secretimport::secret_import_preview,
        secretimport::secret_import_apply,
        secretview::secret_detail,
        secretview::reveal_secret_key,
        secretview::update_secret_key,
            apidocs::list_api_docs,
            apidocs::get_api_doc,
            apidocs::save_api_doc,
            apidocs::delete_api_doc,
            apidocs::save_api_environments,
            apidocs::fetch_api_spec,
            apidocs::send_api_request,
            database::list_db_connections,
            database::save_db_connection,
            database::delete_db_connection,
            database::test_db_connection,
            database::open_database,
            database::close_database,
            database::list_databases,
            database::list_db_tables,
            database::db_table_columns,
            database::db_table_preview,
            database::db_table_details,
            database::db_run_query,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
