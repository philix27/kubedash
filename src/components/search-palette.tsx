import { useEffect, useMemo, useRef, useState, type ComponentType, type KeyboardEvent } from "react";
import type { ObjectMeta } from "kubernetes-types/meta/v1";
import { CornerDownLeft, Loader2, Search } from "lucide-react";

import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { RESOURCE_DEFS } from "@/features/resource-defs";
import { listResourcesCached, type ResourceKind } from "@/lib/cluster";
import { cn } from "@/lib/utils";

/** One thing the search can open. */
export interface SearchItem {
  id: string;
  /** Heading the item is listed under. */
  group: string;
  label: string;
  /** Shown after the label, and searched too. */
  detail?: string;
  icon: ComponentType<{ className?: string }>;
  /** `newTab`: ⌘/Ctrl was held. */
  onSelect: (newTab: boolean) => void;
}

/** A resource in the cluster, by name. */
export interface ResourceHit {
  kind: ResourceKind;
  name: string;
  namespace?: string;
}

const KINDS = Object.keys(RESOURCE_DEFS) as ResourceKind[];
/** A list fetched this recently is searched as it is. */
const MAX_AGE_MS = 30_000;
/** Most results listed under one heading. */
const PER_GROUP = 50;

/**
 * The names of everything in the cluster's resource lists, loaded while the
 * search is open. `namespace` undefined: all namespaces.
 */
function useClusterResources(open: boolean, namespace?: string) {
  const [hits, setHits] = useState<ResourceHit[]>([]);
  const [loading, setLoading] = useState(false);
  /** Kinds whose list could not be read. */
  const [failed, setFailed] = useState(0);

  useEffect(() => {
    if (!open) return;
    let stale = false;
    setLoading(true);
    Promise.allSettled(
      KINDS.map(async (kind) => {
        const scope = RESOURCE_DEFS[kind].clusterScoped ? undefined : namespace;
        const items = await listResourcesCached<{ metadata?: ObjectMeta }>(kind, scope, MAX_AGE_MS);
        return items.flatMap((i): ResourceHit[] =>
          i.metadata?.name ? [{ kind, name: i.metadata.name, namespace: i.metadata.namespace }] : [],
        );
      }),
    ).then((results) => {
      if (stale) return;
      setHits(results.flatMap((r) => (r.status === "fulfilled" ? r.value : [])));
      setFailed(results.filter((r) => r.status === "rejected").length);
      setLoading(false);
    });
    return () => {
      stale = true;
    };
  }, [open, namespace]);

  return { hits, loading, failed };
}

/** Lower is better; null when `item` does not match every word. */
function score(item: SearchItem, words: string[]): number | null {
  const label = item.label.toLowerCase();
  const rest = `${item.detail ?? ""} ${item.group}`.toLowerCase();
  let total = 0;
  for (const w of words) {
    if (label.startsWith(w)) total += 0;
    else if (label.includes(w)) total += 1;
    else if (rest.includes(w)) total += 2;
    else return null;
  }
  return total;
}

/**
 * The app-wide search: open tabs, pages, saved databases and API docs (given
 * as `items`), plus every resource in the cluster by name. Arrow keys move,
 * Enter opens, ⌘/Ctrl+Enter opens in a new tab.
 */
