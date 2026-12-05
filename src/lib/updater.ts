import { useEffect, useState, useSyncExternalStore } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { isTauri } from "@tauri-apps/api/core";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { toast } from "sonner";

import { errorMessage } from "@/lib/credentials";

/** How often a running app looks for a newer release. */
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
const TOAST_ID = "app-update";

/** Nothing to update in `npm run dev` or a plain browser. */
export const canUpdate = isTauri() && !import.meta.env.DEV;

export interface UpdateState {
  /** A newer release, once a check has found one. */
  update: Update | null;
  checking: boolean;
  installing: boolean;
  /** The last check finished and found nothing newer. */
  upToDate: boolean;
  /** Why the last check failed (offline, GitHub down). */
  error: string | null;
}

let state: UpdateState = { update: null, checking: false, installing: false, upToDate: false, error: null };
const listeners = new Set<() => void>();

function set(patch: Partial<UpdateState>) {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

/** What is known about updates; shared by the startup check and Settings. */
export function useUpdateState(): UpdateState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
  );
}

/** Asks GitHub Releases for a newer version. Resolves to it, or null. */
export async function checkForUpdate(): Promise<Update | null> {
  if (!canUpdate || state.checking || state.installing) return state.update;
  set({ checking: true, error: null });
  try {
    const update = await check();
    set({ update, checking: false, upToDate: !update });
    return update;
  } catch (err) {
    console.warn("update check failed", err);
    set({ checking: false, upToDate: false, error: errorMessage(err) });
    return null;
  }
}

/** Downloads the update, installs it over the running app and restarts. */
export async function installUpdate() {
  const update = state.update;
  if (!update || state.installing) return;
  set({ installing: true });
  toast.loading(`Downloading kubedash ${update.version}…`, { id: TOAST_ID, duration: Infinity });
  try {
    await update.downloadAndInstall();
    toast.loading("Restarting…", { id: TOAST_ID, duration: Infinity });
    await relaunch();
  } catch (err) {
    set({ installing: false });
    toast.error("Update failed", {
      id: TOAST_ID,
      description: errorMessage(err),
      duration: Infinity,
      action: { label: "Retry", onClick: () => installUpdate() },
    });
  }
}

/** The running app's version, e.g. "0.3.0"; null until known or outside the app. */
export function useAppVersion(): string | null {
  const [version, setVersion] = useState<string | null>(null);
  useEffect(() => {
    if (!isTauri()) return;
    getVersion()
      .then(setVersion)
      .catch(() => setVersion(null));
  }, []);
  return version;
}

/**
 * Looks for a newer release (GitHub Releases, see `plugins.updater` in
 * tauri.conf.json) at startup and every few hours, and offers to install it.
 * The download is verified against the app's built-in public key. Failed
 * checks (offline, GitHub down) are silent here; Settings shows them.
 */
export function useUpdateCheck() {
  useEffect(() => {
    if (!canUpdate) return;
    let offered: string | null = null;
    async function look() {
      const update = await checkForUpdate();
      if (!update || update.version === offered) return;
      offered = update.version;
      toast.info(`kubedash ${update.version} is available`, {
        id: TOAST_ID,
        description: `You have ${update.currentVersion}. Installing restarts the app.`,
        duration: Infinity,
        closeButton: true,
        action: { label: "Install and restart", onClick: () => installUpdate() },
      });
    }
    look();
    const timer = window.setInterval(look, CHECK_EVERY_MS);
    return () => window.clearInterval(timer);
  }, []);
}
