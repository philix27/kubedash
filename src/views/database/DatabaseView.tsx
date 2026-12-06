import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ChevronRight,
  Columns3,
  Database,
  Eye,
  Folder,
  FolderOpen,
  FolderTree,
  Info,
  KeyRound,
  Loader2,
  Lock,
  Play,
  RefreshCw,
  Rows3,
  Search,
  SquareTerminal,
  Table2,
  X,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { formatBytes } from "@/lib/cluster";
import { useReload } from "@/hooks/use-reload";
import { errorMessage } from "@/lib/credentials";
import {
  dbLocation,
  dbRunQuery,
  dbTableDetails,
  dbTablePreview,
  ENGINE_LABEL,
  listDatabases,
  listDbTables,
  openDatabase,
  TLS_LABEL,
  type DatabaseInfo,
  type DbConnection,
  type DbEngine,
  type DbSessionInfo,
  type QueryOutput,
  type TableDetails,
  type TableInfo,
  type TablePreview,
} from "@/lib/databases";
import { cn } from "@/lib/utils";
import { ErrorCard } from "@/views/OverviewView";

const tableKey = (t: Pick<TableInfo, "schema" | "name">) => `${t.schema}.${t.name}`;
/** Keys of the tree's folders, for the set of open ones. */
const dbKey = (database: string) => `d:${database}`;
const schemaKey = (database: string, schema: string) => `s:${database}\u0000${schema}`;

/** A place in the tree: the server (null), a database, or one of its tables. */
type Selection = { database: string; table?: string } | null;

/** The right-hand pane's first tab: the listing of databases or of a database's tables. */
const BROWSE = "browse";

/** A table open in its own tab. */
interface OpenTable {
  id: string;
  database: string;
  /** As it was when opened; the tree's newer copy is used while there is one. */
  table: TableInfo;
}

const openTableId = (database: string, t: Pick<TableInfo, "schema" | "name">) => `${database}\u0000${tableKey(t)}`;

/** The tables of one database, loaded when its folder is first opened. */
interface DbNode {
  tables: TableInfo[] | null;
  loading: boolean;
  error: string | null;
}

function formatCount(n: number | null): string {
  if (n === null) return "—";
  return n >= 10_000 ? `~${Intl.NumberFormat("en", { notation: "compact" }).format(n)}` : `~${n.toLocaleString()}`;
}

function TableIcon({ kind, className }: { kind: string; className?: string }) {
  const Icon = kind.includes("view") ? Eye : Table2;
  return <Icon className={cn("size-3.5 shrink-0 text-muted-foreground", className)} />;
}

/**
 * A database tab: connects on mount (reusing an open session) and shows the
 * server as a tree of databases, schemas and tables.
 */
