import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";

import type { ClusterInfo } from "./cluster";

/** Opens a new window on `content` (any JSON), showing the connected cluster. */
export const openWindow = (title: string, content: unknown) =>
  invoke<void>("open_window", { title, content: JSON.stringify(content) });

/**
 * What this window was opened to show: null in the main window, which starts
 * on the login page.
 */
export async function windowContext<T>(): Promise<{ content: T; cluster: ClusterInfo } | null> {
  const context = await invoke<{ content: string; cluster: ClusterInfo } | null>("window_context");
  return context && { content: JSON.parse(context.content) as T, cluster: context.cluster };
}

export const closeThisWindow = () => getCurrentWindow().close();

/** False in a window opened from a tab. */
export const isMainWindow = () => getCurrentWindow().label === "main";
