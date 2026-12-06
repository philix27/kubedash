import { useMemo, useState, type ReactNode } from "react";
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

export function ResourceView({
  kind,
  namespace,
  onSelect,
  rowActions,
}: {
  kind: ResourceKind;
  namespace?: string;
  /** When set, rows are clickable and open the item. */
  onSelect?: (item: Obj) => void;
  /** Per-row actions (e.g. a ⋯ menu), shown in a last column. */
  rowActions?: (item: Obj) => ReactNode;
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
  const [query, setQuery] = useState("");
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
            <TableBody>
              {rows.map((item) => (
                <TableRow
                  key={item.metadata?.uid ?? `${item.metadata?.namespace}/${item.metadata?.name}`}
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
              ))}
            </TableBody>
          </Table>
        ) : null}
      </CardContent>
    </Card>
  );
}