export function DatabaseView({ connection }: { connection: DbConnection }) {
  const [session, setSession] = useState<DbSessionInfo | null>(null);
  const [databases, setDatabases] = useState<DatabaseInfo[] | null>(null);
  const [nodes, setNodes] = useState<Record<string, DbNode>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [selection, setSelection] = useState<Selection>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState("");
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [queryOpen, setQueryOpen] = useState(false);
  const [openTables, setOpenTables] = useState<OpenTable[]>([]);
  const [activeTab, setActiveTab] = useState<string>(BROWSE);
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const opened = useRef(false);

  function setOpen(key: string, open: boolean) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (open) next.add(key);
      else next.delete(key);
      return next;
    });
  }

  async function loadTables(database: string) {
    const first = !nodesRef.current[database]?.tables;
    setNodes((n) => ({ ...n, [database]: { tables: n[database]?.tables ?? null, loading: true, error: null } }));
    try {
      const tables = await listDbTables(connection.id, database);
      setNodes((n) => ({ ...n, [database]: { tables, loading: false, error: null } }));
      // Most Postgres tables live in "public": show them without another click.
      if (first && tables.some((t) => t.schema === "public")) setOpen(schemaKey(database, "public"), true);
    } catch (err) {
      setNodes((n) => ({ ...n, [database]: { tables: null, loading: false, error: errorMessage(err) } }));
    }
  }

  /** Shows a table in its own tab, or goes to the tab it is already in. */
  function openTable(database: string, t: TableInfo) {
    const id = openTableId(database, t);
    setOpenTables((prev) => (prev.some((o) => o.id === id) ? prev : [...prev, { id, database, table: t }]));
    setActiveTab(id);
  }

  function closeTable(id: string) {
    const at = openTables.findIndex((o) => o.id === id);
    if (at < 0) return;
    const rest = openTables.filter((o) => o.id !== id);
    setOpenTables(rest);
    // Like a browser: the tab to the left takes over.
    if (activeTab === id) setActiveTab(rest[Math.max(0, at - 1)]?.id ?? BROWSE);
  }

  /** Opens a database's folder and lists its tables in the Browse tab. */
  function openDb(database: string) {
    setOpen(dbKey(database), true);
    setSelection({ database });
    setActiveTab(BROWSE);
    const node = nodesRef.current[database];
    if (!node?.tables && !node?.loading) loadTables(database);
  }

  function toggleDb(database: string) {
    if (expanded.has(dbKey(database))) setOpen(dbKey(database), false);
    else {
      setOpen(dbKey(database), true);
      const node = nodesRef.current[database];
      if (!node?.tables && !node?.loading) loadTables(database);
    }
  }

  /** Like a file manager: a click selects and opens; a click on the open, selected folder closes it. */
  function clickDb(database: string) {
    const isSelected = activeTab === BROWSE && selection?.database === database;
    if (isSelected && expanded.has(dbKey(database))) setOpen(dbKey(database), false);
    else openDb(database);
  }

  async function load() {
    setLoading(true);
    setError(null);
    try {
      const info = await openDatabase(connection.id);
      setSession(info);
      const list = await listDatabases(connection.id);
      setDatabases(list);
      if (!opened.current) {
        // Start inside the database the connection is for.
        opened.current = true;
        if (info.database && list.some((d) => d.name === info.database)) openDb(info.database);
      } else {
        const known = Object.keys(nodesRef.current).filter((name) => list.some((d) => d.name === name));
        await Promise.all(known.map(loadTables));
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connection.id]);
  useReload(load);

  const q = filter.trim().toLowerCase();
  /** The tree as shown: what the filter leaves, user databases before the server's own. */
  const tree = useMemo(() => {
    const sorted = [...(databases ?? [])].sort((a, b) => Number(a.system) - Number(b.system));
    return sorted.flatMap((db) => {
      const node = nodes[db.name];
      const all = node?.tables ?? [];
      const matches = q ? all.filter((t) => tableKey(t).toLowerCase().includes(q)) : all;
      if (q && !db.name.toLowerCase().includes(q) && matches.length === 0) return [];
      return [
        {
          db,
          node,
          // The database's name matched, not its tables: show them all.
          tables: q && matches.length === 0 ? all : matches,
          // A match inside a closed folder would be invisible.
          forceOpen: !!q && matches.length > 0,
          // MySQL has no schemas below a database.
          withSchemas: connection.engine === "postgres" && new Set(all.map((t) => t.schema)).size > 1,
        },
      ];
    });
  }, [databases, nodes, q, connection.engine]);

  /** A table's place inside its database. MySQL has no schema level to name. */
  const tablePath = (t: TableInfo) => (connection.engine === "postgres" ? tableKey(t) : t.name);

  const selectedNode = selection ? nodes[selection.database] : undefined;
  const activeTable = openTables.find((o) => o.id === activeTab) ?? null;
  /** The tree's current copy of an open table. */
  const fresh = (o: OpenTable) => nodes[o.database]?.tables?.find((t) => tableKey(t) === tableKey(o.table)) ?? o.table;
  /** Where the query editor runs: the database of what is in view. */
  const queryDatabase = activeTable?.database ?? selection?.database ?? session?.database ?? null;
  const selectedMultiSchema =
    connection.engine === "postgres" && new Set((selectedNode?.tables ?? []).map((t) => t.schema)).size > 1;

  if (error && !databases) {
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
      <ConnectionSheet open={detailsOpen} onOpenChange={setDetailsOpen} connection={connection} session={session} />

      <div className="flex min-h-0 flex-1">
        {/* Tree: databases › schemas › tables */}
        <div className="flex w-72 shrink-0 flex-col border-r">
          <div className="flex items-center gap-1 p-2">
            <Button
              variant="outline"
              size="icon-sm"
              onClick={() => setDetailsOpen(true)}
              title={`${connection.name}: connection details`}
              aria-label="Connection details"
              className="shrink-0"
            >
              <Database />
            </Button>
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder="Filter…"
                className="h-8 pl-8 text-sm"
                aria-label="Filter databases and tables"
              />
            </div>
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={load}
              disabled={loading}
              title="Reload databases and tables"
              aria-label="Reload databases and tables"
              className="shrink-0"
            >
              <RefreshCw className={cn(loading && "animate-spin")} />
            </Button>
          </div>
          <div className="flex-1 overflow-y-auto px-2 pb-2" role="tree" aria-label="Databases">
            {!databases ? (
              <div className="space-y-1.5 p-1">
                {Array.from({ length: 8 }, (_, i) => (
                  <Skeleton key={i} className="h-6" />
                ))}
              </div>
            ) : tree.length === 0 ? (
              <p className="p-3 text-xs text-muted-foreground">{databases.length ? "No match." : "No databases."}</p>
            ) : (
              tree.map(({ db, node, tables, forceOpen, withSchemas }) => {
                const open = forceOpen || expanded.has(dbKey(db.name));
                const tableRow = (t: TableInfo, depth: number) => (
                  <TreeRow
                    key={tableKey(t)}
                    depth={depth}
                    icon={<TableIcon kind={t.kind} />}
                    label={t.name}
                    tooltip={<TableTooltip table={t} path={tablePath(t)} />}
                    empty={t.rows === 0}
                    selected={activeTab === openTableId(db.name, t)}
                    onClick={() => openTable(db.name, t)}
                  />
                );
                return (
                  <div key={db.name}>
                    <TreeRow
                      depth={0}
                      icon={<Database className="size-3.5 shrink-0" />}
                      label={db.name}
                      title={db.accessible ? db.name : `${db.name}: this user may not connect to it`}
                      dim={db.system || !db.accessible}
                      selected={activeTab === BROWSE && selection?.database === db.name}
                      open={open}
                      onToggle={() => toggleDb(db.name)}
                      onClick={() => clickDb(db.name)}
                      trailing={
                        node?.loading ? (
                          <Loader2 className="size-3 shrink-0 animate-spin" />
                        ) : !db.accessible ? (
                          <Lock className="size-3 shrink-0" aria-label="no access" />
                        ) : null
                      }
                    />
                    {open &&
                      (node?.error ? (
                        <TreeNote depth={1} className="text-destructive">
                          {node.error}
                        </TreeNote>
                      ) : !node?.tables ? (
                        <TreeNote depth={1}>Loading…</TreeNote>
                      ) : tables.length === 0 ? (
                        <TreeNote depth={1}>No tables.</TreeNote>
                      ) : withSchemas ? (
                        [...new Set(tables.map((t) => t.schema))].map((schema) => {
                          const key = schemaKey(db.name, schema);
                          const schemaOpen = !!q || expanded.has(key);
                          const Icon = schemaOpen ? FolderOpen : Folder;
                          return (
                            <div key={schema}>
                              <TreeRow
                                depth={1}
                                icon={<Icon className="size-3.5 shrink-0" />}
                                label={schema}
                                title={`${db.name} › ${schema}`}
                                open={schemaOpen}
                                onToggle={() => setOpen(key, !schemaOpen)}
                                onClick={() => setOpen(key, !schemaOpen)}
                              />
                              {schemaOpen && tables.filter((t) => t.schema === schema).map((t) => tableRow(t, 2))}
                            </div>
                          );
                        })
                      ) : (
                        tables.map((t) => tableRow(t, 1))
                      ))}
                  </div>
                );
              })
            )}
          </div>
          {databases && (
            <div className="border-t px-3 py-2 text-xs text-muted-foreground">
              {databases.length} {databases.length === 1 ? "database" : "databases"}
            </div>
          )}
        </div>

        {/* Detail: a Browse tab, then one tab per open table */}
        <div className="flex min-w-0 flex-1 flex-col">
          <TableTabs
            tabs={openTables.map((o) => ({
              id: o.id,
              label: o.table.name,
              title: `${o.database} › ${tablePath(o.table)}`,
              kind: o.table.kind,
            }))}
            activeId={activeTab}
            onSelect={setActiveTab}
            onClose={closeTable}
          />
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-6">
            <div className="flex items-center justify-between gap-4">
              <Breadcrumb
                root={connection.name}
                selection={
                  activeTable ? { database: activeTable.database, table: tablePath(activeTable.table) } : selection
                }
                onRoot={() => {
                  setSelection(null);
                  setActiveTab(BROWSE);
                }}
                onDatabase={openDb}
              />
              <Button
                variant="outline"
                size="sm"
                onClick={() => setQueryOpen(true)}
                title={queryDatabase ? `Query ${queryDatabase}` : "Query this server"}
                className="shrink-0"
              >
                <SquareTerminal /> SQL
              </Button>
            </div>
            {error && <ErrorCard message={error} />}
            {activeTab !== BROWSE ? null : selection ? (
              selectedNode?.error ? (
                <div className="space-y-3">
                  <ErrorCard message={selectedNode.error} />
                  <Button variant="outline" size="sm" onClick={() => loadTables(selection.database)}>
                    <RefreshCw /> Retry
                  </Button>
                </div>
              ) : (
                <AllTables
                  database={selection.database}
                  tables={selectedNode?.tables ?? null}
                  showSchema={selectedMultiSchema}
                  onSelect={(t) => openTable(selection.database, t)}
                />
              )
            ) : (
              <AllDatabases databases={databases} current={session?.database ?? null} nodes={nodes} onSelect={openDb} />
            )}
            {/* Open tables stay mounted, so going back to one is instant. */}
            {openTables.map((o) => (
              <div key={o.id} hidden={o.id !== activeTab}>
                <TableDetail
                  connectionId={connection.id}
                  engine={connection.engine}
                  database={o.database}
                  table={fresh(o)}
                  active={o.id === activeTab}
                />
              </div>
            ))}
          </div>
        </div>
      </div>

      <QuerySheet
        open={queryOpen}
        onOpenChange={setQueryOpen}
        connectionId={connection.id}
        database={queryDatabase}
        suggestion={activeTable ? `SELECT * FROM ${sqlName(connection.engine, activeTable.table)} LIMIT 100;` : ""}
      />
    </div>
  );
}

