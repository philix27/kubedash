import { useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  Columns3,
  Database,
  Eye,
  KeyRound,
  Loader2,
  RefreshCw,
  Rows3,
  Search,
  Table2,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { formatBytes } from "@/lib/cluster";
import { useReload } from "@/hooks/use-reload";
import { errorMessage } from "@/lib/credentials";
import {
  dbLocation,
  dbTablePreview,
  ENGINE_LABEL,
  listDbTables,
  openDatabase,
  type DbConnection,
  type DbSessionInfo,
  type TableInfo,
  type TablePreview,
} from "@/lib/databases";
import { cn } from "@/lib/utils";
import { ErrorCard } from "@/views/OverviewView";

const tableKey = (t: Pick<TableInfo, "schema" | "name">) => `${t.schema}.${t.name}`;

function formatCount(n: number | null): string {
  if (n === null) return "—";
  return n >= 10_000 ? `~${Intl.NumberFormat("en", { notation: "compact" }).format(n)}` : `~${n.toLocaleString()}`;
}

function TableIcon({ kind, className }: { kind: string; className?: string }) {
  const Icon = kind.includes("view") ? Eye : Table2;
  return <Icon className={cn("size-3.5 shrink-0 text-muted-foreground", className)} />;
}

/** A database tab: connects on mount (reusing an open session) and lists tables. */
export function DatabaseView({ connection }: { connection: DbConnection }) {
  const [session, setSession] = useState<DbSessionInfo | null>(null);
  const [tables, setTables] = useState<TableInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<string | null>(null);

  async function load() {
    setLoading(true);
    setError(null);
    try {
      const info = await openDatabase(connection.id);
      setSession(info);
      setTables(await listDbTables(connection.id));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    setSelected(null);
    setTables(null);
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connection.id]);
  useReload(load);

  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return (tables ?? []).filter((t) => !q || tableKey(t).toLowerCase().includes(q));
  }, [tables, filter]);
  const schemas = useMemo(() => [...new Set(visible.map((t) => t.schema))], [visible]);
  const multiSchema = new Set((tables ?? []).map((t) => t.schema)).size > 1;
  const current = tables?.find((t) => tableKey(t) === selected) ?? null;

  if (error && !tables) {
    return (
      <div className="mx-auto max-w-xl space-y-4 py-10">
        <ConnectionHeader connection={connection} session={session} />
        <ErrorCard message={error} />
        <Button variant="outline" onClick={load} disabled={loading}>
          {loading ? <Loader2 className="animate-spin" /> : <RefreshCw />} Retry
        </Button>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center justify-between gap-4 border-b px-6 py-3">
        <ConnectionHeader connection={connection} session={session} />
        <Button variant="ghost" size="sm" onClick={load} disabled={loading} title="Reload tables">
          <RefreshCw className={cn(loading && "animate-spin")} /> Refresh
        </Button>
      </div>

      <div className="flex min-h-0 flex-1">
        {/* Table list */}
        <div className="flex w-64 shrink-0 flex-col border-r">
          <div className="p-2">
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder="Filter tables…"
                className="h-8 pl-8 text-sm"
                aria-label="Filter tables"
              />
            </div>
          </div>
          <div className="flex-1 overflow-y-auto px-2 pb-2">
            {!tables ? (
              <div className="space-y-1.5 p-1">
                {Array.from({ length: 8 }, (_, i) => (
                  <Skeleton key={i} className="h-6" />
                ))}
              </div>
            ) : visible.length === 0 ? (
              <p className="p-3 text-xs text-muted-foreground">{tables.length ? "No match." : "No tables."}</p>
            ) : (
              schemas.map((schema) => (
                <div key={schema} className="mb-2">
                  {multiSchema && (
                    <div className="px-2 pt-1 pb-0.5 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
                      {schema}
                    </div>
                  )}
                  {visible
                    .filter((t) => t.schema === schema)
                    .map((t) => (
                      <button
                        key={tableKey(t)}
                        type="button"
                        onClick={() => setSelected(tableKey(t))}
                        className={cn(
                          "flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-sm text-muted-foreground hover:bg-muted hover:text-foreground",
                          selected === tableKey(t) && "bg-muted text-foreground",
                        )}
                        title={tableKey(t)}
                      >
                        <TableIcon kind={t.kind} />
                        <span className="min-w-0 flex-1 truncate font-mono text-xs">{t.name}</span>
                      </button>
                    ))}
                </div>
              ))
            )}
          </div>
          {tables && (
            <div className="border-t px-3 py-2 text-xs text-muted-foreground">
              {tables.length} {tables.length === 1 ? "object" : "objects"}
            </div>
          )}
        </div>

        {/* Detail */}
        <div className="min-w-0 flex-1 overflow-y-auto p-6">
          {error && <ErrorCard message={error} />}
          {current ? (
            <TableDetail
              connectionId={connection.id}
              table={current}
              showSchema={multiSchema}
              onBack={() => setSelected(null)}
            />
          ) : (
            <AllTables tables={tables} showSchema={multiSchema} onSelect={(t) => setSelected(tableKey(t))} />
          )}
        </div>
      </div>
    </div>
  );
}

