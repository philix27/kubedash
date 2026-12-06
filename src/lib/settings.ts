import { useSyncExternalStore } from "react";

/** Appearance and layout preferences, kept in localStorage on this Mac. */
export interface Settings {
  theme: ThemeId;
  /** Root font size in px; everything sized in rem scales with it. */
  fontSize: number;
  font: FontId;
  /** Show the Databases section in the sidebar. */
  showDatabases: boolean;
}

export type ThemeId = "light" | "paper" | "dark" | "dim" | "midnight" | "forest" | "plum" | "mocha";
export type FontId = "geist" | "inter" | "system" | "jetbrains";

export const THEMES: { id: ThemeId; label: string; hint: string; dark: boolean; swatch: [string, string, string] }[] = [
  { id: "light", label: "Light", hint: "Bright white", dark: false, swatch: ["#ffffff", "#f5f5f5", "#171717"] },
  { id: "paper", label: "Paper", hint: "Warm, easy on the eyes", dark: false, swatch: ["#f4efe6", "#e9e2d5", "#4a4034"] },
  { id: "dark", label: "Dark", hint: "Neutral black", dark: true, swatch: ["#0a0a0a", "#262626", "#fafafa"] },
  { id: "dim", label: "Dim", hint: "Charcoal, low contrast", dark: true, swatch: ["#202124", "#3a3b3f", "#e2e3e6"] },
  { id: "midnight", label: "Midnight", hint: "Soft blue-grey", dark: true, swatch: ["#151b28", "#283044", "#dfe4ee"] },
  { id: "forest", label: "Forest", hint: "Deep green", dark: true, swatch: ["#111c16", "#22382c", "#dde8e1"] },
  { id: "plum", label: "Plum", hint: "Muted purple", dark: true, swatch: ["#1c1420", "#38283f", "#e8dfec"] },
  { id: "mocha", label: "Mocha", hint: "Warm coffee brown", dark: true, swatch: ["#1e1813", "#3a2f25", "#ebe3d8"] },
];

export const FONTS: { id: FontId; label: string; family: string }[] = [
  { id: "geist", label: "Geist", family: "'Geist Variable', sans-serif" },
  { id: "inter", label: "Inter", family: "'Inter Variable', sans-serif" },
  { id: "system", label: "System", family: "-apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif" },
  { id: "jetbrains", label: "JetBrains Mono", family: "'JetBrains Mono Variable', ui-monospace, monospace" },
];

export const FONT_SIZE = { min: 12, max: 20, default: 16 };

export const DEFAULT_SETTINGS: Settings = {
  theme: "dark",
  fontSize: FONT_SIZE.default,
  font: "geist",
  showDatabases: true,
};

const KEY = "kubedash.settings";

/** Stored settings, with anything missing or no longer valid replaced by its default. */
function load(): Settings {
  let saved: Partial<Settings> = {};
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    if (parsed && typeof parsed === "object") saved = parsed as Partial<Settings>;
  } catch {
    // Unreadable: start from the defaults.
  }
  const d = DEFAULT_SETTINGS;
  const size = Number(saved.fontSize);
  return {
    theme: THEMES.some((t) => t.id === saved.theme) ? saved.theme! : d.theme,
    fontSize: Number.isFinite(size) ? Math.min(FONT_SIZE.max, Math.max(FONT_SIZE.min, Math.round(size))) : d.fontSize,
    font: FONTS.some((f) => f.id === saved.font) ? saved.font! : d.font,
    showDatabases: typeof saved.showDatabases === "boolean" ? saved.showDatabases : d.showDatabases,
  };
}

/** Puts theme, font and font size on the document. */
function apply(s: Settings) {
  const root = document.documentElement;
  const theme = THEMES.find((t) => t.id === s.theme)!;
  root.classList.toggle("dark", theme.dark);
  for (const t of THEMES) root.classList.toggle(`theme-${t.id}`, t.id === s.theme);
  root.style.colorScheme = theme.dark ? "dark" : "light";
  root.style.fontSize = `${s.fontSize}px`;
  root.style.setProperty("--app-font", FONTS.find((f) => f.id === s.font)!.family);
}

let current = load();
const listeners = new Set<() => void>();

/** Call once before the first render so the app doesn't flash the defaults. */
export function initSettings() {
  apply(current);
  // Settings changed in another window of the app apply here too.
  window.addEventListener("storage", (e) => {
    if (e.key !== KEY) return;
    current = load();
    apply(current);
    listeners.forEach((l) => l());
  });
}

export function updateSettings(patch: Partial<Settings>) {
  current = { ...current, ...patch };
  try {
    localStorage.setItem(KEY, JSON.stringify(current));
  } catch {
    // Still applies for this session.
  }
  apply(current);
  listeners.forEach((l) => l());
}

export function useSettings(): Settings {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
  );
}

export const isDarkTheme = (id: ThemeId) => THEMES.find((t) => t.id === id)!.dark;
