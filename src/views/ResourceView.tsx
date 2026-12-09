import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { ObjectMeta } from "kubernetes-types/meta/v1";
import { ArrowDown, ArrowUp, Search } from "lucide-react";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { RESOURCE_DEFS, type Column } from "@/features/resource-defs";
import { usePolling } from "@/hooks/use-polling";
import { listResources, refreshInterval, resourcesKey, type ResourceKind } from "@/lib/cluster";
import { ErrorCard } from "@/views/OverviewView";

type Obj = { metadata?: ObjectMeta };

/** Longer lists draw only the rows on screen. */
const VIRTUALIZE_FROM = 100;
const ROW_HEIGHT = 41;
/** Ages ("40s", "5m") move on even when the list itself did not change. */
const AGE_TICK_MS = 15_000;

/** The element whose scrolling moves `el` up and down. */
function scrollParent(el: HTMLElement | null): HTMLElement | null {
  for (let p = el?.parentElement ?? null; p; p = p.parentElement) {
    // The table's own wrapper scrolls sideways only.
    if (p.dataset.slot === "table-container") continue;
    const overflow = getComputedStyle(p).overflowY;
    if (overflow === "auto" || overflow === "scroll") return p;
  }
  return null;
}

const nameColumn: Column<Obj> = {
  header: "Name",
  cell: (i) => <span className="font-medium">{i.metadata?.name}</span>,
  sortValue: (i) => i.metadata?.name ?? "",
};

const namespaceColumn: Column<Obj> = {
  header: "Namespace",
  cell: (i) => <span className="text-muted-foreground">{i.metadata?.namespace}</span>,
  sortValue: (i) => i.metadata?.namespace ?? "",
};

/** A filter to start with (as the app-wide search sets). A new `n` applies it again. */
export interface Find {
  query: string;
  n: number;
}

