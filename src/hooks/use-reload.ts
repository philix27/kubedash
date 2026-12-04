import { useEffect, useRef } from "react";

import { useTabActive } from "@/hooks/use-tab-active";

const RELOAD_EVENT = "kubedash:reload";

/** Refetches what is on screen, as ⌘R / Ctrl+R does. */
export const triggerReload = () => window.dispatchEvent(new Event(RELOAD_EVENT));

/**
 * Makes ⌘R / Ctrl+R refetch what is on screen instead of reloading the
 * webview (which would drop the session and go back to the login page).
 * Call once at startup.
 */
export function installReloadShortcut() {
  window.addEventListener("keydown", (e) => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey || e.key.toLowerCase() !== "r") return;
    // Never let the webview reload itself, with or without Shift.
    e.preventDefault();
    if (!e.repeat) triggerReload();
  });
}

/**
 * Runs `reload` when the user presses ⌘R / Ctrl+R, unless the component is
 * in a background tab.
 */
export function useReload(reload: () => void) {
  const active = useTabActive();
  const ref = useRef(reload);
  ref.current = reload;
  useEffect(() => {
    if (!active) return;
    const onReload = () => ref.current();
    window.addEventListener(RELOAD_EVENT, onReload);
    return () => window.removeEventListener(RELOAD_EVENT, onReload);
  }, [active]);
}
