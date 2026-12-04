import React from "react";
import ReactDOM from "react-dom/client";
import { ThemeProvider } from "next-themes";
import App from "./App";
import { Toaster } from "@/components/ui/sonner";
import { installReloadShortcut } from "@/hooks/use-reload";
import "./index.css";

installReloadShortcut();

// No browser context menu (Reload, Inspect Element, Back...) on the app's
// surface. Text fields and selected text keep the native menu, so Cut / Copy /
// Paste still work there.
document.addEventListener("contextmenu", (e) => {
  const target = e.target as HTMLElement | null;
  const editable = target?.closest("input, textarea, [contenteditable='true']");
  const selection = window.getSelection();
  const hasSelection = !!selection && !selection.isCollapsed && selection.toString().trim() !== "";
  if (!editable && !hasSelection) e.preventDefault();
});

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <ThemeProvider attribute="class" defaultTheme="dark" enableSystem={false}>
      <App />
      <Toaster position="bottom-right" richColors />
    </ThemeProvider>
  </React.StrictMode>,
);