/** A table's name as written in a query run inside its database. */
function sqlName(engine: DbEngine, t: Pick<TableInfo, "schema" | "name">): string {
  if (engine === "mysql") return `\`${t.name.replace(/`/g, "``")}\``;
  const quote = (s: string) => `"${s.replace(/"/g, '""')}"`;
  return `${quote(t.schema)}.${quote(t.name)}`;
}

/** The strip of tabs over the right-hand pane. */
function TableTabs({
  tabs,
  activeId,
  onSelect,
  onClose,
}: {
  tabs: { id: string; label: string; title: string; kind: string }[];
  activeId: string;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
}) {
  const tabClass = (active: boolean) =>
    cn(
      "relative flex h-9 shrink-0 items-center gap-1.5 border-r px-3 text-xs",
      active ? "bg-background text-foreground" : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
    );
  const line = <span className="absolute inset-x-0 bottom-0 h-0.5 bg-[#338ced]" aria-hidden />;
  return (
    <div role="tablist" aria-label="Open tables" className="flex shrink-0 overflow-x-auto border-b bg-muted/30">
      <button
        type="button"
        role="tab"
        aria-selected={activeId === BROWSE}
        onClick={() => onSelect(BROWSE)}
        className={tabClass(activeId === BROWSE)}
      >
        <FolderTree className="size-3.5 shrink-0" />
        Browse
        {activeId === BROWSE && line}
      </button>
      {tabs.map((tab) => {
        const active = tab.id === activeId;
        return (
          <div
            key={tab.id}
            className={cn(tabClass(active), "max-w-56 pr-1")}
            title={tab.title}
            onAuxClick={(e) => {
              // Middle click closes, as in a browser.
              if (e.button === 1) onClose(tab.id);
            }}
          >
            <button
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => onSelect(tab.id)}
              className="flex h-full min-w-0 items-center gap-1.5"
            >
              <TableIcon kind={tab.kind} />
              <span className="truncate font-mono">{tab.label}</span>
            </button>
            <button
              type="button"
              onClick={() => onClose(tab.id)}
              aria-label={`Close ${tab.label}`}
              className="flex size-5 shrink-0 items-center justify-center rounded hover:bg-foreground/10"
            >
              <X className="size-3" />
            </button>
            {active && line}
          </div>
        );
      })}
    </div>
  );
}

