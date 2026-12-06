import { useCallback, useEffect, useMemo, useState, type ComponentType, type MouseEvent, type ReactElement } from "react";
import { toast } from "sonner";
import { ask } from "@tauri-apps/plugin-dialog";
import {
  Box,
  Boxes,
  ChevronLeft,
  ChevronRight,
  Database,
  EllipsisVertical,
  FileSliders,
  HardDrive,
  LayoutDashboard,
  Layers,
  ListChecks,
  LogOut,
  Network,
  Pencil,
  Plus,
  RefreshCw,
  ScrollText,
  Share2,
  SquarePlus,
  Trash2,
} from "lucide-react";
import type { Pod } from "kubernetes-types/core/v1";

import { NamespaceSwitcher } from "@/components/namespace-switcher";
import { SettingsMenu } from "@/components/settings-menu";
import { TabBar, type TabBarItem } from "@/components/tab-bar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { STATUS_COLORS } from "@/components/status";
import { useConnection, type ConnectionState } from "@/hooks/use-connection";
import { usePolling } from "@/hooks/use-polling";
import { TabActiveContext } from "@/hooks/use-tab-active";
import { listNamespaces, type ClusterInfo, type ResourceKind } from "@/lib/cluster";
import { useSettings } from "@/lib/settings";
import { errorMessage, setLastNamespace, type SshCredential } from "@/lib/credentials";
import {
  closeDatabase,
  dbLocation,
  deleteDbConnection,
  ENGINE_LABEL,
  listDbConnections,
  type DbConnection,
} from "@/lib/databases";
import type { PodRef } from "@/lib/pods";
import { cn } from "@/lib/utils";
import { LogsView } from "@/views/LogsView";
import { OverviewView } from "@/views/OverviewView";
import { PortMappingsView } from "@/views/PortMappingsView";
import { ResourceTabsView, type ResourceTab } from "@/views/ResourceTabsView";
import { ResourceView } from "@/views/ResourceView";
import { SecretsView } from "@/views/SecretsView";
import { DatabaseView } from "@/views/database/DatabaseView";
import { DbConnectionDialog } from "@/views/database/db-connection-dialog";
import { PodDetailView } from "@/views/pod/PodDetailView";
import { PodActions } from "@/views/pod/pod-actions";

type ViewId = "overview" | "logs" | "sets" | "networking" | "configuration" | "storage" | ResourceKind;

/** Pages that group several views as tabs; any other view is a single resource list. */
const RESOURCE_TABS: Partial<Record<ViewId, ResourceTab[]>> = {
  sets: [
    { kind: "statefulsets", label: "StatefulSets" },
    { kind: "daemonsets", label: "DaemonSets" },
    { kind: "replicasets", label: "ReplicaSets" },
  ],
  jobs: [
    { kind: "jobs", label: "Jobs" },
    { kind: "cronjobs", label: "CronJobs" },
  ],
  networking: [
    { kind: "services", label: "Services" },
    { kind: "ingresses", label: "Ingress" },
    { kind: "networkpolicies", label: "Network policies" },
    { kind: "endpointslices", label: "Endpoints" },
    { id: "portmappings", label: "Port mappings", render: (namespace) => <PortMappingsView namespace={namespace} /> },
  ],
  configuration: [
    { kind: "configmaps", label: "Config" },
    { id: "secrets", label: "Secrets", render: (namespace) => <SecretsView namespace={namespace} /> },
    { kind: "horizontalpodautoscalers", label: "Autoscalers" },
  ],
  storage: [
    { kind: "persistentvolumes", label: "Volumes" },
    { kind: "persistentvolumeclaims", label: "Claims" },
  ],
};

interface NavItem {
  id: ViewId;
  label: string;
  icon: ComponentType<{ className?: string }>;
}

const NAV: { section: string | null; items: NavItem[] }[] = [
  {
    section: null,
    items: [
      { id: "overview", label: "Overview", icon: LayoutDashboard },
      { id: "logs", label: "Logs", icon: ScrollText },
    ],
  },
  {
    section: "Workloads",
    items: [
      { id: "pods", label: "Pods", icon: Box },
      { id: "deployments", label: "Deployments", icon: Layers },
      { id: "sets", label: "Sets", icon: Boxes },
      { id: "jobs", label: "Jobs", icon: ListChecks },
    ],
  },
  {
    section: "Cluster",
    items: [
      { id: "networking", label: "Networking", icon: Share2 },
      { id: "configuration", label: "Configuration", icon: FileSliders },
      { id: "storage", label: "Storage", icon: HardDrive },
    ],
  },
];
const NAV_ITEMS = NAV.flatMap((g) => g.items);

