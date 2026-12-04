import { useEffect } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { toast } from "sonner";

import { errorMessage } from "@/lib/credentials";

/** How often a running app looks for a newer release. */
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
const TOAST_ID = "app-update";

/** Downloads the update, installs it over the running app and restarts. */
async function install(update: Update) {
  toast.loading(`Downloading kubedash ${update.version}…`, { id: TOAST_ID, duration: Infinity });
  try {
    await update.downloadAndInstall();
    toast.loading("Restarting…", { id: TOAST_ID, duration: Infinity });
    await relaunch();
  } catch (err) {
    toast.error("Update failed", {
      id: TOAST_ID,
      description: errorMessage(err),
      duration: Infinity,
      action: { label: "Retry", onClick: () => install(update) },
    });
  }
}

/**
 * Looks for a newer release (GitHub Releases, see `plugins.updater` in
 * tauri.conf.json) at startup and every few hours, and offers to install it.
 * The download is verified against the app's built-in public key. Failed
 * checks (offline, GitHub down) are silent.
 */
export function useUpdateCheck() {
  useEffect(() => {
    // Nothing to update in `npm run dev` or a plain browser.
    if (!isTauri() || import.meta.env.DEV) return;
    let offered: string | null = null;
    async function look() {
      try {
        const update = await check();
        if (!update || update.version === offered) return;
        offered = update.version;
        toast.info(`kubedash ${update.version} is available`, {
          id: TOAST_ID,
          description: `You have ${update.currentVersion}. Installing restarts the app.`,
          duration: Infinity,
          closeButton: true,
          action: { label: "Install and restart", onClick: () => install(update) },
        });
      } catch (err) {
        console.warn("update check failed", err);
      }
    }
    look();
    const timer = window.setInterval(look, CHECK_EVERY_MS);
    return () => window.clearInterval(timer);
  }, []);
}
