//! Extra windows. A tab of the main window can be opened in a window of its
//! own; that window shows the same cluster connection and starts on that tab.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use crate::cluster::{ClusterInfo, ClusterState};
use crate::error::{AppError, AppResult};

pub const MAIN_WINDOW: &str = "main";
/// Labels of the extra windows start with this; the capability file allows `tab-*`.
const LABEL_PREFIX: &str = "tab-";
/// What a window opens on is a small piece of JSON written by the frontend.
const MAX_CONTENT_BYTES: usize = 8 * 1024;

/// What each extra window was opened to show, by window label.
#[derive(Default)]
pub struct WindowContents(Mutex<HashMap<String, String>>);

static NEXT_WINDOW: AtomicU32 = AtomicU32::new(1);

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowContext {
    /// The JSON the opening window passed to `open_window`.
    pub content: String,
    pub cluster: ClusterInfo,
}

/// Opens a new window on `content` (opaque to the backend). Needs a connected cluster.
#[tauri::command]
pub async fn open_window(
    app: AppHandle,
    cluster: State<'_, ClusterState>,
    contents: State<'_, WindowContents>,
    title: String,
    content: String,
) -> AppResult<()> {
    if content.len() > MAX_CONTENT_BYTES {
        return Err(AppError::Invalid("that is too much to open in a window".into()));
    }
    if cluster.info().await.is_none() {
        return Err(AppError::NotConnected);
    }
    let label = format!("{LABEL_PREFIX}{}", NEXT_WINDOW.fetch_add(1, Ordering::Relaxed));
    contents
        .0
        .lock()
        .map_err(|e| AppError::Other(e.to_string()))?
        .insert(label.clone(), content);

    let title: String = title.chars().filter(|c| !c.is_control()).take(120).collect();
    let built = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App("index.html".into()))
        .title(if title.is_empty() { "kubedash".to_string() } else { format!("{title} · kubedash") })
        .inner_size(1100.0, 760.0)
        .min_inner_size(900.0, 600.0)
        .build();
    if let Err(e) = built {
        forget(&app, &label);
        return Err(AppError::Other(format!("could not open the window: {e}")));
    }
    Ok(())
}

/// What the calling window was opened to show. `None` in the main window, or
/// when the cluster connection is gone.
#[tauri::command]
pub async fn window_context(
    window: WebviewWindow,
    cluster: State<'_, ClusterState>,
    contents: State<'_, WindowContents>,
) -> AppResult<Option<WindowContext>> {
    let content = contents
        .0
        .lock()
        .map_err(|e| AppError::Other(e.to_string()))?
        .get(window.label())
        .cloned();
    let (Some(content), Some(cluster)) = (content, cluster.info().await) else {
        return Ok(None);
    };
    Ok(Some(WindowContext { content, cluster }))
}

/// Drops what is remembered about a window that is gone.
pub fn forget(app: &AppHandle, label: &str) {
    if let Ok(mut contents) = app.state::<WindowContents>().0.lock() {
        contents.remove(label);
    }
}

/// Closes every extra window: they show a connection that is going away.
pub fn close_extra(app: &AppHandle) {
    for (label, window) in app.webview_windows() {
        if label.starts_with(LABEL_PREFIX) {
            let _ = window.close();
        }
    }
}