const ALL = "__all__";
const SIDEBAR_KEY = "kubedash.sidebarCollapsed";

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------

type TabContent =
  | { kind: "view"; view: ViewId; pod?: PodRef }
  | { kind: "database"; connectionId: number };

interface Tab {
  id: string;
  content: TabContent;
}

let nextTabId = 0;
const newTab = (content: TabContent): Tab => ({ id: `tab-${++nextTabId}`, content });

/** ⌘/Ctrl-click or middle-click opens in a new tab. */
const wantsNewTab = (e: MouseEvent) => e.metaKey || e.ctrlKey || e.button === 1;

/** Wraps a sidebar control in a right-side tooltip while the sidebar is collapsed. */
function withTip(collapsed: boolean, label: string, element: ReactElement) {
  if (!collapsed) return element;
  return (
    <Tooltip>
      <TooltipTrigger render={element} />
      <TooltipContent side="right">{label}</TooltipContent>
    </Tooltip>
  );
}

const CONNECTION: Record<ConnectionState, { label: string; color: string }> = {
  connected: { label: "Connected", color: STATUS_COLORS.good },
  connecting: { label: "Connecting…", color: STATUS_COLORS.warning },
  lost: { label: "Connection lost", color: STATUS_COLORS.critical },
};

/** Coloured dot for the connection state; pulses while connecting. */
function ConnectionDot({ state }: { state: ConnectionState }) {
  return (
    <span
      className={cn("size-2 shrink-0 rounded-full", state === "connecting" && "animate-pulse")}
      style={{ backgroundColor: CONNECTION[state].color }}
    />
  );
}

interface DashboardPageProps {
  credential: SshCredential;
  cluster: ClusterInfo;
  onDisconnect: () => void;
}