function ConnectionHeader({ connection, session }: { connection: DbConnection; session: DbSessionInfo | null }) {
  return (
    <div className="flex min-w-0 items-center gap-3">
      <span className="flex size-8 shrink-0 items-center justify-center rounded-md border bg-muted/40">
        <Database className="size-4 text-muted-foreground" />
      </span>
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <span className="truncate font-semibold">{session?.database ?? connection.database ?? connection.name}</span>
          <Badge variant="outline" className="font-mono text-[10px]">
            {session?.serverVersion ?? ENGINE_LABEL[connection.engine]}
          </Badge>
          <Badge variant="secondary" className="text-[10px]">
            read-only
          </Badge>
        </div>
        <div className="truncate font-mono text-xs text-muted-foreground">
          {session?.user ?? connection.username} @ {dbLocation(connection)}
        </div>
      </div>
    </div>
  );
}

function AllTables({
  tables,
  showSchema,
  onSelect,
}: {
  tables: TableInfo[] | null;
  showSchema: boolean;
  onSelect: (t: TableInfo) => void;
}) {
  if (!tables) {
    return (
      <div className="space-y-2">
        {Array.from({ length: 6 }, (_, i) => (
          <Skeleton key={i} className="h-9" />
        ))}
      </div>
    );
  }
  return (
    <div className="space-y-3">
      <div>
        <h2 className="text-base font-semibold">Tables</h2>
        <p className="text-xs text-muted-foreground">Row counts and sizes are the server's estimates.</p>
      </div>
      <div className="rounded-lg border">
        <Table>
          <TableHeader>
            <TableRow>
              {showSchema && <TableHead>Schema</TableHead>}
              <TableHead>Name</TableHead>
              <TableHead>Type</TableHead>
              <TableHead className="text-right">Rows</TableHead>
              <TableHead className="text-right">Size</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {tables.length === 0 && (
              <TableRow>
                <TableCell colSpan={5} className="py-8 text-center text-muted-foreground">
                  No tables visible to this user.
                </TableCell>
              </TableRow>
            )}
            {tables.map((t) => (
              <TableRow key={tableKey(t)} className="cursor-pointer" onClick={() => onSelect(t)}>
                {showSchema && <TableCell className="font-mono text-xs text-muted-foreground">{t.schema}</TableCell>}
                <TableCell>
                  <span className="flex items-center gap-2 font-mono text-xs">
                    <TableIcon kind={t.kind} />
                    {t.name}
                  </span>
                </TableCell>
                <TableCell className="text-xs text-muted-foreground">{t.kind}</TableCell>
                <TableCell className="text-right font-mono text-xs tabular-nums">{formatCount(t.rows)}</TableCell>
                <TableCell className="text-right font-mono text-xs tabular-nums">
                  {t.sizeBytes === null ? "—" : formatBytes(t.sizeBytes)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

function cellText(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

function TableDetail({
  connectionId,
  table,
  showSchema,
  onBack,
}: {
  connectionId: number;
  table: TableInfo;
  showSchema: boolean;
  onBack: () => void;
}) {
  const [tab, setTab] = useState<"data" | "columns">("data");
  const [limit, setLimit] = useState(100);
  const [preview, setPreview] = useState<TablePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  async function load() {
    setLoading(true);
    setError(null);
    try {
      setPreview(await dbTablePreview(connectionId, table.schema, table.name, limit));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    setPreview(null);
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectionId, table.schema, table.name, limit]);
  useReload(load);

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 space-y-1">
          <button
            type="button"
            onClick={onBack}
            className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
          >
            <ArrowLeft className="size-3" /> All tables
          </button>
          <h2 className="flex items-center gap-2 truncate font-mono text-base font-semibold">
            <TableIcon kind={table.kind} className="size-4" />
            {showSchema && <span className="text-muted-foreground">{table.schema}.</span>}
            {table.name}
          </h2>
          <div className="flex flex-wrap gap-1.5">
            <Badge variant="outline">{table.kind}</Badge>
            {table.rows !== null && <Badge variant="outline">{formatCount(table.rows)} rows</Badge>}
            {table.sizeBytes !== null && <Badge variant="outline">{formatBytes(table.sizeBytes)}</Badge>}
            {preview && <Badge variant="outline">{preview.columns.length} columns</Badge>}
          </div>
        </div>
        <Button variant="ghost" size="sm" onClick={load} disabled={loading}>
          <RefreshCw className={cn(loading && "animate-spin")} /> Refresh
        </Button>
      </div>

      {error && <ErrorCard message={error} />}

      <Tabs value={tab} onValueChange={(v) => setTab(v as typeof tab)}>
        <div className="flex items-end justify-between gap-4 border-b">
          <TabsList variant="line" className="h-auto justify-start gap-1 rounded-none p-0">
            {(
              [
                ["data", "Data", Rows3],
                ["columns", "Columns", Columns3],
              ] as const
            ).map(([id, label, Icon]) => (
              <TabsTrigger
                key={id}
                value={id}
                className="flex-none rounded-none px-3 py-2 group-data-horizontal/tabs:after:bottom-[-1px] hover:bg-muted/40"
              >
                <Icon />
                {label}
              </TabsTrigger>
            ))}
          </TabsList>
          {tab === "data" && (
            <div className="flex items-center gap-2 pb-1.5 text-xs text-muted-foreground">
              First
              <Select value={String(limit)} onValueChange={(v) => v && setLimit(Number(v))}>
                <SelectTrigger size="sm" className="w-20">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {[50, 100, 250, 500].map((n) => (
                    <SelectItem key={n} value={String(n)}>
                      {n}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              rows
            </div>
          )}
        </div>

        <TabsContent value="data" className="pt-3">
          {!preview ? (
            !error && <Skeleton className="h-64" />
          ) : preview.rows.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">The table is empty.</p>
          ) : (
            <div className="space-y-2">
              <div className="max-h-[calc(100vh-22rem)] overflow-auto rounded-lg border">
                <table className="w-max min-w-full border-collapse font-mono text-xs">
                  <thead className="sticky top-0 z-10 bg-background">
                    <tr className="border-b">
                      <th className="w-10 border-r px-2 py-2 text-right font-normal text-muted-foreground">#</th>
                      {preview.columns.map((c) => (
                        <th key={c.name} className="border-r px-3 py-2 text-left font-medium whitespace-nowrap last:border-r-0">
                          <span className="flex items-center gap-1">
                            {c.primaryKey && <KeyRound className="size-3 text-[#fbb315]" aria-label="primary key" />}
                            {c.name}
                          </span>
                          <span className="block font-normal text-muted-foreground">{c.dataType}</span>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {preview.rows.map((row, i) => (
                      <tr key={i} className="border-b last:border-b-0 hover:bg-muted/40">
                        <td className="border-r px-2 py-1.5 text-right text-muted-foreground tabular-nums">{i + 1}</td>
                        {preview.columns.map((c) => {
                          const v = row[c.name];
                          const text = cellText(v);
                          return (
                            <td
                              key={c.name}
                              className="max-w-80 truncate border-r px-3 py-1.5 last:border-r-0"
                              title={text.length > 60 ? text : undefined}
                            >
                              {v === null || v === undefined ? (
                                <span className="text-muted-foreground/60 italic">NULL</span>
                              ) : typeof v === "number" ? (
                                <span className="text-[#f2a65a]">{text}</span>
                              ) : typeof v === "boolean" ? (
                                <span className="text-[#c49cff]">{text}</span>
                              ) : (
                                text
                              )}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="text-xs text-muted-foreground">
                Showing {preview.rows.length} {preview.rows.length === 1 ? "row" : "rows"}
                {preview.truncated ? ` (first ${limit}; the table has more)` : ""}.
              </p>
            </div>
          )}
        </TabsContent>

        <TabsContent value="columns" className="pt-3">
          {!preview ? (
            !error && <Skeleton className="h-40" />
          ) : (
            <div className="rounded-lg border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Column</TableHead>
                    <TableHead>Type</TableHead>
                    <TableHead>Nullable</TableHead>
                    <TableHead>Default</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {preview.columns.map((c) => (
                    <TableRow key={c.name}>
                      <TableCell>
                        <span className="flex items-center gap-1.5 font-mono text-xs">
                          {c.primaryKey ? (
                            <KeyRound className="size-3 text-[#fbb315]" aria-label="primary key" />
                          ) : (
                            <span className="size-3" />
                          )}
                          {c.name}
                          {c.primaryKey && <span className="text-[10px] text-muted-foreground">PK</span>}
                        </span>
                      </TableCell>
                      <TableCell className="font-mono text-xs text-[#79b8ff]">{c.dataType}</TableCell>
                      <TableCell className="text-xs text-muted-foreground">{c.nullable ? "yes" : "no"}</TableCell>
                      <TableCell className="max-w-72 truncate font-mono text-xs text-muted-foreground" title={c.default ?? undefined}>
                        {c.default ?? "—"}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}
