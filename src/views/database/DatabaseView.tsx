import { useEffect, useMemo, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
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
  PanelLeftClose,
  PanelLeftOpen,
  Play,
  Plus,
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
  dbTableColumns,
  dbTableDetails,
  dbTablePreview,
  ENGINE_LABEL,
  listDatabases,
  listDbTables,
  openDatabase,
  TLS_LABEL,
  type ColumnInfo,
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

/** Tables with this many rows or fewer (but not none) are marked as nearly empty. */
const LOW_ROWS = 10;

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
export function DatabaseView({
  connection,
  reconnect = 0,
}: {
  connection: DbConnection;
  /** A new value connects again (the session was closed), keeping the view's state. */
  reconnect?: number;
}) {
  const [session, setSession] = useState<DbSessionInfo | null>(null);
  const [databases, setDatabases] = useState<DatabaseInfo[] | null>(null);
  const [nodes, setNodes] = useState<Record<string, DbNode>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [selection, setSelection] = useState<Selection>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState("");
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  // One query editor for the whole view: every table's SQL tab shows this state.
  const [query, setQuery] = useState<QueryState>(EMPTY_QUERY);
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

  // Counts reconnects that finished, so open tables load again over the new session.
  const [epoch, setEpoch] = useState(0);
  const lastReconnect = useRef(reconnect);
  useEffect(() => {
    if (reconnect === lastReconnect.current) return;
    lastReconnect.current = reconnect;
    load().then(() => setEpoch((e) => e + 1));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reconnect]);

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
        <div className={cn("w-60 shrink-0 flex-col border-r", sidebarOpen ? "flex" : "hidden")}>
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
                    icon={<TableIcon kind={t.kind} className={t.rows === 0 ? "opacity-45" : undefined} />}
                    label={t.name}
                    tooltip={<TableTooltip table={t} path={tablePath(t)} />}
                    tone={t.rows === 0 ? "empty" : t.rows !== null && t.rows <= LOW_ROWS ? "low" : undefined}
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
            leading={
              <button
                type="button"
                onClick={() => setSidebarOpen((o) => !o)}
                title={sidebarOpen ? "Hide the database list" : "Show the database list"}
                aria-label={sidebarOpen ? "Hide the database list" : "Show the database list"}
                aria-expanded={sidebarOpen}
                className="flex h-9 w-9 shrink-0 items-center justify-center border-r text-muted-foreground hover:bg-muted/60 hover:text-foreground"
              >
                {sidebarOpen ? <PanelLeftClose className="size-4" /> : <PanelLeftOpen className="size-4" />}
              </button>
            }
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
          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-6">
            <Breadcrumb
              root={connection.name}
              selection={activeTable ? { database: activeTable.database, table: tablePath(activeTable.table) } : selection}
              onRoot={() => {
                setSelection(null);
                setActiveTab(BROWSE);
              }}
              onDatabase={openDb}
            />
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
              <div
                key={o.id}
                // On the Data tab the table fills the pane and scrolls inside it; other tabs scroll the pane.
                className={cn(o.id === activeTab ? "flex flex-1 flex-col has-[[data-fill]]:min-h-0" : "hidden")}
              >
                <TableDetail
                  connectionId={connection.id}
                  engine={connection.engine}
                  database={o.database}
                  table={fresh(o)}
                  active={o.id === activeTab}
                  epoch={epoch}
                  sqlEditor={
                    o.id === activeTab && (
                      <QueryEditor
                        query={query}
                        setQuery={setQuery}
                        connectionId={connection.id}
                        engine={connection.engine}
                        database={o.database}
                        tables={nodes[o.database]?.tables ?? null}
                        onLoadTables={(database) => {
                          const node = nodesRef.current[database];
                          if (!node?.tables && !node?.loading) loadTables(database);
                        }}
                        table={tableKey(o.table)}
                        suggestion={`SELECT * FROM ${sqlName(connection.engine, o.table)} LIMIT 100;`}
                      />
                    )
                  }
                />
              </div>
            ))}
          </div>
        </div>
      </div>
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
  leading,
  tabs,
  activeId,
  onSelect,
  onClose,
}: {
  /** Shown before the tabs. */
  leading?: ReactNode;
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
    <div role="tablist" aria-label="Open tables" className="flex shrink-0 overflow-x-auto border-b bg-muted/30 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      {leading}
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

/** Everything the query editor holds. Kept by the view, so it is the same in every table's SQL tab. */
interface QueryState {
  sql: string;
  output: QueryOutput | null;
  /** Database the output came from. */
  ranIn: string | null;
  error: string | null;
  running: boolean;
  /** The builder is unfolded. */
  building: boolean;
  builder: BuilderState;
  /** Database the builder's choices are for. */
  builderDatabase: string | null;
}

/**
 * The SQL tab: runs one statement at a time, read-only, in the database of
 * the table whose tab it is shown in.
 */
function QueryEditor({
  query,
  setQuery,
  connectionId,
  engine,
  database,
  tables,
  onLoadTables,
  table,
  suggestion,
}: {
  query: QueryState;
  setQuery: Dispatch<SetStateAction<QueryState>>;
  connectionId: number;
  engine: DbEngine;
  database: string;
  /** Tables of `database` for the builder; null until loaded. */
  tables: TableInfo[] | null;
  onLoadTables: (database: string) => void;
  /** `tableKey` of the table in view, which the builder starts on. */
  table: string;
  /** Put in the editor when it is empty. */
  suggestion: string;
}) {
  const { sql, output, ranIn, error, running, building, builder } = query;
  const patch = (p: Partial<QueryState>) => setQuery((q) => ({ ...q, ...p }));

  // Shown (in this table's tab, or again in another's).
  useEffect(() => {
    if (!tables) onLoadTables(database);
    setQuery((q) => ({
      ...q,
      sql: q.sql.trim() ? q.sql : suggestion,
      builderDatabase: database,
      // The builder's choices belong to one database: start over in another,
      // and start on the table in view when none is chosen yet.
      builder:
        q.builderDatabase !== database
          ? { ...EMPTY_BUILDER, table }
          : q.builder.table
            ? q.builder
            : { ...q.builder, table },
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [database]);

  async function run() {
    if (running || !sql.trim()) return;
    patch({ running: true, error: null });
    try {
      const result = await dbRunQuery(connectionId, database, sql);
      patch({ output: result, ranIn: database, running: false });
    } catch (err) {
      patch({ output: null, error: errorMessage(err), running: false });
    }
  }

  return (
    <div className="space-y-3">
      <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span>
          Runs in <span className="font-mono text-foreground">{database}</span>
        </span>
        <Badge variant="secondary" className="text-[10px]">
          read-only
        </Badge>
        <span>One statement at a time; the first 1,000 rows are shown.</span>
      </p>

      <button
        type="button"
        onClick={() => patch({ building: !building })}
        aria-expanded={building}
        className="flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
      >
        <ChevronRight className={cn("size-3.5 transition-transform", building && "rotate-90")} />
        Query builder
        <span className="font-normal">· pick a table and filters; the query below is written for you</span>
      </button>
      {building &&
        (!tables ? (
          <Skeleton className="h-10" />
        ) : (
          <QueryBuilder
            connectionId={connectionId}
            engine={engine}
            database={database}
            tables={tables}
            state={builder}
            onState={(next) => patch({ builder: next })}
            onSql={(next) => patch({ sql: next })}
          />
        ))}

      <textarea
        value={sql}
        onChange={(e) => patch({ sql: e.target.value })}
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
        className="h-32 w-full resize-y rounded-md border bg-transparent px-3 py-2 font-mono text-xs leading-relaxed outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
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

      {error ? (
        <ErrorCard message={error} />
      ) : !output ? (
        <p className="rounded-lg border py-8 text-center text-sm text-muted-foreground">
          {running ? "Running…" : "Results appear here."}
        </p>
      ) : output.columns.length === 0 ? (
        <p className="rounded-lg border py-8 text-center text-sm text-muted-foreground">
          {output.rowsAffected === null
            ? "The statement returned no rows."
            : `The statement returned no rows (${output.rowsAffected.toLocaleString()} affected).`}
        </p>
      ) : (
        <div className="max-h-[70vh] overflow-auto rounded-lg border">
          <table className="w-max min-w-full border-collapse font-mono text-xs">
            <thead className="sticky top-0 z-10 bg-background">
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
                <tr key={i} className="border-b last:border-b-0 hover:bg-muted/40">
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
        </div>
      )}
    </div>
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
  tone,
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
  /** A table without rows is greyed out; one with only a few is tinted orange. */
  tone?: "empty" | "low";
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
        tone === "empty" && !selected && "text-muted-foreground/45",
        tone === "low" && "bg-[#fbb315]/10 hover:bg-[#fbb315]/20",
        tone === "low" && selected && "bg-[#fbb315]/25",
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
  epoch,
  sqlEditor,
}: {
  /** Changes after a reconnect: the data is loaded again. */
  epoch: number;
  connectionId: number;
  engine: DbEngine;
  database: string;
  table: TableInfo;
  /** False while another tab is in front: ⌘R then leaves this one alone. */
  active: boolean;
  /** The view's query editor, shown in the SQL tab. */
  sqlEditor: ReactNode;
}) {
  const [tab, setTab] = useState<"data" | "columns" | "info" | "sql">("data");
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
  }, [connectionId, database, table.schema, table.name, limit, epoch]);
  useReload(() => {
    if (active) load();
  });

  return (
    <div data-fill={tab === "data" ? "" : undefined} className={cn("flex flex-1 flex-col gap-4", tab === "data" && "min-h-0")}>
      {error && <ErrorCard message={error} />}

      <Tabs
        value={tab}
        onValueChange={(v) => setTab(v as typeof tab)}
        className={cn(tab === "data" && "min-h-0 flex-1")}
      >
        <div className="flex items-end justify-between gap-4 border-b">
          <TabsList variant="line" className="h-auto justify-start gap-1 rounded-none p-0">
            {(
              [
                ["data", "Data", Rows3],
                ["columns", "Columns", Columns3],
                ["info", "Info", Info],
                ["sql", "SQL", SquareTerminal],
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
            {tab !== "sql" && (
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
            )}
          </div>
        </div>

        <TabsContent value="data" className="flex min-h-0 flex-1 flex-col pt-3">
          {!preview ? (
            !error && <Skeleton className="h-64" />
          ) : preview.rows.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">The table is empty.</p>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col gap-2">
              <div className="min-h-0 overflow-auto rounded-lg border">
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

        <TabsContent value="sql" className="pt-3">
          {tab === "sql" && sqlEditor}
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

// ---------------------------------------------------------------------------
// Query builder
// ---------------------------------------------------------------------------

type FilterOp = "eq" | "ne" | "gt" | "gte" | "lt" | "lte" | "contains" | "starts" | "ends" | "in" | "null" | "notnull";

const OP_LABEL: Record<FilterOp, string> = {
  eq: "is",
  ne: "is not",
  gt: "greater than",
  gte: "at least",
  lt: "less than",
  lte: "at most",
  contains: "contains",
  starts: "starts with",
  ends: "ends with",
  in: "is one of",
  null: "is empty (NULL)",
  notnull: "is not empty",
};

interface BuilderFilter {
  id: number;
  column: string;
  op: FilterOp;
  value: string;
}

/** The choices made in the query builder. */
interface BuilderState {
  /** `tableKey` of the table queried. */
  table: string | null;
  /** Columns to return; none means all. */
  columns: string[];
  filters: BuilderFilter[];
  /** True: a row needs to pass any filter. False: all of them. */
  any: boolean;
  sort: string | null;
  descending: boolean;
  limit: string;
}

const EMPTY_BUILDER: BuilderState = {
  table: null,
  columns: [],
  filters: [],
  any: false,
  sort: null,
  descending: false,
  limit: "100",
};

const EMPTY_QUERY: QueryState = {
  sql: "",
  output: null,
  ranIn: null,
  error: null,
  running: false,
  building: true,
  builder: EMPTY_BUILDER,
  builderDatabase: null,
};

/** Select value for "nothing chosen" (an empty string would clear the select). */
const NONE = "__none__";

function sqlIdent(engine: DbEngine, name: string): string {
  return engine === "mysql" ? `\`${name.replace(/`/g, "``")}\`` : `"${name.replace(/"/g, '""')}"`;
}

/** A string literal. MySQL also reads backslashes as escapes, so they are doubled there. */
function sqlString(engine: DbEngine, value: string): string {
  const v = engine === "mysql" ? value.replace(/\\/g, "\\\\") : value;
  return `'${v.replace(/'/g, "''")}'`;
}

function filterSql(engine: DbEngine, f: BuilderFilter): string {
  const col = sqlIdent(engine, f.column);
  const str = (v: string) => sqlString(engine, v);
  // In a pattern, the text typed stands for itself: % and _ are not wildcards.
  const literal = f.value.replace(/[\\%_]/g, "\\$&");
  // Postgres: LIKE needs text, and ILIKE ignores case as MySQL's LIKE usually does.
  const like = (pattern: string) =>
    engine === "postgres" ? `${col}::text ILIKE ${str(pattern)}` : `${col} LIKE ${str(pattern)}`;
  switch (f.op) {
    case "eq":
      return `${col} = ${str(f.value)}`;
    case "ne":
      return `${col} <> ${str(f.value)}`;
    case "gt":
      return `${col} > ${str(f.value)}`;
    case "gte":
      return `${col} >= ${str(f.value)}`;
    case "lt":
      return `${col} < ${str(f.value)}`;
    case "lte":
      return `${col} <= ${str(f.value)}`;
    case "contains":
      return like(`%${literal}%`);
    case "starts":
      return like(`${literal}%`);
    case "ends":
      return like(`%${literal}`);
    case "in":
      return `${col} IN (${f.value
        .split(",")
        .map((v) => str(v.trim()))
        .join(", ")})`;
    case "null":
      return `${col} IS NULL`;
    case "notnull":
      return `${col} IS NOT NULL`;
  }
}

/** The statement the builder's choices stand for. */
function buildSql(engine: DbEngine, table: Pick<TableInfo, "schema" | "name">, b: BuilderState): string {
  const columns = b.columns.length ? b.columns.map((c) => sqlIdent(engine, c)).join(", ") : "*";
  const lines = [`SELECT ${columns}`, `FROM ${sqlName(engine, table)}`];
  const filters = b.filters.filter((f) => f.column).map((f) => filterSql(engine, f));
  filters.forEach((f, i) => lines.push(i === 0 ? `WHERE ${f}` : `  ${b.any ? "OR" : "AND"} ${f}`));
  if (b.sort) lines.push(`ORDER BY ${sqlIdent(engine, b.sort)}${b.descending ? " DESC" : ""}`);
  const limit = Number(b.limit);
  if (b.limit.trim() && Number.isInteger(limit) && limit > 0) lines.push(`LIMIT ${limit}`);
  return `${lines.join("\n")};`;
}

const builderLabel = "w-16 shrink-0 pt-1.5 text-xs text-muted-foreground";

/**
 * Builds a SELECT by picking a table, columns, filters, a sort and a limit.
 * Every change writes the statement through `onSql`; nothing else does, so
 * a query typed by hand is only replaced when the builder is used again.
 */
function QueryBuilder({
  connectionId,
  engine,
  database,
  tables,
  state,
  onState,
  onSql,
}: {
  connectionId: number;
  engine: DbEngine;
  database: string;
  tables: TableInfo[];
  state: BuilderState;
  onState: (state: BuilderState) => void;
  onSql: (sql: string) => void;
}) {
  const [columns, setColumns] = useState<ColumnInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const nextId = useRef(1);
  const table = tables.find((t) => tableKey(t) === state.table) ?? null;
  const label = (t: TableInfo) => (engine === "postgres" ? tableKey(t) : t.name);

  useEffect(() => {
    setColumns(null);
    setError(null);
    if (!table) return;
    let stale = false;
    dbTableColumns(connectionId, database, table.schema, table.name)
      .then((cols) => !stale && setColumns(cols))
      .catch((err) => !stale && setError(errorMessage(err)));
    return () => {
      stale = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectionId, database, state.table]);

  function change(patch: Partial<BuilderState>) {
    const next = { ...state, ...patch };
    onState(next);
    const target = tables.find((t) => tableKey(t) === next.table);
    if (target) onSql(buildSql(engine, target, next));
  }

  const setFilter = (id: number, patch: Partial<BuilderFilter>) =>
    change({ filters: state.filters.map((f) => (f.id === id ? { ...f, ...patch } : f)) });

  const columnSelect = (value: string | null, onChange: (column: string | null) => void, none: string) => (
    <Select value={value ?? NONE} onValueChange={(v) => v && onChange(v === NONE ? null : v)}>
      <SelectTrigger size="sm" className="w-44 font-mono text-xs">
        <SelectValue>{(v: string) => (v === NONE ? <span className="font-sans text-muted-foreground">{none}</span> : v)}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={NONE}>{none}</SelectItem>
        {(columns ?? []).map((c) => (
          <SelectItem key={c.name} value={c.name} className="font-mono text-xs">
            {c.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );

  return (
    <div className="space-y-2 rounded-md border bg-muted/20 p-3">
      <div className="flex gap-3">
        <span className={builderLabel}>Table</span>
        <Select
          value={state.table ?? NONE}
          onValueChange={(v) => v && v !== NONE && change({ ...EMPTY_BUILDER, limit: state.limit, table: v })}
        >
          <SelectTrigger size="sm" className="w-72 font-mono text-xs">
            <SelectValue>
              {(v: string) => {
                const t = tables.find((x) => tableKey(x) === v);
                return t ? label(t) : <span className="font-sans text-muted-foreground">Choose a table…</span>;
              }}
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            {tables.map((t) => (
              <SelectItem key={tableKey(t)} value={tableKey(t)} className="font-mono text-xs">
                {label(t)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {error && <p className="text-xs text-destructive">{error}</p>}

      {table && columns && (
        <>
          <div className="flex gap-3">
            <span className={builderLabel}>Columns</span>
            <div className="flex max-h-20 min-w-0 flex-1 flex-wrap gap-1 overflow-y-auto">
              <BuilderChip on={state.columns.length === 0} onClick={() => change({ columns: [] })}>
                all
              </BuilderChip>
              {columns.map((c) => {
                const on = state.columns.includes(c.name);
                return (
                  <BuilderChip
                    key={c.name}
                    on={on}
                    title={c.dataType}
                    onClick={() =>
                      change({
                        // Kept in the table's own order, whatever order they were clicked in.
                        columns: columns
                          .map((x) => x.name)
                          .filter((n) => (n === c.name ? !on : state.columns.includes(n))),
                      })
                    }
                  >
                    {c.name}
                  </BuilderChip>
                );
              })}
            </div>
          </div>

          <div className="flex gap-3">
            <span className={builderLabel}>Where</span>
            <div className="min-w-0 flex-1 space-y-1.5">
              {state.filters.map((f) => (
                <div key={f.id} className="flex flex-wrap items-center gap-1.5">
                  {columnSelect(f.column || null, (column) => setFilter(f.id, { column: column ?? "" }), "column…")}
                  <Select value={f.op} onValueChange={(v) => v && setFilter(f.id, { op: v as FilterOp })}>
                    <SelectTrigger size="sm" className="w-36 text-xs">
                      <SelectValue>{(v: FilterOp) => OP_LABEL[v]}</SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      {(Object.keys(OP_LABEL) as FilterOp[]).map((op) => (
                        <SelectItem key={op} value={op}>
                          {OP_LABEL[op]}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {f.op !== "null" && f.op !== "notnull" && (
                    <Input
                      value={f.value}
                      onChange={(e) => setFilter(f.id, { value: e.target.value })}
                      placeholder={f.op === "in" ? "a, b, c" : "value"}
                      aria-label="Filter value"
                      spellCheck={false}
                      autoCapitalize="off"
                      className="h-7 w-48 font-mono text-xs"
                    />
                  )}
                  <button
                    type="button"
                    onClick={() => change({ filters: state.filters.filter((x) => x.id !== f.id) })}
                    aria-label="Remove filter"
                    className="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-foreground/10 hover:text-foreground"
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
              ))}
              <div className="flex items-center gap-3">
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  onClick={() =>
                    change({ filters: [...state.filters, { id: nextId.current++, column: "", op: "eq", value: "" }] })
                  }
                >
                  <Plus /> Add filter
                </Button>
                {state.filters.length > 1 && (
                  <span className="flex items-center gap-1 text-xs text-muted-foreground">
                    Match
                    <BuilderChip on={!state.any} onClick={() => change({ any: false })}>
                      all
                    </BuilderChip>
                    <BuilderChip on={state.any} onClick={() => change({ any: true })}>
                      any
                    </BuilderChip>
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="flex gap-3">
            <span className={builderLabel}>Sort by</span>
            <div className="flex flex-wrap items-center gap-1.5">
              {columnSelect(state.sort, (sort) => change({ sort }), "nothing")}
              {state.sort && (
                <>
                  <BuilderChip on={!state.descending} onClick={() => change({ descending: false })}>
                    A → Z
                  </BuilderChip>
                  <BuilderChip on={state.descending} onClick={() => change({ descending: true })}>
                    Z → A
                  </BuilderChip>
                </>
              )}
              <span className="ml-4 text-xs text-muted-foreground">Limit</span>
              <Input
                value={state.limit}
                onChange={(e) => change({ limit: e.target.value.replace(/\D/g, "") })}
                inputMode="numeric"
                placeholder="none"
                aria-label="Row limit"
                className="h-7 w-20 font-mono text-xs"
              />
            </div>
          </div>
        </>
      )}
      {table && !columns && !error && <Skeleton className="h-16" />}
    </div>
  );
}

function BuilderChip({
  on,
  onClick,
  title,
  children,
}: {
  on: boolean;
  onClick: () => void;
  title?: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-pressed={on}
      className={cn(
        "rounded border px-1.5 py-0.5 font-mono text-[11px] leading-4",
        on
          ? "border-[#338ced]/60 bg-[#338ced]/15 text-foreground"
          : "text-muted-foreground hover:bg-muted hover:text-foreground",
      )}
    >
      {children}
    </button>
  );
}