export function DashboardPage({ credential, cluster, onDisconnect }: DashboardPageProps) {
  // Start in the namespace used last time with this connection.
  const [namespace, setNamespace] = useState<string>(credential.lastNamespace ?? ALL);
  const namespaces = usePolling(listNamespaces, [], 60_000);
  const connection = useConnection(credential.id);
  const ns = namespace === ALL ? undefined : namespace;

  function selectNamespace(next: string) {
    setNamespace(next);
    setLastNamespace(credential.id, next === ALL ? null : next).catch((err) =>
      toast.error("Could not remember the namespace", { description: errorMessage(err) }),
    );
  }

  // The saved namespace may have been deleted since: fall back to all.
  useEffect(() => {
    if (namespace !== ALL && namespaces.data && !namespaces.data.includes(namespace)) {
      toast.info(`Namespace "${namespace}" no longer exists. Showing all namespaces.`);
      selectNamespace(ALL);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [namespaces.data]);

  // --- Tabs ---------------------------------------------------------------
  const [tabs, setTabs] = useState<Tab[]>(() => [newTab({ kind: "view", view: "overview" })]);
  const [activeId, setActiveId] = useState(() => tabs[0].id);
  const active = tabs.find((t) => t.id === activeId) ?? tabs[0];

  /** Adds a tab right after the active one and switches to it. */
  const openTab = useCallback(
    (content: TabContent) => {
      const tab = newTab(content);
      setTabs((ts) => {
        const at = ts.findIndex((t) => t.id === activeId);
        return [...ts.slice(0, at + 1), tab, ...ts.slice(at + 1)];
      });
      setActiveId(tab.id);
    },
    [activeId],
  );

  /** Shows `content` in the active tab (a database tab is never replaced). */
  function navigate(content: TabContent, inNewTab = false) {
    if (inNewTab || active.content.kind === "database") {
      openTab(content);
      return;
    }
    setTabs((ts) => ts.map((t) => (t.id === active.id ? { ...t, content } : t)));
  }

  function closeTab(id: string) {
    const index = tabs.findIndex((t) => t.id === id);
    const closing = tabs[index];
    if (!closing) return;
    let rest = tabs.filter((t) => t.id !== id);
    if (rest.length === 0) rest = [newTab({ kind: "view", view: "overview" })];
    setTabs(rest);
    if (id === activeId) setActiveId((rest[index] ?? rest[index - 1] ?? rest[0]).id);
    // Last tab of a database: drop its session and tunnel.
    if (
      closing.content.kind === "database" &&
      !rest.some((t) => t.content.kind === "database" && t.content.connectionId === (closing.content as { connectionId: number }).connectionId)
    ) {
      closeDatabase(closing.content.connectionId).catch(() => {});
    }
  }

  // --- Databases ----------------------------------------------------------
  const [databases, setDatabases] = useState<DbConnection[]>([]);
  const [dbDialog, setDbDialog] = useState<{ open: boolean; existing: DbConnection | null }>({
    open: false,
    existing: null,
  });
  // Bumped when a connection is edited, to reconnect its open tab.
  const [revisions, setRevisions] = useState<Record<number, number>>({});

  const loadDatabases = useCallback(async () => {
    try {
      setDatabases(await listDbConnections(credential.id));
    } catch (err) {
      toast.error("Could not load databases", { description: errorMessage(err) });
    }
  }, [credential.id]);
  useEffect(() => {
    loadDatabases();
  }, [loadDatabases]);

  const openDbIds = useMemo(
    () => new Set(tabs.flatMap((t) => (t.content.kind === "database" ? [t.content.connectionId] : []))),
    [tabs],
  );

  function openDatabaseTab(c: DbConnection) {
    const existing = tabs.find((t) => t.content.kind === "database" && t.content.connectionId === c.id);
    if (existing) setActiveId(existing.id);
    else openTab({ kind: "database", connectionId: c.id });
  }

  async function removeDatabase(c: DbConnection) {
    const ok = await ask(`Delete the saved database "${c.name}"? Its password is removed from the Keychain.`, {
      title: "Delete database connection",
      kind: "warning",
      okLabel: "Delete",
    });
    if (!ok) return;
    try {
      await deleteDbConnection(c.id);
      tabs.filter((t) => t.content.kind === "database" && t.content.connectionId === c.id).forEach((t) => closeTab(t.id));
      toast.success(`Deleted ${c.name}`);
      loadDatabases();
    } catch (err) {
      toast.error("Could not delete", { description: errorMessage(err) });
    }
  }

  // --- Sidebar ------------------------------------------------------------
  const { showDatabases } = useSettings();
  // Collapsible; the choice is remembered across sessions.
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem(SIDEBAR_KEY) === "1");
  useEffect(() => localStorage.setItem(SIDEBAR_KEY, collapsed ? "1" : "0"), [collapsed]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "b") {
        e.preventDefault();
        setCollapsed((c) => !c);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // --- Rendering helpers --------------------------------------------------
  function tabItem(tab: Tab): TabBarItem {
    const c = tab.content;
    if (c.kind === "database") {
      const db = databases.find((d) => d.id === c.connectionId);
      return { id: tab.id, label: db?.name ?? "Database", icon: Database, title: db ? `${db.name} · ${dbLocation(db)}` : undefined };
    }
    if (c.pod) return { id: tab.id, label: c.pod.name, icon: Box, title: `${c.pod.namespace}/${c.pod.name}` };
    const nav = NAV_ITEMS.find((i) => i.id === c.view)!;
    return { id: tab.id, label: nav.label, icon: nav.icon };
  }

  const content = active.content;
  const activeView = content.kind === "view" ? content.view : null;
  const activeDb = content.kind === "database" ? databases.find((d) => d.id === content.connectionId) : undefined;

  /** Updates one tab's content in place. */
  function setTabContent(id: string, next: TabContent) {
    setTabs((ts) => ts.map((t) => (t.id === id ? { ...t, content: next } : t)));
  }

  function renderTab(tab: Tab, isActive: boolean) {
    const c = tab.content;
    if (c.kind === "database") {
      const db = databases.find((d) => d.id === c.connectionId);
      return db ? (
        <DatabaseView key={`${db.id}:${revisions[db.id] ?? 0}`} connection={db} />
      ) : (
        <p className="p-6 text-sm text-muted-foreground">This database connection no longer exists.</p>
      );
    }

    const setPod = (pod: PodRef | undefined) => setTabContent(tab.id, { kind: "view", view: c.view, pod });
    return (
      <>
        {/* The list stays mounted under an open pod, so "back" returns to the
            same scroll position, filter and sort. */}
        <div
          inert={!!c.pod}
          className={cn("flex min-h-0 flex-1 flex-col", c.pod && "invisible absolute inset-0")}
        >
          <TabActiveContext.Provider value={isActive && !c.pod}>
          <div key={c.view} className="flex-1 overflow-y-auto p-6">
            {c.view === "overview" ? (
              <OverviewView />
            ) : c.view === "logs" ? (
              <LogsView namespace={ns} />
            ) : RESOURCE_TABS[c.view] ? (
              <ResourceTabsView tabs={RESOURCE_TABS[c.view]!} namespace={ns} />
            ) : (
              <ResourceView
                kind={c.view as ResourceKind}
                namespace={ns}
                onSelect={
                  c.view === "pods"
                    ? (p) =>
                        p.metadata?.name && setPod({ namespace: p.metadata.namespace ?? "default", name: p.metadata.name })
                    : undefined
                }
                rowActions={c.view === "pods" ? (p) => <PodActions pod={p as Pod} variant="menu" /> : undefined}
              />
            )}
          </div>
          </TabActiveContext.Provider>
        </div>
        {c.pod && (
          <div className="flex-1 overflow-y-auto p-6">
            <PodDetailView podRef={c.pod} onBack={() => setPod(undefined)} onSwitch={setPod} />
          </div>
        )}
      </>
    );
  }

  return (
    <div className="flex h-screen bg-background text-foreground">
      {/* Sidebar + its edge toggle (outside the aside so it isn't clipped) */}
      <div className="group/sidebar relative flex shrink-0">
        <aside
          className={cn(
            "flex flex-col overflow-hidden border-r bg-muted/20 transition-[width] duration-200",
            collapsed ? "w-14" : "w-52",
          )}
        >
          {collapsed ? (
            <div className="flex flex-col items-center gap-2 p-4">
              {withTip(
                true,
                `${credential.name} · ${cluster.context ?? "default context"} · ${cluster.version}`,
                <span className="flex size-6 items-center justify-center">
                  <Network className="size-4 text-muted-foreground" />
                </span>,
              )}
              {withTip(
                true,
                connection.state === "lost" ? "Connection lost · click to reconnect" : CONNECTION[connection.state].label,
                <button
                  type="button"
                  aria-label={
                    connection.state === "lost" ? "Connection lost. Reconnect" : CONNECTION[connection.state].label
                  }
                  disabled={connection.state !== "lost"}
                  onClick={connection.reconnect}
                  className="flex size-6 items-center justify-center rounded-md enabled:hover:bg-muted"
                >
                  <ConnectionDot state={connection.state} />
                </button>,
              )}
            </div>
          ) : (
            <div className="space-y-1 p-4 pr-5">
              <div className="flex items-center gap-2">
                <Network className="size-4 shrink-0 text-muted-foreground" />
                <span className="truncate font-semibold" title={credential.name}>
                  {credential.name}
                </span>
              </div>
              <div className="truncate text-xs text-muted-foreground" title={cluster.server}>
                {cluster.context ?? "default context"}
              </div>
              <Badge variant="outline" className="font-mono text-[10px]">
                {cluster.version}
              </Badge>
              <div
                className="flex items-center gap-2 pt-1 text-xs"
                role="status"
                title={connection.error ?? undefined}
              >
                <ConnectionDot state={connection.state} />
                <span style={{ color: CONNECTION[connection.state].color }}>{CONNECTION[connection.state].label}</span>
              </div>
              {connection.state === "lost" && (
                <Button variant="outline" size="xs" className="mt-1 w-full" onClick={connection.reconnect}>
                  <RefreshCw /> Reconnect
                </Button>
              )}
            </div>
          )}

          <nav className="flex-1 space-y-4 overflow-x-hidden overflow-y-auto px-2 pb-4">
            {NAV.map((group) => (
              <div key={group.section ?? "main"} className="space-y-0.5">
                {group.section && <SectionTitle collapsed={collapsed} label={group.section} />}
                {group.items.map((item) => (
                  <SidebarItem
                    key={item.id}
                    collapsed={collapsed}
                    label={item.label}
                    icon={item.icon}
                    active={activeView === item.id}
                    onOpen={(e) => navigate({ kind: "view", view: item.id }, wantsNewTab(e))}
                    onOpenNewTab={() => openTab({ kind: "view", view: item.id })}
                  />
                ))}
              </div>
            ))}

            {showDatabases && (
            <div className="space-y-0.5">
              <SectionTitle
                collapsed={collapsed}
                label="Databases"
                action={
                  <button
                    type="button"
                    onClick={() => setDbDialog({ open: true, existing: null })}
                    className="flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                    aria-label="Add database"
                    title="Add database"
                  >
                    <Plus className="size-3.5" />
                  </button>
                }
              />
              {databases.map((db) => (
                <SidebarItem
                  key={db.id}
                  collapsed={collapsed}
                  label={db.name}
                  tooltip={`${db.name} · ${ENGINE_LABEL[db.engine]} · ${dbLocation(db)}`}
                  icon={Database}
                  active={activeDb?.id === db.id}
                  connected={openDbIds.has(db.id)}
                  onOpen={() => openDatabaseTab(db)}
                  menu={
                    <DropdownMenu>
                      <DropdownMenuTrigger
                        render={
                          <button
                            type="button"
                            aria-label={`Actions for ${db.name}`}
                            className="flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-background hover:text-foreground"
                          />
                        }
                      >
                        <EllipsisVertical className="size-3.5" />
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="start" side="right" className="w-44">
                        <DropdownMenuItem onClick={() => openDatabaseTab(db)}>
                          <Database /> Open
                        </DropdownMenuItem>
                        <DropdownMenuItem onClick={() => setDbDialog({ open: true, existing: db })}>
                          <Pencil /> Edit
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem variant="destructive" onClick={() => removeDatabase(db)}>
                          <Trash2 /> Delete
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  }
                />
              ))}
              {databases.length === 0 &&
                (collapsed ? (
                  withTip(
                    true,
                    "Add database",
                    <button
                      type="button"
                      aria-label="Add database"
                      onClick={() => setDbDialog({ open: true, existing: null })}
                      className="flex w-full justify-center rounded-md py-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                    >
                      <Plus className="size-4" />
                    </button>,
                  )
                ) : (
                  <button
                    type="button"
                    onClick={() => setDbDialog({ open: true, existing: null })}
                    className="w-full rounded-md border border-dashed px-2 py-2 text-left text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    Add a database on this host…
                  </button>
                ))}
            </div>
            )}
          </nav>

          <div className={cn("flex gap-1 border-t p-2", collapsed ? "flex-col items-center" : "items-center")}>
            <SettingsMenu />
            <Tooltip>
              <TooltipTrigger
                render={<Button variant="ghost" size="icon" onClick={onDisconnect} aria-label="Disconnect" />}
              >
                <LogOut />
              </TooltipTrigger>
              <TooltipContent side={collapsed ? "right" : "top"}>Disconnect</TooltipContent>
            </Tooltip>
          </div>
        </aside>

        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                onClick={() => setCollapsed((c) => !c)}
                aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
                className="absolute top-5 -right-3 z-30 flex size-6 items-center justify-center rounded-full border bg-background text-muted-foreground shadow-sm transition-colors hover:border-foreground/30 hover:text-foreground"
              />
            }
          >
            {collapsed ? <ChevronRight className="size-3.5" /> : <ChevronLeft className="size-3.5" />}
          </TooltipTrigger>
          <TooltipContent side="right">{collapsed ? "Expand sidebar" : "Collapse sidebar"} (⌘B)</TooltipContent>
        </Tooltip>
      </div>

      <main className="flex min-w-0 flex-1 flex-col">
        <TabBar
          tabs={tabs.map(tabItem)}
          activeId={active.id}
          onSelect={setActiveId}
          onClose={closeTab}
          onNew={() => openTab({ kind: "view", view: "overview" })}
          trailing={
            <NamespaceSwitcher
              value={ns ?? null}
              namespaces={namespaces.data}
              loading={namespaces.loading}
              onSelect={(n) => selectNamespace(n ?? ALL)}
            />
          }
        />

        {/* Every tab stays mounted so it resumes where it was left; only the
            active one is visible. Hidden tabs keep their layout (and so their
            scroll positions) and pause polling via TabActiveContext. */}
        <div className="relative min-h-0 flex-1">
          {tabs.map((tab) => {
            const isActive = tab.id === active.id;
            return (
              <div
                key={tab.id}
                role="tabpanel"
                aria-hidden={!isActive}
                inert={!isActive}
                className={cn("absolute inset-0 flex flex-col", !isActive && "invisible")}
              >
                <TabActiveContext.Provider value={isActive}>{renderTab(tab, isActive)}</TabActiveContext.Provider>
              </div>
            );
          })}
        </div>
      </main>

      <DbConnectionDialog
        open={dbDialog.open}
        onOpenChange={(open) => setDbDialog((d) => ({ ...d, open }))}
        credentialId={credential.id}
        sshHost={credential.host}
        existing={dbDialog.existing}
        onSaved={async (saved, connect) => {
          await loadDatabases();
          if (dbDialog.existing) setRevisions((r) => ({ ...r, [saved.id]: (r[saved.id] ?? 0) + 1 }));
          if (connect) openDatabaseTab(saved);
        }}
      />
    </div>
  );
}

function SectionTitle({
  collapsed,
  label,
  action,
}: {
  collapsed: boolean;
  label: string;
  action?: ReactElement;
}) {
  if (collapsed) return <div className="mx-2 mb-2 border-t" aria-label={label} />;
  return (
    <div className="flex items-center justify-between px-2 pb-1">
      <span className="text-xs font-medium tracking-wide whitespace-nowrap text-muted-foreground uppercase">{label}</span>
      {action}
    </div>
  );
}

/**
 * A sidebar entry. Click opens it in the current tab; ⌘/Ctrl-click,
 * middle-click or the hover button opens a new tab.
 */
function SidebarItem({
  collapsed,
  label,
  tooltip,
  icon: Icon,
  active,
  connected,
  onOpen,
  onOpenNewTab,
  menu,
}: {
  collapsed: boolean;
  label: string;
  tooltip?: string;
  icon: ComponentType<{ className?: string }>;
  active: boolean;
  /** Shows a dot (e.g. an open database session). */
  connected?: boolean;
  onOpen: (e: MouseEvent) => void;
  onOpenNewTab?: () => void;
  menu?: ReactElement;
}) {
  const button = (
    <button
      type="button"
      aria-label={label}
      onClick={onOpen}
      onMouseDown={(e) => e.button === 1 && e.preventDefault()}
      onAuxClick={(e) => e.button === 1 && onOpen(e)}
      className={cn(
        "relative flex w-full items-center gap-2 rounded-md py-1.5 text-sm whitespace-nowrap text-muted-foreground transition-colors hover:bg-muted hover:text-foreground",
        collapsed ? "justify-center px-0" : "pr-2 pl-2 group-hover/item:pr-12",
        active && "bg-muted font-medium text-foreground",
      )}
    >
      <span className="relative">
        <Icon className="size-4 shrink-0" />
        {connected && (
          <span
            className="absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full bg-[#0aac23] ring-2 ring-background"
            aria-label="connected"
          />
        )}
      </span>
      {!collapsed && <span className="min-w-0 truncate">{label}</span>}
    </button>
  );

  if (collapsed) return <div>{withTip(true, tooltip ?? label, button)}</div>;
  return (
    <div className="group/item relative" title={tooltip}>
      {button}
      <div className="absolute inset-y-0 right-1 flex items-center gap-0.5 opacity-0 group-hover/item:opacity-100 focus-within:opacity-100 has-[[aria-expanded=true]]:opacity-100">
        {onOpenNewTab && (
          <button
            type="button"
            onClick={onOpenNewTab}
            aria-label={`Open ${label} in a new tab`}
            title="Open in new tab (⌘-click)"
            className="flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-background hover:text-foreground"
          >
            <SquarePlus className="size-3.5" />
          </button>
        )}
        {menu}
      </div>
    </div>
  );
}