/**
 * The query editor: a sheet from the left that runs one statement at a time,
 * read-only, in the database of what is in view. Stays mounted, so the query
 * and its result are still there when the sheet is opened again.
 */
function QuerySheet({
  open,
  onOpenChange,
  connectionId,
  database,
  suggestion,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  connectionId: number;
  database: string | null;
  /** Put in the editor when it is opened empty. */
  suggestion: string;
}) {
  const [sql, setSql] = useState("");
  const [output, setOutput] = useState<QueryOutput | null>(null);
  const [ranIn, setRanIn] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);

  useEffect(() => {
    if (open) setSql((current) => (current.trim() ? current : suggestion));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  async function run() {
    if (running || !sql.trim()) return;
    setRunning(true);
    setError(null);
    try {
      setOutput(await dbRunQuery(connectionId, database, sql));
      setRanIn(database);
    } catch (err) {
      setOutput(null);
      setError(errorMessage(err));
    } finally {
      setRunning(false);
    }
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="left" className="gap-0 data-[side=left]:w-[min(64rem,92vw)] data-[side=left]:sm:max-w-none">
        <SheetHeader className="pr-12">
          <SheetTitle className="flex items-center gap-2">
            <SquareTerminal className="size-4 shrink-0 text-muted-foreground" />
            SQL query
          </SheetTitle>
          <SheetDescription className="flex flex-wrap items-center gap-2">
            <span>
              Runs in{" "}
              {database ? <span className="font-mono text-foreground">{database}</span> : "the connection's own database"}
            </span>
            <Badge variant="secondary" className="text-[10px]">
              read-only
            </Badge>
            <span>One statement at a time; the first 1,000 rows are shown.</span>
          </SheetDescription>
        </SheetHeader>

        <div className="space-y-2 px-4 pb-3">
          <textarea
            value={sql}
            onChange={(e) => setSql(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                e.preventDefault();
                run();
              }
            }}
            placeholder="SELECT …"
            aria-label="SQL query"
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            autoFocus
            className="h-40 w-full resize-y rounded-md border bg-transparent px-3 py-2 font-mono text-xs leading-relaxed outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
          />
          <div className="flex items-center gap-3">
            <Button size="sm" onClick={run} disabled={running || !sql.trim()}>
              {running ? <Loader2 className="animate-spin" /> : <Play />} Run
            </Button>
            <span className="text-xs text-muted-foreground">⌘↵ to run</span>
            {output && !running && (
              <span className="ml-auto text-xs text-muted-foreground">
                {output.columns.length > 0
                  ? `${output.rows.length.toLocaleString()} ${output.rows.length === 1 ? "row" : "rows"}${output.truncated ? " (more were cut off)" : ""}`
                  : "Done"}
                {" · "}
                {output.elapsedMs.toLocaleString()} ms{ranIn ? ` · ${ranIn}` : ""}
              </span>
            )}
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-auto border-t">
          {error ? (
            <div className="p-4">
              <ErrorCard message={error} />
            </div>
          ) : !output ? (
            <p className="p-6 text-center text-sm text-muted-foreground">
              {running ? "Running…" : "Results appear here."}
            </p>
          ) : output.columns.length === 0 ? (
            <p className="p-6 text-center text-sm text-muted-foreground">
              {output.rowsAffected === null
                ? "The statement returned no rows."
                : `The statement returned no rows (${output.rowsAffected.toLocaleString()} affected).`}
            </p>
          ) : (
            <table className="w-max min-w-full border-collapse font-mono text-xs">
              <thead className="sticky top-0 z-10 bg-popover">
                <tr className="border-b">
                  <th className="w-10 border-r px-2 py-2 text-right font-normal text-muted-foreground">#</th>
                  {output.columns.map((c, i) => (
                    <th key={i} className="border-r px-3 py-2 text-left font-medium whitespace-nowrap last:border-r-0">
                      {c}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {output.rows.map((row, i) => (
                  <tr key={i} className="border-b hover:bg-muted/40">
                    <td className="border-r px-2 py-1.5 text-right text-muted-foreground tabular-nums">{i + 1}</td>
                    {row.map((v, j) => (
                      <td
                        key={j}
                        className="max-w-80 truncate border-r px-3 py-1.5 select-text last:border-r-0"
                        title={v !== null && v.length > 60 ? v : undefined}
                      >
                        {v === null ? <span className="text-muted-foreground/60 italic">NULL</span> : v}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

/** One line of the tree. Folders get a chevron that opens them without selecting. */
function TreeRow({
  depth,
  icon,
  label,
  title,
  tooltip,
  selected,
  dim,
  empty,
  open,
  onToggle,
  onClick,
  trailing,
}: {
  depth: number;
  icon: ReactNode;
  label: string;
  title?: string;
  /** Shown beside the row on hover, in place of `title`. */
  tooltip?: ReactNode;
  selected?: boolean;
  dim?: boolean;
  /** A table without rows: tinted red. */
  empty?: boolean;
  /** Set for folders. */
  open?: boolean;
  onToggle?: () => void;
  onClick: () => void;
  trailing?: ReactNode;
}) {
  const content = (
    <>
      {icon}
      <span className="min-w-0 flex-1 truncate font-mono text-xs">{label}</span>
      {trailing}
    </>
  );
  const buttonClass = cn("flex h-full min-w-0 flex-1 items-center gap-1.5 text-left", dim && "opacity-60");
  return (
    <div
      role="treeitem"
      aria-selected={!!selected}
      aria-expanded={onToggle ? !!open : undefined}
      className={cn(
        "flex h-7 items-center rounded-md pr-2 text-muted-foreground hover:bg-muted hover:text-foreground",
        selected && "bg-muted text-foreground",
        empty && "bg-destructive/10 hover:bg-destructive/20",
        empty && selected && "bg-destructive/25",
      )}
      style={{ paddingLeft: 2 + depth * 14 }}
    >
      {onToggle ? (
        <button
          type="button"
          onClick={onToggle}
          aria-label={open ? `Collapse ${label}` : `Expand ${label}`}
          className="flex size-5 shrink-0 items-center justify-center rounded hover:bg-foreground/10"
        >
          <ChevronRight className={cn("size-3.5 transition-transform", open && "rotate-90")} />
        </button>
      ) : (
        <span className="size-5 shrink-0" />
      )}
      {tooltip ? (
        <Tooltip>
          <TooltipTrigger delay={300} render={<button type="button" onClick={onClick} className={buttonClass} />}>
            {content}
          </TooltipTrigger>
          <TooltipContent side="right" sideOffset={12} className="block max-w-sm px-3 py-2">
            {tooltip}
          </TooltipContent>
        </Tooltip>
      ) : (
        <button type="button" onClick={onClick} title={title} className={buttonClass}>
          {content}
        </button>
      )}
    </div>
  );
}

/** What hovering a table in the tree shows. */
function TableTooltip({ table, path }: { table: TableInfo; path: string }) {
  const rows: [string, string][] = [
    ["Rows", table.rows === null ? "—" : table.rows === 0 ? "0" : formatCount(table.rows)],
    ["Size", table.sizeBytes === null ? "—" : formatBytes(table.sizeBytes)],
    ["Columns", table.columns === null ? "—" : String(table.columns)],
  ];
  return (
    <div className="space-y-1.5">
      <div className="font-mono font-medium break-all">{path}</div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="opacity-70">{label}</dt>
            <dd className="text-right font-mono tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      <div className="opacity-70">
        {table.kind}
        {table.rows !== null && " · row count is the server's estimate"}
      </div>
    </div>
  );
}

function TreeNote({ depth, className, children }: { depth: number; className?: string; children: ReactNode }) {
  return (
    <p
      className={cn("py-1 pr-2 text-xs break-words text-muted-foreground", className)}
      style={{ paddingLeft: 2 + depth * 14 + 20 }}
    >
      {children}
    </p>
  );
}

/** The path of what is shown, as in a file manager: server › database › table. */
function Breadcrumb({
  root,
  selection,
  onRoot,
  onDatabase,
}: {
  root: string;
  selection: Selection;
  onRoot: () => void;
  onDatabase: (database: string) => void;
}) {
  const link = "truncate rounded hover:text-foreground hover:underline";
  const here = "truncate text-foreground";
  const sep = <ChevronRight className="size-3 shrink-0" />;
  return (
    <nav aria-label="Path" className="flex min-w-0 items-center gap-1 font-mono text-xs text-muted-foreground">
      {selection ? (
        <button type="button" onClick={onRoot} className={link}>
          {root}
        </button>
      ) : (
        <span className={here}>{root}</span>
      )}
      {selection && (
        <>
          {sep}
          {selection.table ? (
            <button type="button" onClick={() => onDatabase(selection.database)} className={link}>
              {selection.database}
            </button>
          ) : (
            <span className={here}>{selection.database}</span>
          )}
        </>
      )}
      {selection?.table && (
        <>
          {sep}
          <span className={here}>{selection.table}</span>
        </>
      )}
    </nav>
  );
}

/** Side sheet with what the tab is connected to. */
function ConnectionSheet({
  open,
  onOpenChange,
  connection,
  session,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  connection: DbConnection;
  session: DbSessionInfo | null;
}) {
  const database = session?.database ?? connection.database;
  const rows: [string, ReactNode][] = [
    ["Database", database ?? <span className="text-muted-foreground">none (all databases)</span>],
    ["Username", session?.user ?? connection.username],
    ...(connection.socketPath
      ? ([["Socket", connection.socketPath]] as [string, ReactNode][])
      : ([
          ["Host", connection.host ?? "127.0.0.1"],
          ["Port", String(connection.port)],
        ] as [string, ReactNode][])),
    ["Server", session?.serverVersion ?? ENGINE_LABEL[connection.engine]],
    ["TLS", TLS_LABEL[connection.tlsMode]],
  ];
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="gap-0">
        <SheetHeader className="pr-12">
          <SheetTitle className="flex items-center gap-2">
            <Database className="size-4 shrink-0 text-muted-foreground" />
            <span className="truncate">{connection.name}</span>
          </SheetTitle>
          <SheetDescription className="flex flex-wrap items-center gap-2">
            {ENGINE_LABEL[connection.engine]}
            <Badge variant="secondary" className="text-[10px]">
              read-only
            </Badge>
          </SheetDescription>
        </SheetHeader>
        <dl className="mx-4 divide-y rounded-lg border">
          {rows.map(([label, value]) => (
            <div key={label} className="flex items-baseline justify-between gap-4 px-3 py-2">
              <dt className="shrink-0 text-xs text-muted-foreground">{label}</dt>
              <dd className="min-w-0 text-right font-mono text-xs break-all select-text">{value}</dd>
            </div>
          ))}
        </dl>
        <p className="px-4 pt-3 text-xs text-muted-foreground">
          {connection.socketPath ? "The socket is" : "Host and port are"} as seen from the SSH host.
        </p>
      </SheetContent>
    </Sheet>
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
          <span className="truncate font-semibold">{connection.name}</span>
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

/** The top of the tree: every database on the server. */
function AllDatabases({
  databases,
  current,
  nodes,
  onSelect,
}: {
  databases: DatabaseInfo[] | null;
  /** The database the connection itself is in. */
  current: string | null;
  nodes: Record<string, DbNode>;
  onSelect: (database: string) => void;
}) {
  if (!databases) {
    return (
      <div className="space-y-2">
        {Array.from({ length: 6 }, (_, i) => (
          <Skeleton key={i} className="h-9" />
        ))}
      </div>
    );
  }
  const sorted = [...databases].sort((a, b) => Number(a.system) - Number(b.system));
  return (
    <div className="space-y-3">
      <div>
        <h2 className="text-base font-semibold">Databases</h2>
        <p className="text-xs text-muted-foreground">Open a database to see its tables.</p>
      </div>
      <div className="rounded-lg border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead className="text-right">Tables</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {sorted.length === 0 && (
              <TableRow>
                <TableCell colSpan={2} className="py-8 text-center text-muted-foreground">
                  No databases visible to this user.
                </TableCell>
              </TableRow>
            )}
            {sorted.map((db) => {
              const tables = nodes[db.name]?.tables;
              return (
                <TableRow key={db.name} className="cursor-pointer" onClick={() => onSelect(db.name)}>
                  <TableCell>
                    <span className="flex items-center gap-2 font-mono text-xs">
                      <Database className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className={cn((db.system || !db.accessible) && "text-muted-foreground")}>{db.name}</span>
                      {db.name === current && <Badge variant="secondary">default</Badge>}
                      {db.system && <Badge variant="outline">system</Badge>}
                      {!db.accessible && <Badge variant="outline">no access</Badge>}
                    </span>
                  </TableCell>
                  <TableCell className="text-right font-mono text-xs text-muted-foreground tabular-nums">
                    {tables ? tables.length : "—"}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

function AllTables({
  database,
  tables,
  showSchema,
  onSelect,
}: {
  database: string;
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
        <h2 className="flex items-center gap-2 font-mono text-base font-semibold">
          <Database className="size-4 text-muted-foreground" />
          {database}
        </h2>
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
  engine,
  database,
  table,
  active,
}: {
  connectionId: number;
  engine: DbEngine;
  database: string;
  table: TableInfo;
  /** False while another tab is in front: ⌘R then leaves this one alone. */
  active: boolean;
}) {
  const [tab, setTab] = useState<"data" | "columns" | "info">("data");
  const [details, setDetails] = useState<TableDetails | null>(null);
  const [detailsError, setDetailsError] = useState<string | null>(null);

  async function loadDetails() {
    setDetailsError(null);
    try {
      setDetails(await dbTableDetails(connectionId, database, table.schema, table.name));
    } catch (err) {
      setDetailsError(errorMessage(err));
    }
  }

  // Fetched when the Info tab is first shown.
  useEffect(() => {
    if (tab === "info" && !details) loadDetails();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);
  const [limit, setLimit] = useState(100);
  const [preview, setPreview] = useState<TablePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  async function load() {
    setLoading(true);
    setError(null);
    if (tab === "info" || details) loadDetails();
    try {
      setPreview(await dbTablePreview(connectionId, database, table.schema, table.name, limit));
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
  }, [connectionId, database, table.schema, table.name, limit]);
  useReload(() => {
    if (active) load();
  });

  return (
    <div className="space-y-4">
      {error && <ErrorCard message={error} />}

      <Tabs value={tab} onValueChange={(v) => setTab(v as typeof tab)}>
        <div className="flex items-end justify-between gap-4 border-b">
          <TabsList variant="line" className="h-auto justify-start gap-1 rounded-none p-0">
            {(
              [
                ["data", "Data", Rows3],
                ["columns", "Columns", Columns3],
                ["info", "Info", Info],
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
          <div className="flex items-center gap-2 pb-1.5 text-xs text-muted-foreground">
            {tab === "data" && (
              <>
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
              </>
            )}
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={load}
              disabled={loading}
              title="Reload this table"
              aria-label="Reload this table"
            >
              <RefreshCw className={cn(loading && "animate-spin")} />
            </Button>
          </div>
        </div>

        <TabsContent value="data" className="pt-3">
          {!preview ? (
            !error && <Skeleton className="h-64" />
          ) : preview.rows.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">The table is empty.</p>
          ) : (
            <div className="space-y-2">
              <div className="max-h-[calc(100vh-20rem)] overflow-auto rounded-lg border">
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

        <TabsContent value="info" className="pt-3">
          {detailsError && <ErrorCard message={detailsError} />}
          <TableInfoList
            engine={engine}
            database={database}
            table={table}
            preview={preview}
            details={details}
            loading={!details && !detailsError}
          />
        </TabsContent>
      </Tabs>
    </div>
  );
}

/** The Info tab: what is known about a table, in one list. */
function TableInfoList({
  engine,
  database,
  table,
  preview,
  details,
  loading,
}: {
  engine: DbEngine;
  database: string;
  table: TableInfo;
  preview: TablePreview | null;
  details: TableDetails | null;
  loading: boolean;
}) {
  const bytes = (n: number | null | undefined) => (n === null || n === undefined ? null : formatBytes(n));
  const count = (n: number | null | undefined) => (n === null || n === undefined ? null : n.toLocaleString());
  const primaryKey = preview?.columns.filter((c) => c.primaryKey).map((c) => c.name) ?? [];
  // Rows without a value (not known, or not a thing in this engine) are left out.
  const items: [string, string | null][] = [
    ["Name", table.name],
    ["Database", database],
    ["Schema", engine === "postgres" ? table.schema : null],
    ["Type", table.kind],
    ["Rows (server's estimate)", count(table.rows)],
    ["Columns", count(table.columns ?? preview?.columns.length)],
    ["Primary key", primaryKey.length ? primaryKey.join(", ") : null],
    ["Total size", bytes(table.sizeBytes)],
    ["Data size", bytes(details?.dataBytes)],
    ["Index size", bytes(details?.indexBytes)],
    ["Indexes", count(details?.indexes)],
    ["Owner", details?.owner ?? null],
    ["Engine", details?.engine ?? null],
    ["Collation", details?.collation ?? null],
    ["Next auto-increment value", count(details?.autoIncrement)],
    ["Created", details?.createdAt ?? null],
    ["Last changed", details?.updatedAt ?? null],
    ["Last analyzed", details?.analyzedAt ?? null],
    ["Last vacuumed", details?.vacuumedAt ?? null],
    ["Comment", details?.comment ?? null],
  ];
  return (
    <dl className="max-w-2xl divide-y rounded-lg border">
      {items.map(
        ([label, value]) =>
          value !== null && (
            <div key={label} className="flex items-baseline justify-between gap-6 px-3 py-2">
              <dt className="shrink-0 text-xs text-muted-foreground">{label}</dt>
              <dd className="min-w-0 text-right font-mono text-xs break-words select-text">{value}</dd>
            </div>
          ),
      )}
      {loading && (
        <div className="px-3 py-2">
          <Skeleton className="h-4 w-40" />
        </div>
      )}
    </dl>
  );
}
