import { Popover } from "@base-ui/react/popover";
import { ArrowUpCircle, Check, Loader2, Minus, Plus, RotateCcw, Settings as SettingsIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { DEFAULT_SETTINGS, FONT_SIZE, FONTS, THEMES, updateSettings, useSettings } from "@/lib/settings";
import { canUpdate, checkForUpdate, installUpdate, useAppVersion, useUpdateState } from "@/lib/updater";
import { cn } from "@/lib/utils";

function Group({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <div className="text-xs font-medium text-muted-foreground">{label}</div>
      {children}
    </div>
  );
}

/** The running version, and the way to a newer one when there is one. */
function VersionRow() {
  const version = useAppVersion();
  const { update, checking, installing, upToDate, error } = useUpdateState();
  return (
    <div className="space-y-2 border-t pt-3 text-xs">
      <div className="flex items-center justify-between gap-3">
        <span>
          <span className="block font-medium">kubedash {version ?? "(development)"}</span>
          <span className="block text-muted-foreground">
            {update
              ? `Version ${update.version} is available`
              : checking
                ? "Checking for updates…"
                : error
                  ? "Could not check for updates"
                  : upToDate
                    ? "You have the latest version"
                    : canUpdate
                      ? "Updates are checked automatically"
                      : "Updates are off in development builds"}
          </span>
        </span>
        {!update && canUpdate && (
          <Button variant="ghost" size="sm" className="shrink-0" disabled={checking} onClick={() => checkForUpdate()}>
            {checking && <Loader2 className="animate-spin" />}
            Check
          </Button>
        )}
      </div>
      {error && !update && <p className="break-words text-muted-foreground">{error}</p>}
      {update && (
        <Button size="sm" className="w-full" disabled={installing} onClick={() => installUpdate()}>
          {installing ? <Loader2 className="animate-spin" /> : <ArrowUpCircle />}
          {installing ? "Installing…" : `Upgrade to ${update.version} and restart`}
        </Button>
      )}
    </div>
  );
}

/** The sidebar's settings button and the popup it opens. Changes apply at once. */
export function SettingsMenu() {
  const settings = useSettings();
  const setSize = (px: number) =>
    updateSettings({ fontSize: Math.min(FONT_SIZE.max, Math.max(FONT_SIZE.min, px)) });

  return (
    <Popover.Root>
      <Tooltip>
        <TooltipTrigger
          render={<Popover.Trigger render={<Button variant="ghost" size="icon" aria-label="Settings" />} />}
        >
          <SettingsIcon />
        </TooltipTrigger>
        <TooltipContent side="top">Settings</TooltipContent>
      </Tooltip>
      <Popover.Portal>
        <Popover.Positioner side="top" align="start" sideOffset={8} className="isolate z-50">
          <Popover.Popup
            aria-label="Settings"
            className="w-72 origin-(--transform-origin) space-y-4 rounded-lg border bg-popover p-3 text-sm text-popover-foreground shadow-lg outline-none transition-[opacity,scale] duration-150 data-ending-style:scale-95 data-ending-style:opacity-0 data-starting-style:scale-95 data-starting-style:opacity-0"
          >
            <Group label="Theme">
              <div className="grid grid-cols-2 gap-1.5" role="radiogroup" aria-label="Theme">
                {THEMES.map((t) => {
                  const selected = settings.theme === t.id;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      title={t.hint}
                      onClick={() => updateSettings({ theme: t.id })}
                      className={cn(
                        "flex items-center gap-2 rounded-md border p-1.5 text-left text-xs hover:bg-muted",
                        selected && "border-[#338ced] ring-1 ring-[#338ced]",
                      )}
                    >
                      {/* A miniature of the theme: page, panel and text colours. */}
                      <span
                        className="flex size-7 shrink-0 items-center justify-center rounded border border-black/15"
                        style={{ backgroundColor: t.swatch[0] }}
                        aria-hidden
                      >
                        <span
                          className="flex size-4 items-center justify-center rounded-sm text-[9px] leading-none font-semibold"
                          style={{ backgroundColor: t.swatch[1], color: t.swatch[2] }}
                        >
                          A
                        </span>
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium">{t.label}</span>
                        <span className="block truncate text-[10px] text-muted-foreground">{t.hint}</span>
                      </span>
                      {selected && <Check className="size-3.5 shrink-0 text-[#338ced]" />}
                    </button>
                  );
                })}
              </div>
            </Group>

            <Group label="Font">
              <div className="grid grid-cols-2 gap-1.5" role="radiogroup" aria-label="Font">
                {FONTS.map((f) => {
                  const selected = settings.font === f.id;
                  return (
                    <button
                      key={f.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      onClick={() => updateSettings({ font: f.id })}
                      style={{ fontFamily: f.family }}
                      className={cn(
                        "truncate rounded-md border px-2 py-1.5 text-left text-xs hover:bg-muted",
                        selected && "border-[#338ced] ring-1 ring-[#338ced]",
                      )}
                    >
                      {f.label}
                    </button>
                  );
                })}
              </div>
            </Group>

            <Group label="Font size">
              <div className="flex items-center gap-1.5">
                <Button
                  variant="outline"
                  size="icon-sm"
                  aria-label="Smaller text"
                  title="Smaller text"
                  disabled={settings.fontSize <= FONT_SIZE.min}
                  onClick={() => setSize(settings.fontSize - 1)}
                >
                  <Minus />
                </Button>
                <span className="w-12 text-center text-xs tabular-nums" aria-live="polite">
                  {settings.fontSize}px
                </span>
                <Button
                  variant="outline"
                  size="icon-sm"
                  aria-label="Larger text"
                  title="Larger text"
                  disabled={settings.fontSize >= FONT_SIZE.max}
                  onClick={() => setSize(settings.fontSize + 1)}
                >
                  <Plus />
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="ml-auto"
                  disabled={settings.fontSize === DEFAULT_SETTINGS.fontSize}
                  onClick={() => setSize(DEFAULT_SETTINGS.fontSize)}
                >
                  <RotateCcw /> Reset
                </Button>
              </div>
            </Group>

            <label className="flex items-center justify-between gap-3 border-t pt-3 text-xs">
              <span>
                <span className="block font-medium">Databases in sidebar</span>
                <span className="block text-muted-foreground">Show the Databases section</span>
              </span>
              <Switch
                checked={settings.showDatabases}
                onCheckedChange={(on) => updateSettings({ showDatabases: on })}
              />
            </label>

            <VersionRow />
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