export function SearchPalette({
  open,
  onOpenChange,
  items,
  namespace,
  resourceIcon,
  onOpenResource,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Everything but cluster resources. Listed in this order when nothing is typed. */
  items: SearchItem[];
  /** The namespace resources are searched in; undefined: all of them. */
  namespace?: string;
  resourceIcon: ComponentType<{ className?: string }>;
  onOpenResource: (hit: ResourceHit, newTab: boolean) => void;
}) {
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const { hits, loading, failed } = useClusterResources(open, namespace);

  // Start empty each time it opens.
  useEffect(() => {
    if (open) {
      setQuery("");
      setCursor(0);
    }
  }, [open]);

  const resources = useMemo(
    () =>
      hits.map((h): SearchItem => ({
        id: `resource:${h.kind}:${h.namespace ?? ""}:${h.name}`,
        group: RESOURCE_DEFS[h.kind].title,
        label: h.name,
        detail: h.namespace,
        icon: resourceIcon,
        onSelect: (newTab) => onOpenResource(h, newTab),
      })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [hits],
  );

  /** Results in the order shown, grouped under their headings. */
  const groups = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    // Nothing typed: what is at hand, not the whole cluster.
    const pool = words.length ? [...items, ...resources] : items;
    const byGroup = new Map<string, { item: SearchItem; score: number }[]>();
    for (const item of pool) {
      const s = words.length ? score(item, words) : 0;
      if (s === null) continue;
      const g = byGroup.get(item.group);
      if (g) g.push({ item, score: s });
      else byGroup.set(item.group, [{ item, score: s }]);
    }
    return [...byGroup].map(([name, found]) => ({
      name,
      total: found.length,
      // A stable sort: equal scores keep the order they came in.
      items: found
        .sort((a, b) => a.score - b.score)
        .slice(0, PER_GROUP)
        .map((f) => f.item),
    }));
  }, [query, items, resources]);

  const flat = useMemo(() => groups.flatMap((g) => g.items), [groups]);
  const at = Math.min(cursor, Math.max(0, flat.length - 1));

  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [at, groups]);

  function choose(item: SearchItem | undefined, newTab: boolean) {
    if (!item) return;
    onOpenChange(false);
    item.onSelect(newTab);
  }

  function onKeyDown(e: KeyboardEvent) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setCursor(flat.length ? (at + 1) % flat.length : 0);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setCursor(flat.length ? (at - 1 + flat.length) % flat.length : 0);
    } else if (e.key === "Enter") {
      e.preventDefault();
      choose(flat[at], e.metaKey || e.ctrlKey);
    }
  }

  const typed = query.trim().length > 0;
  let index = -1;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        className="top-[12vh] flex max-h-[70vh] translate-y-0 flex-col gap-0 overflow-hidden p-0 sm:max-w-xl"
        onKeyDown={onKeyDown}
      >
        <DialogTitle className="sr-only">Search</DialogTitle>
        <DialogDescription className="sr-only">
          Search open tabs, pages, databases, API docs and cluster resources.
        </DialogDescription>
        <div className="flex shrink-0 items-center gap-2 border-b px-3">
          <Search className="size-4 shrink-0 text-muted-foreground" />
          <input
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setCursor(0);
            }}
            placeholder="Search tabs, pages and resources…"
            aria-label="Search"
            role="combobox"
            aria-expanded
            aria-controls="search-results"
            autoComplete="off"
            spellCheck={false}
            className="h-11 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          />
          {loading && <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" aria-label="Loading resources" />}
        </div>

        <div ref={list} id="search-results" role="listbox" aria-label="Results" className="min-h-0 flex-1 overflow-y-auto p-1">
          {flat.length === 0 && (
            <p className="px-3 py-8 text-center text-sm text-muted-foreground">
              {loading ? "Loading resources…" : "No matches."}
            </p>
          )}
          {groups.map((g) => (
            <div key={g.name} role="group" aria-label={g.name}>
              <div className="px-2 pt-2 pb-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
                {g.name}
                {g.total > g.items.length && (
                  <span className="ml-1 tracking-normal normal-case">
                    · first {g.items.length} of {g.total}
                  </span>
                )}
              </div>
              {g.items.map((item) => {
                const i = ++index;
                const selected = i === at;
                return (
                  <div
                    key={item.id}
                    role="option"
                    aria-selected={selected}
                    onPointerMove={() => i !== at && setCursor(i)}
                    onClick={(e) => choose(item, e.metaKey || e.ctrlKey)}
                    className={cn(
                      "flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-sm",
                      selected && "bg-muted",
                    )}
                  >
                    <item.icon className="size-4 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 truncate">{item.label}</span>
                    {item.detail && <span className="min-w-0 shrink truncate text-xs text-muted-foreground">{item.detail}</span>}
                    {selected && <CornerDownLeft className="ml-auto size-3.5 shrink-0 text-muted-foreground" aria-hidden />}
                  </div>
                );
              })}
            </div>
          ))}
        </div>

        <div className="flex shrink-0 items-center justify-between gap-3 border-t px-3 py-1.5 text-[11px] text-muted-foreground">
          <span className="truncate">
            {typed
              ? `Resources in ${namespace ? `namespace ${namespace}` : "all namespaces"}`
              : "Type to search resources by name"}
            {failed > 0 && ` · ${failed} ${failed === 1 ? "list" : "lists"} could not be read`}
          </span>
          <span className="shrink-0">↑↓ move · ↵ open · ⌘↵ new tab</span>
        </div>
      </DialogContent>
    </Dialog>
  );
}