export function ResourceView({
  kind,
  namespace,
  onSelect,
  rowActions,
  find,
}: {
  kind: ResourceKind;
  namespace?: string;
  /** When set, rows are clickable and open the item. */
  onSelect?: (item: Obj) => void;
  /** Per-row actions (e.g. a ⋯ menu), shown in a last column. */
  rowActions?: (item: Obj) => ReactNode;
  find?: Find;
}) {
  const def = RESOURCE_DEFS[kind];
  // Cluster-wide kinds ignore the selected namespace.
  if (def.clusterScoped) namespace = undefined;
  const { data, error } = usePolling(
    () => listResources<Obj>(kind, namespace),
    [kind, namespace],
    refreshInterval(kind),
    resourcesKey(kind, namespace),
  );
  const [query, setQuery] = useState(find?.query ?? "");
  const [applied, setApplied] = useState(find?.n);
  if (find && find.n !== applied) {
    setApplied(find.n);
    setQuery(find.query);
  }
  const [sort, setSort] = useState<{ col: number; desc: boolean }>({ col: 0, desc: false });

  const columns: Column<Obj>[] = useMemo(
    () => [nameColumn, ...(namespace || def.clusterScoped ? [] : [namespaceColumn]), ...def.columns],
    [def, namespace],
  );

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = (data ?? []).filter((i) => {
      if (!q) return true;
      const m = i.metadata;
      return (
        m?.name?.toLowerCase().includes(q) ||
        m?.namespace?.toLowerCase().includes(q) ||
        Object.entries(m?.labels ?? {}).some(([k, v]) => `${k}=${v}`.toLowerCase().includes(q))
      );
    });
    const key = columns[sort.col]?.sortValue ?? nameColumn.sortValue!;
    return [...filtered].sort((a, b) => {
      const av = key(a);
      const bv = key(b);
      const c = typeof av === "number" && typeof bv === "number" ? av - bv : String(av).localeCompare(String(bv));
      return sort.desc ? -c : c;
    });
  }, [data, query, sort, columns]);

  // An unchanged list is not re-rendered by the poll, so tick for the ages.
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => !document.hidden && setTick((t) => t + 1), AGE_TICK_MS);
    return () => window.clearInterval(timer);
  }, []);

  // Long lists: only the rows in view (and a few around them) are in the page.
  const virtual = rows.length >= VIRTUALIZE_FROM;
  const body = useRef<HTMLTableSectionElement>(null);
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  // How far down the scrolling area the first row starts.
  const [offset, setOffset] = useState(0);
  useEffect(() => {
    const el = body.current;
    const parent = scrollParent(el);
    if (parent !== scroller) setScroller(parent);
    if (!el || !parent) return;
    const top = Math.round(el.getBoundingClientRect().top - parent.getBoundingClientRect().top + parent.scrollTop);
    if (Math.abs(top - offset) > 1) setOffset(top);
  });
  const virtualizer = useVirtualizer({
    count: virtual ? rows.length : 0,
    getScrollElement: () => scroller,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
    scrollMargin: offset,
    getItemKey: (i) => rows[i]?.metadata?.uid ?? i,
  });
  const virtualItems = virtual ? virtualizer.getVirtualItems() : null;
  const spaceAbove = virtualItems?.length ? virtualItems[0].start - offset : 0;
  const spaceBelow = virtualItems?.length
    ? virtualizer.getTotalSize() - (virtualItems[virtualItems.length - 1].end - offset)
    : 0;
  const spacer = (height: number) =>
    height > 0 && (
      <tr aria-hidden className="border-0">
        <td colSpan={columns.length + (rowActions ? 1 : 0)} className="p-0" style={{ height }} />
      </tr>
    );

  const renderRow = (item: Obj, index?: number) => (
    <TableRow
      key={item.metadata?.uid ?? `${item.metadata?.namespace}/${item.metadata?.name}`}
      ref={index === undefined ? undefined : virtualizer.measureElement}
      data-index={index}
      className={onSelect ? "cursor-pointer" : undefined}
      onClick={onSelect ? () => onSelect(item) : undefined}
      tabIndex={onSelect ? 0 : undefined}
      onKeyDown={
        onSelect
          ? (e) => {
              if (e.key === "Enter") onSelect(item);
            }
          : undefined
      }
    >
      {columns.map((c) => (
        <TableCell key={c.header} className="align-top whitespace-normal">
          {c.cell(item)}
        </TableCell>
      ))}
      {rowActions && <TableCell className="py-1 text-right align-top">{rowActions(item)}</TableCell>}
    </TableRow>
  );

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-4">
        <div className="space-y-1">
          <CardTitle>{def.title}</CardTitle>
          <CardDescription>
            {def.description}
            {data && ` · ${rows.length}${rows.length !== data.length ? ` of ${data.length}` : ""}`}
          </CardDescription>
        </div>
        <div className="relative w-64">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter by name or label…"
            className="pl-8"
          />
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        {error && <ErrorCard message={data ? `Showing last data. Refresh failed: ${error}` : error} />}
        {!data && !error ? (
          <div className="space-y-2">
            {Array.from({ length: 6 }).map((_, i) => (
              <Skeleton key={i} className="h-9" />
            ))}
          </div>
        ) : data && rows.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted-foreground">
            {data.length === 0 ? `No ${def.title.toLowerCase()} ${namespace ? `in ${namespace}` : "in the cluster"}.` : "No matches."}
          </p>
        ) : data ? (
          <Table>
            <TableHeader>
              <TableRow>
                {columns.map((c, i) => (
                  <TableHead key={c.header} className={c.className}>
                    {c.sortValue ? (
                      <button
                        type="button"
                        className="inline-flex items-center gap-1 hover:text-foreground"
                        onClick={() => setSort((s) => ({ col: i, desc: s.col === i ? !s.desc : false }))}
                      >
                        {c.header}
                        {sort.col === i &&
                          (sort.desc ? <ArrowDown className="size-3" /> : <ArrowUp className="size-3" />)}
                      </button>
                    ) : (
                      c.header
                    )}
                  </TableHead>
                ))}
                {rowActions && <TableHead className="w-12" aria-label="Actions" />}
              </TableRow>
            </TableHeader>
            <TableBody ref={body}>
              {virtualItems ? (
                <>
                  {spacer(spaceAbove)}
                  {virtualItems.map((v) => rows[v.index] && renderRow(rows[v.index], v.index))}
                  {spacer(spaceBelow)}
                </>
              ) : (
                rows.map((item) => renderRow(item))
              )}
            </TableBody>
          </Table>
        ) : null}
      </CardContent>
    </Card>
  );
}
