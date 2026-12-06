import { useEffect, useRef, type ComponentType, type ReactNode } from "react";
import { AppWindow, Plus, X } from "lucide-react";

import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";

import { cn } from "@/lib/utils";

export interface TabBarItem {
  id: string;
  label: string;
  icon: ComponentType<{ className?: string }>;
  /** Shown as the tooltip (e.g. the full name). */
  title?: string;
}

/**
 * Browser-style tabs. Middle-click or the × closes a tab; the + opens a new
 * one; right-click offers to open the tab in a window of its own.
 */
export function TabBar({
  tabs,
  activeId,
  onSelect,
  onClose,
  onNew,
  onOpenInWindow,
  trailing,
  dimmed = false,
}: {
  tabs: TabBarItem[];
  activeId: string;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onNew: () => void;
  /** Adds "Open in new window" to a tab's right-click menu. */
  onOpenInWindow?: (id: string) => void;
  /** Shown at the far right, after the tabs. */
  trailing?: ReactNode;
  /** This bar's pane is not the focused one: the active tab's line is grey. */
  dimmed?: boolean;
}) {
  const strip = useRef<HTMLDivElement>(null);

  // Keep the active tab visible when there are more tabs than fit.
  useEffect(() => {
    strip.current
      ?.querySelector<HTMLElement>(`[data-tab-id="${CSS.escape(activeId)}"]`)
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeId, tabs.length]);

  return (
    <div className="flex h-10 shrink-0 items-end bg-muted/30 pl-2">
      <div
        ref={strip}
        role="tablist"
        aria-label="Open tabs"
        className="flex min-w-0 items-end gap-0.5 overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        onWheel={(e) => {
          // Vertical wheel scrolls the strip sideways.
          if (e.deltaY && strip.current) strip.current.scrollLeft += e.deltaY;
        }}
      >
        {tabs.map((tab) => {
          const active = tab.id === activeId;
          return (
            <ContextMenu key={tab.id}>
            <ContextMenuTrigger
              render={<div />}
              data-tab-id={tab.id}
              role="tab"
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              title={tab.title ?? tab.label}
              onClick={() => onSelect(tab.id)}
              onMouseDown={(e) => {
                // Middle click: no autoscroll cursor.
                if (e.button === 1) e.preventDefault();
              }}
              onAuxClick={(e) => {
                if (e.button === 1) {
                  e.preventDefault();
                  onClose(tab.id);
                }
              }}
              onKeyDown={(e) => {
                if (e.key === "Delete" || e.key === "Backspace") onClose(tab.id);
              }}
              className={cn(
                "group/tab relative flex h-10 w-44 shrink-0 cursor-default items-center gap-x-2 border-x border-b-0 pr-1 pl-3 text-xs transition-colors select-none",
                active
                  ? "border-border bg-background text-foreground"
                  : "border-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground",
              )}
            >
              {active && (
                <span
                  className={cn("absolute inset-x-2 bottom-0 z-10 h-0.5 rounded-t", dimmed ? "bg-muted-foreground/40" : "bg-[#338ced]")}
                  aria-hidden
                />
              )}
              <tab.icon className="size-3.5 shrink-0" />
              <span className="min-w-0 flex-1 truncate">{tab.label}</span>
              <button
                type="button"
                aria-label={`Close ${tab.label}`}
                title="Close tab (middle-click)"
                onClick={(e) => {
                  e.stopPropagation();
                  onClose(tab.id);
                }}
                className={cn(
                  "flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground",
                  active ? "opacity-100" : "opacity-0 group-hover/tab:opacity-100 focus-visible:opacity-100",
                )}
              >
                <X className="size-3" />
              </button>
            </ContextMenuTrigger>
            <ContextMenuContent>
              {onOpenInWindow && (
                <>
                  <ContextMenuItem onClick={() => onOpenInWindow(tab.id)}>
                    <AppWindow /> Open in new window
                  </ContextMenuItem>
                  <ContextMenuSeparator />
                </>
              )}
              <ContextMenuItem onClick={() => onClose(tab.id)}>
                <X /> Close tab
              </ContextMenuItem>
            </ContextMenuContent>
            </ContextMenu>
          );
        })}
      </div>
      <button
        type="button"
        onClick={onNew}
        aria-label="New tab"
        title="New tab"
        className="mb-1 ml-1 flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
      >
        <Plus className="size-4" />
      </button>
      {trailing && <div className="ml-auto flex shrink-0 items-end gap-1.5 pr-2 pl-3">{trailing}</div>}
    </div>
  );
}
