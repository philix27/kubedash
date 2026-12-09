import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
} from "react";
import { toast } from "sonner";
import { ask } from "@tauri-apps/plugin-dialog";
import {
  Box,
  Boxes,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Columns2,
  Database,
  EllipsisVertical,
  FileSliders,
  HardDrive,
  LayoutDashboard,
  ListChecks,
  LogOut,
  Network,
  Pencil,
  Plus,
  RefreshCw,
  Rows2,
  ScrollText,
  Search,
  Share2,
  Square,
  SquarePlus,
  Trash2,
  X,
} from "lucide-react";
import type { Pod } from "kubernetes-types/core/v1";

import { NamespaceSwitcher } from "@/components/namespace-switcher";
import { SearchPalette, type ResourceHit, type SearchItem } from "@/components/search-palette";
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
import { listNamespaces, NAMESPACES_KEY, type ClusterInfo, type ResourceKind } from "@/lib/cluster";
import { deleteApiDoc, listApiDocs, type ApiDoc } from "@/lib/apidocs";
import { useSettings } from "@/lib/settings";
import { openWindow } from "@/lib/windows";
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
import { ResourceTabsView, type ResourceTab, type TabFocus } from "@/views/ResourceTabsView";
import { ResourceView } from "@/views/ResourceView";
import { SecretsView } from "@/views/SecretsView";
import { ApiDocView } from "@/views/apidocs/ApiDocView";
import { ApiDocDialog } from "@/views/apidocs/api-doc-dialog";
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
    { id: "secrets", label: "Secrets", render: (namespace, find) => <SecretsView namespace={namespace} find={find} /> },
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

/** The Pods page's tabs; its lists are built where the page is drawn. */
const POD_TABS = [
  { id: "pods", label: "Pods" },
  { id: "deployments", label: "Deployments" },
];

/** Every tab inside a page, for the search: "Networking › Services". */
const SUB_PAGES: { view: ViewId; sub: string; label: string }[] = [
  ...POD_TABS.map((t) => ({ view: "pods" as ViewId, sub: t.id, label: t.label })),
  ...Object.entries(RESOURCE_TABS).flatMap(([view, subs]) =>
    subs.map((t) => ({ view: view as ViewId, sub: "kind" in t ? t.kind : t.id, label: t.label })),
  ),
];

/** The page and tab that list a kind of resource. */
function pageOf(kind: ResourceKind): { view: ViewId; sub?: string } {
  const page = SUB_PAGES.find((p) => p.sub === kind);
  return page ? { view: page.view, sub: page.sub } : { view: kind };
}

let nextFocus = 0;

const ALL = "__all__";
const SIDEBAR_KEY = "kubedash.sidebarCollapsed";

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------

export type TabContent =
  | { kind: "view"; view: ViewId; pod?: PodRef; /** Set by the search: the tab to show, and its filter. */ focus?: TabFocus }
  | { kind: "database"; connectionId: number }
  | { kind: "apidoc"; docId: number };

/** The content area is one pane, or two side by side / stacked. */
type PaneId = "a" | "b";
type SplitDirection = "row" | "column";

interface Tab {
  id: string;
  content: TabContent;
  /** The pane whose tab bar holds this tab. */
  pane: PaneId;
}

/**
 * Tabs and how they are laid out. Tabs live in one flat list whatever pane
 * they are in, and are drawn in one container positioned over their pane, so
 * splitting, unsplitting or resizing never remounts a tab's content.
 */
interface Layout {
  tabs: Tab[];
  /** Panes on screen, first one left / top. One entry when not split. */
  panes: PaneId[];
  /** Selected tab of each pane. */
  active: Partial<Record<PaneId, string>>;
  /** The pane the sidebar acts on. */
  focused: PaneId;
  direction: SplitDirection;
  /** Share of the space the first pane takes when split. */
  ratio: number;
}

const MIN_RATIO = 0.2;
const TAB_BAR_HEIGHT = "2.5rem";

let nextTabId = 0;
/** Tabs are numbered as they open; panels are drawn in that order whatever the bar's order. */
const tabSeq = (t: Tab) => Number(t.id.slice(4));
const newTab = (content: TabContent, pane: PaneId): Tab => ({ id: `tab-${++nextTabId}`, content, pane });

const paneTabs = (l: Layout, pane: PaneId) => l.tabs.filter((t) => t.pane === pane);
const activeTab = (l: Layout, pane: PaneId) =>
  l.tabs.find((t) => t.pane === pane && t.id === l.active[pane]) ?? paneTabs(l, pane)[0];

/** Where a pane sits in the content area, as CSS percentages. */
function paneRect(l: Layout, pane: PaneId): { left: number; top: number; width: number; height: number } {
  if (l.panes.length < 2) return { left: 0, top: 0, width: 100, height: 100 };
  const first = l.panes[0] === pane;
  const start = first ? 0 : l.ratio * 100;
  const size = first ? l.ratio * 100 : (1 - l.ratio) * 100;
  return l.direction === "row"
    ? { left: start, top: 0, width: size, height: 100 }
    : { left: 0, top: start, width: 100, height: size };
}

/**
 * Splits the content area in two. Clicking splits side by side (or goes back
 * to one pane when already split); hovering offers the other arrangements.
 */
function SplitButton({
  isSplit,
  direction,
  onSplit,
  onUnsplit,
}: {
  isSplit: boolean;
  direction: SplitDirection;
  onSplit: (direction: SplitDirection) => void;
  onUnsplit: () => void;
}) {
  const option = (label: string, Icon: ComponentType<{ className?: string }>, selected: boolean, onClick: () => void) => (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={selected}
      onClick={(e) => {
        onClick();
        // Let go of focus so the menu closes once the pointer leaves.
        e.currentTarget.blur();
      }}
      className={cn(
        "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs whitespace-nowrap hover:bg-muted",
        selected && "bg-muted font-medium",
      )}
    >
      <Icon className="size-3.5 shrink-0" />
      {label}
    </button>
  );
  return (
    <div className="group/split relative mb-1">
      <button
        type="button"
        onClick={() => (isSplit ? onUnsplit() : onSplit("row"))}
        aria-label={isSplit ? "Back to a single view" : "Split the view"}
        aria-pressed={isSplit}
        className={cn(
          "flex size-7 items-center justify-center rounded-md border bg-background text-muted-foreground hover:bg-muted hover:text-foreground",
          isSplit && "text-foreground",
        )}
      >
        {isSplit && direction === "column" ? <Rows2 className="size-3.5" /> : <Columns2 className="size-3.5" />}
      </button>
      {/* Shown on hover and while focus is inside; pt-1 bridges the gap so the pointer can reach it. */}
      <div
        role="menu"
        aria-label="Split the view"
        className="invisible absolute top-full right-0 z-40 pt-1 opacity-0 transition-opacity group-focus-within/split:visible group-focus-within/split:opacity-100 group-hover/split:visible group-hover/split:opacity-100"
      >
        <div className="rounded-lg border bg-popover p-1 text-popover-foreground shadow-lg">
          {option("Split left / right", Columns2, isSplit && direction === "row", () => onSplit("row"))}
          {option("Split up / down", Rows2, isSplit && direction === "column", () => onSplit("column"))}
          {option("Single view", Square, !isSplit, onUnsplit)}
        </div>
      </div>
    </div>
  );
}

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
  /**
   * Set in a window opened from a tab: the tab and namespace to start on.
   * Such a window shares the main window's connection and does not own it.
   */
  opened?: WindowStart;
}

/** What a window opened from a tab starts on. */
export interface WindowStart {
  content: TabContent;
  /** Null: all namespaces. */
  namespace: string | null;
}

export function DashboardPage({ credential, cluster, onDisconnect, opened }: DashboardPageProps) {
  // Start in the namespace used last time with this connection.
  const [namespace, setNamespace] = useState<string>(
    opened ? (opened.namespace ?? ALL) : (credential.lastNamespace ?? ALL),
  );
  const namespaces = usePolling(listNamespaces, [], 60_000, NAMESPACES_KEY);
  const connection = useConnection(credential.id);
  const ns = namespace === ALL ? undefined : namespace;

  function selectNamespace(next: string) {
    setNamespace(next);
    // Only the main window's choice is the one to come back to next time.
    if (opened) return;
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

  // --- Tabs and panes -----------------------------------------------------
  const [layout, setLayout] = useState<Layout>(() => {
    const first = newTab(opened?.content ?? { kind: "view", view: "overview" }, "a");
    return { tabs: [first], panes: ["a"], active: { a: first.id }, focused: "a", direction: "row", ratio: 0.5 };
  });
  const { tabs } = layout;
  const panels = useMemo(() => [...tabs].sort((a, b) => tabSeq(a) - tabSeq(b)), [tabs]);
  const isSplit = layout.panes.length > 1;
  const focused = layout.panes.includes(layout.focused) ? layout.focused : layout.panes[0];
  /** The tab the sidebar reflects and acts on: the focused pane's selected one. */
  const active = activeTab(layout, focused);

  const focusPane = (pane: PaneId) => setLayout((l) => (l.focused === pane ? l : { ...l, focused: pane }));
  const selectTab = (pane: PaneId, id: string) =>
    setLayout((l) => ({ ...l, focused: pane, active: { ...l.active, [pane]: id } }));

  /** Adds a tab right after the pane's selected one and switches to it. */
  const openTab = useCallback((content: TabContent, inPane?: PaneId) => {
    setLayout((l) => {
      const pane = inPane ?? (l.panes.includes(l.focused) ? l.focused : l.panes[0]);
      const tab = newTab(content, pane);
      const at = l.tabs.findIndex((t) => t.id === activeTab(l, pane)?.id);
      return {
        ...l,
        tabs: [...l.tabs.slice(0, at + 1), tab, ...l.tabs.slice(at + 1)],
        active: { ...l.active, [pane]: tab.id },
        focused: pane,
      };
    });
  }, []);

  /** Shows `content` in the active tab (a database or API doc tab is never replaced). */
  function navigate(content: TabContent, inNewTab = false) {
    if (inNewTab || active.content.kind !== "view") {
      openTab(content);
      return;
    }
    setLayout((l) => ({ ...l, tabs: l.tabs.map((t) => (t.id === active.id ? { ...t, content } : t)) }));
  }

  function closeTab(id: string) {
    const closing = tabs.find((t) => t.id === id);
    if (!closing) return;
    setLayout((l) => {
      const pane = closing.pane;
      const mine = paneTabs(l, pane);
      const index = mine.findIndex((t) => t.id === id);
      if (index === -1) return l;
      const rest = l.tabs.filter((t) => t.id !== id);
      if (mine.length > 1) {
        const next = l.active[pane] === id ? (mine[index + 1] ?? mine[index - 1]).id : l.active[pane];
        return { ...l, tabs: rest, active: { ...l.active, [pane]: next } };
      }
      // The pane's last tab: a split pane goes away, a lone pane starts over.
      if (l.panes.length > 1) {
        const other = l.panes.find((p) => p !== pane)!;
        return { ...l, tabs: rest, panes: [other], focused: other };
      }
      const fresh = newTab({ kind: "view", view: "overview" }, pane);
      return { ...l, tabs: [fresh], active: { ...l.active, [pane]: fresh.id } };
    });
    // Last tab of a database: drop its session and tunnel.
    const content = closing.content;
    if (
      content.kind === "database" &&
      !tabs.some((t) => t.id !== id && t.content.kind === "database" && t.content.connectionId === content.connectionId)
    ) {
      closeDatabase(content.connectionId).catch(() => {});
    }
  }

  /** Moves a tab to `index` among the tabs of its pane. */
  function reorderTab(id: string, index: number) {
    setLayout((l) => {
      const tab = l.tabs.find((t) => t.id === id);
      if (!tab) return l;
      const mine = paneTabs(l, tab.pane);
      const from = mine.indexOf(tab);
      if (from === index || index < 0 || index >= mine.length) return l;
      const next = [...mine];
      next.splice(from, 1);
      next.splice(index, 0, tab);
      // The pane's tabs keep the slots they had in the flat list.
      let i = 0;
      return { ...l, tabs: l.tabs.map((t) => (t.pane === tab.pane ? next[i++] : t)) };
    });
  }

  /** Splits the content area, or turns an existing split the other way. */
  function split(direction: SplitDirection) {
    setLayout((l) => {
      if (l.panes.length > 1) return { ...l, direction };
      const from = l.panes[0];
      const pane: PaneId = from === "a" ? "b" : "a";
      // The new pane starts on what is open now, so the two can be compared.
      // A database or API doc is open in one tab only, so that starts on the overview.
      const current = activeTab(l, from).content;
      const tab = newTab(current.kind === "view" ? { ...current } : { kind: "view", view: "overview" }, pane);
      return {
        ...l,
        tabs: [...l.tabs, tab],
        panes: [from, pane],
        active: { ...l.active, [pane]: tab.id },
        focused: pane,
        direction,
        ratio: 0.5,
      };
    });
  }

  /** Back to one pane, keeping every tab. */
  function unsplit() {
    setLayout((l) => {
      if (l.panes.length < 2) return l;
      const [keep, drop] = l.panes;
      const selected = activeTab(l, l.panes.includes(l.focused) ? l.focused : keep).id;
      return {
        ...l,
        tabs: [...paneTabs(l, keep), ...paneTabs(l, drop).map((t) => ({ ...t, pane: keep }))],
        panes: [keep],
        active: { ...l.active, [keep]: selected },
        focused: keep,
      };
    });
  }

  // Dragging the divider between two panes.
  const paneArea = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);
  function dragDivider(e: ReactPointerEvent<HTMLDivElement>) {
    const area = paneArea.current?.getBoundingClientRect();
    if (!area) return;
    const share =
      layout.direction === "row" ? (e.clientX - area.left) / area.width : (e.clientY - area.top) / area.height;
    const ratio = Math.min(1 - MIN_RATIO, Math.max(MIN_RATIO, share));
    setLayout((l) => (l.ratio === ratio ? l : { ...l, ratio }));
  }

  // --- Databases ----------------------------------------------------------
  const [databases, setDatabases] = useState<DbConnection[]>([]);
  const [dbDialog, setDbDialog] = useState<{ open: boolean; existing: DbConnection | null }>({
    open: false,
    existing: null,
  });
  // Bumped when a connection is edited, to reconnect its open tab.
  const [revisions, setRevisions] = useState<Record<number, number>>({});
  // Bumped by "Reconnect": the open tab connects again and keeps its state.
  const [reconnects, setReconnects] = useState<Record<number, number>>({});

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
    if (existing) selectTab(existing.pane, existing.id);
    else openTab({ kind: "database", connectionId: c.id });
  }

  /** Drops the database's session and tunnel and connects again. */
  async function reconnectDatabase(c: DbConnection) {
    try {
      await closeDatabase(c.id);
    } catch (err) {
      toast.error(`Could not reconnect ${c.name}`, { description: errorMessage(err) });
      return;
    }
    // An open tab connects again in place; otherwise opening one connects.
    if (openDbIds.has(c.id)) setReconnects((r) => ({ ...r, [c.id]: (r[c.id] ?? 0) + 1 }));
    openDatabaseTab(c);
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

  // --- API docs -----------------------------------------------------------
  const [apiDocs, setApiDocs] = useState<ApiDoc[]>([]);
  const [apiDocDialog, setApiDocDialog] = useState<{ open: boolean; existing: ApiDoc | null }>({
    open: false,
    existing: null,
  });
  // Bumped when a doc is edited, to reload its open tab.
  const [docRevisions, setDocRevisions] = useState<Record<number, number>>({});

  const loadApiDocs = useCallback(async () => {
    try {
      setApiDocs(await listApiDocs(credential.id));
    } catch (err) {
      toast.error("Could not load API docs", { description: errorMessage(err) });
    }
  }, [credential.id]);
  useEffect(() => {
    loadApiDocs();
  }, [loadApiDocs]);

  function openApiDocTab(d: ApiDoc) {
    const existing = tabs.find((t) => t.content.kind === "apidoc" && t.content.docId === d.id);
    if (existing) selectTab(existing.pane, existing.id);
    else openTab({ kind: "apidoc", docId: d.id });
  }

  async function removeApiDoc(d: ApiDoc) {
    const ok = await ask(`Delete the API doc "${d.name}"? Its environments are removed from the Keychain.`, {
      title: "Delete API doc",
      kind: "warning",
      okLabel: "Delete",
    });
    if (!ok) return;
    try {
      await deleteApiDoc(d.id);
      tabs.filter((t) => t.content.kind === "apidoc" && t.content.docId === d.id).forEach((t) => closeTab(t.id));
      toast.success(`Deleted ${d.name}`);
      loadApiDocs();
    } catch (err) {
      toast.error("Could not delete", { description: errorMessage(err) });
    }
  }

  // --- Sidebar ------------------------------------------------------------
  const { showDatabases } = useSettings();
  // Collapsible; the choice is remembered across sessions.
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem(SIDEBAR_KEY) === "1");
  useEffect(() => localStorage.setItem(SIDEBAR_KEY, collapsed ? "1" : "0"), [collapsed]);

  // --- Search and settings ------------------------------------------------
  const [searchOpen, setSearchOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);

  // --- Shortcuts (⌘ on macOS, Ctrl elsewhere) -----------------------------
  const shortcuts: Record<string, () => void> = {
    k: () => setSettingsOpen((o) => !o),
    "shift+k": () => setSearchOpen((o) => !o),
    b: () => setCollapsed((c) => !c),
    l: () => navigate({ kind: "view", view: "logs" }),
    p: () => navigate({ kind: "view", view: "pods" }),
  };
  // The listener is added once; it runs the handlers of the latest render.
  const shortcutsRef = useRef(shortcuts);
  shortcutsRef.current = shortcuts;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.repeat) return;
      const run = shortcutsRef.current[`${e.shiftKey ? "shift+" : ""}${e.key.toLowerCase()}`];
      if (!run) return;
      // Also keeps the webview from acting on the key (⌘P would print).
      e.preventDefault();
      run();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  function openResource(hit: ResourceHit, inNewTab: boolean) {
    if (hit.kind === "pods") {
      navigate({ kind: "view", view: "pods", pod: { namespace: hit.namespace ?? "default", name: hit.name } }, inNewTab);
      return;
    }
    // The list it is in, filtered to its name.
    const { view, sub } = pageOf(hit.kind);
    navigate({ kind: "view", view, focus: { sub, query: hit.name, n: ++nextFocus } }, inNewTab);
  }

  // --- Rendering helpers --------------------------------------------------
  function tabItem(tab: Tab): TabBarItem {
    const c = tab.content;
    if (c.kind === "database") {
      const db = databases.find((d) => d.id === c.connectionId);
      return { id: tab.id, label: db?.name ?? "Database", icon: Database, title: db ? `${db.name} · ${dbLocation(db)}` : undefined };
    }
    if (c.kind === "apidoc") {
      const d = apiDocs.find((x) => x.id === c.docId);
      return { id: tab.id, label: d?.name ?? "API doc", icon: BookOpen, title: d?.sourceUrl ?? d?.name };
    }
    if (c.pod) return { id: tab.id, label: c.pod.name, icon: Box, title: `${c.pod.namespace}/${c.pod.name}` };
    const nav = NAV_ITEMS.find((i) => i.id === c.view)!;
    return { id: tab.id, label: nav.label, icon: nav.icon };
  }

  // What the search offers besides cluster resources. Built only while it is open.
  const searchItems: SearchItem[] = !searchOpen
    ? []
    : [
        ...tabs.map((tab): SearchItem => {
          const item = tabItem(tab);
          return {
            id: `tab:${tab.id}`,
            group: "Open tabs",
            label: item.label,
            detail: isSplit ? (layout.panes[0] === tab.pane ? "first pane" : "second pane") : undefined,
            icon: item.icon,
            onSelect: () => selectTab(tab.pane, tab.id),
          };
        }),
        ...NAV_ITEMS.map((nav): SearchItem => ({
          id: `page:${nav.id}`,
          group: "Pages",
          label: nav.label,
          icon: nav.icon,
          onSelect: (inNewTab) => navigate({ kind: "view", view: nav.id }, inNewTab),
        })),
        ...SUB_PAGES.map((page): SearchItem => {
          const nav = NAV_ITEMS.find((i) => i.id === page.view)!;
          return {
            id: `page:${page.view}:${page.sub}`,
            group: "Pages",
            label: page.label,
            detail: nav.label,
            icon: nav.icon,
            onSelect: (inNewTab) =>
              navigate({ kind: "view", view: page.view, focus: { sub: page.sub, n: ++nextFocus } }, inNewTab),
          };
        }),
        ...(showDatabases ? databases : []).map((db): SearchItem => ({
          id: `db:${db.id}`,
          group: "Databases",
          label: db.name,
          detail: `${ENGINE_LABEL[db.engine]} · ${dbLocation(db)}`,
          icon: Database,
          onSelect: () => openDatabaseTab(db),
        })),
        ...apiDocs.map((d): SearchItem => ({
          id: `doc:${d.id}`,
          group: "API docs",
          label: d.name,
          detail: d.sourceUrl ?? undefined,
          icon: BookOpen,
          onSelect: () => openApiDocTab(d),
        })),
      ];

  const content = active.content;
  const activeView = content.kind === "view" ? content.view : null;
  const activeDb = content.kind === "database" ? databases.find((d) => d.id === content.connectionId) : undefined;

  const activeDocId = content.kind === "apidoc" ? content.docId : null;

  function openInWindow(id: string) {
    const tab = tabs.find((t) => t.id === id);
    if (!tab) return;
    const start: WindowStart = { content: tab.content, namespace: ns ?? null };
    openWindow(tabItem(tab).label, start).catch((err) =>
      toast.error("Could not open a new window", { description: errorMessage(err) }),
    );
  }

  /** Updates one tab's content in place. */
  function setTabContent(id: string, next: TabContent) {
    setLayout((l) => ({ ...l, tabs: l.tabs.map((t) => (t.id === id ? { ...t, content: next } : t)) }));
  }

  function renderTab(tab: Tab, isActive: boolean) {
    const c = tab.content;
    if (c.kind === "database") {
      const db = databases.find((d) => d.id === c.connectionId);
      return db ? (
        <DatabaseView key={`${db.id}:${revisions[db.id] ?? 0}`} connection={db} reconnect={reconnects[db.id] ?? 0} />
      ) : (
        <p className="p-6 text-sm text-muted-foreground">This database connection no longer exists.</p>
      );
    }
    if (c.kind === "apidoc") {
      const d = apiDocs.find((x) => x.id === c.docId);
      return d ? (
        <ApiDocView key={`${d.id}:${docRevisions[d.id] ?? 0}`} doc={d} />
      ) : (
        <p className="p-6 text-sm text-muted-foreground">This API doc no longer exists.</p>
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
            ) : c.view === "pods" ? (
              // Built here, not in RESOURCE_TABS: a pod row opens in this tab.
              <ResourceTabsView
                namespace={ns}
                focus={c.focus}
                tabs={[
                  {
                    ...POD_TABS[0],
                    render: (namespace) => (
                      <ResourceView
                        kind="pods"
                        namespace={namespace}
                        onSelect={(p) =>
                          p.metadata?.name && setPod({ namespace: p.metadata.namespace ?? "default", name: p.metadata.name })
                        }
                        rowActions={(p) => <PodActions pod={p as Pod} variant="menu" />}
                      />
                    ),
                  },
                  { kind: "deployments", label: "Deployments" },
                ]}
              />
            ) : RESOURCE_TABS[c.view] ? (
              <ResourceTabsView tabs={RESOURCE_TABS[c.view]!} namespace={ns} focus={c.focus} />
            ) : (
              <ResourceView
                kind={c.view as ResourceKind}
                namespace={ns}
                find={c.focus?.query !== undefined ? { query: c.focus.query, n: c.focus.n } : undefined}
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
                        <DropdownMenuItem onClick={() => reconnectDatabase(db)}>
                          <RefreshCw /> Reconnect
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
            <div className="space-y-0.5">
              <SectionTitle
                collapsed={collapsed}
                label="API Docs"
                action={
                  <button
                    type="button"
                    onClick={() => setApiDocDialog({ open: true, existing: null })}
                    className="flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                    aria-label="Add API doc"
                    title="Add API doc"
                  >
                    <Plus className="size-3.5" />
                  </button>
                }
              />
              {apiDocs.map((d) => (
                <SidebarItem
                  key={d.id}
                  collapsed={collapsed}
                  label={d.name}
                  tooltip={d.sourceUrl ? `${d.name} · ${d.sourceUrl}` : d.name}
                  icon={BookOpen}
                  active={activeDocId === d.id}
                  onOpen={() => openApiDocTab(d)}
                  menu={
                    <DropdownMenu>
                      <DropdownMenuTrigger
                        render={
                          <button
                            type="button"
                            aria-label={`Actions for ${d.name}`}
                            className="flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-background hover:text-foreground"
                          />
                        }
                      >
                        <EllipsisVertical className="size-3.5" />
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="start" side="right" className="w-44">
                        <DropdownMenuItem onClick={() => openApiDocTab(d)}>
                          <BookOpen /> Open
                        </DropdownMenuItem>
                        <DropdownMenuItem onClick={() => setApiDocDialog({ open: true, existing: d })}>
                          <Pencil /> Edit
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem variant="destructive" onClick={() => removeApiDoc(d)}>
                          <Trash2 /> Delete
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  }
                />
              ))}
              {apiDocs.length === 0 &&
                (collapsed ? (
                  withTip(
                    true,
                    "Add API doc",
                    <button
                      type="button"
                      aria-label="Add API doc"
                      onClick={() => setApiDocDialog({ open: true, existing: null })}
                      className="flex w-full justify-center rounded-md py-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                    >
                      <Plus className="size-4" />
                    </button>,
                  )
                ) : (
                  <button
                    type="button"
                    onClick={() => setApiDocDialog({ open: true, existing: null })}
                    className="w-full rounded-md border border-dashed px-2 py-2 text-left text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    Add a Swagger / OpenAPI doc…
                  </button>
                ))}
            </div>
          </nav>

          <div className={cn("flex gap-1 border-t p-2", collapsed ? "flex-col items-center" : "items-center")}>
            <SettingsMenu open={settingsOpen} onOpenChange={setSettingsOpen} tooltipSide={collapsed ? "right" : "top"} />
            <Tooltip>
              <TooltipTrigger
                render={<Button variant="ghost" size="icon" onClick={() => setSearchOpen(true)} aria-label="Search" />}
              >
                <Search />
              </TooltipTrigger>
              <TooltipContent side={collapsed ? "right" : "top"}>Search (⌘⇧K)</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={onDisconnect}
                    aria-label={opened ? "Close window" : "Disconnect"}
                  />
                }
              >
                {opened ? <X /> : <LogOut />}
              </TooltipTrigger>
              <TooltipContent side={collapsed ? "right" : "top"}>{opened ? "Close window" : "Disconnect"}</TooltipContent>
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
        <div ref={paneArea} className={cn("relative min-h-0 flex-1", dragging && "select-none")}>
          {/* One tab bar per pane, laid over the top of its pane. */}
          {layout.panes.map((pane, index) => {
            const rect = paneRect(layout, pane);
            // The namespace and split controls sit at the top right of the window.
            const topRight = !isSplit || (layout.direction === "row" ? index === 1 : index === 0);
            return (
              <div
                key={pane}
                // Above the tab panels, so the split menu can drop over them.
                className={cn("absolute z-30", isSplit && index === 1 && (layout.direction === "row" ? "border-l" : "border-t"))}
                style={{ left: `${rect.left}%`, top: `${rect.top}%`, width: `${rect.width}%`, height: TAB_BAR_HEIGHT }}
                onPointerDownCapture={() => focusPane(pane)}
              >
                <TabBar
                  tabs={paneTabs(layout, pane).map(tabItem)}
                  activeId={activeTab(layout, pane).id}
                  dimmed={isSplit && pane !== focused}
                  onSelect={(id) => selectTab(pane, id)}
                  onClose={closeTab}
                  onNew={() => openTab({ kind: "view", view: "overview" }, pane)}
                  onOpenInWindow={openInWindow}
                  onReorder={reorderTab}
                  trailing={
                    topRight && (
                      <>
                        <SplitButton isSplit={isSplit} direction={layout.direction} onSplit={split} onUnsplit={unsplit} />
                        <NamespaceSwitcher
                          value={ns ?? null}
                          namespaces={namespaces.data}
                          loading={namespaces.loading}
                          onSelect={(n) => selectNamespace(n ?? ALL)}
                        />
                      </>
                    )
                  }
                />
              </div>
            );
          })}

          {/* Every tab stays mounted so it resumes where it was left; only each
              pane's selected one is visible. Hidden tabs keep their layout (and
              so their scroll positions) and pause polling via TabActiveContext.
              Tabs are positioned over their pane instead of nested in it, so
              changing the split never remounts them; and drawn in the order
              they were opened, so reordering the bar never moves a panel in
              the page (which would reset its scroll positions). */}
          {panels.map((tab) => {
            const isActive = activeTab(layout, tab.pane).id === tab.id;
            const rect = paneRect(layout, tab.pane);
            const second = isSplit && layout.panes[1] === tab.pane;
            return (
              <div
                key={tab.id}
                role="tabpanel"
                aria-hidden={!isActive}
                inert={!isActive}
                className={cn(
                  "absolute flex flex-col",
                  !isActive && "invisible",
                  second && layout.direction === "row" && "border-l",
                  // While the divider moves, the pointer must not land in a pane.
                  dragging && "pointer-events-none",
                )}
                style={{
                  left: `${rect.left}%`,
                  width: `${rect.width}%`,
                  top: `calc(${rect.top}% + ${TAB_BAR_HEIGHT})`,
                  height: `calc(${rect.height}% - ${TAB_BAR_HEIGHT})`,
                }}
                onPointerDownCapture={() => focusPane(tab.pane)}
              >
                <TabActiveContext.Provider value={isActive}>{renderTab(tab, isActive)}</TabActiveContext.Provider>
              </div>
            );
          })}

          {isSplit && (
            <div
              role="separator"
              aria-orientation={layout.direction === "row" ? "vertical" : "horizontal"}
              aria-label="Resize panes"
              title="Drag to resize. Double-click to make both panes equal."
              className={cn(
                "group/divider absolute z-20 touch-none",
                layout.direction === "row"
                  ? "top-0 h-full w-2 -translate-x-1/2 cursor-col-resize"
                  : "left-0 h-2 w-full -translate-y-1/2 cursor-row-resize",
              )}
              style={layout.direction === "row" ? { left: `${layout.ratio * 100}%` } : { top: `${layout.ratio * 100}%` }}
              onPointerDown={(e) => {
                e.preventDefault();
                e.currentTarget.setPointerCapture(e.pointerId);
                setDragging(true);
              }}
              onPointerMove={(e) => dragging && dragDivider(e)}
              onPointerUp={() => setDragging(false)}
              onPointerCancel={() => setDragging(false)}
              onDoubleClick={() => setLayout((l) => ({ ...l, ratio: 0.5 }))}
            >
              <span
                className={cn(
                  "absolute bg-[#338ced] opacity-0 transition-opacity group-hover/divider:opacity-100",
                  dragging && "opacity-100",
                  layout.direction === "row" ? "inset-y-0 left-1/2 w-0.5 -translate-x-1/2" : "inset-x-0 top-1/2 h-0.5 -translate-y-1/2",
                )}
              />
            </div>
          )}
        </div>
      </main>

      <SearchPalette
        open={searchOpen}
        onOpenChange={setSearchOpen}
        items={searchItems}
        namespace={ns}
        resourceIcon={Box}
        onOpenResource={openResource}
      />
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
      <ApiDocDialog
        open={apiDocDialog.open}
        onOpenChange={(open) => setApiDocDialog((d) => ({ ...d, open }))}
        credentialId={credential.id}
        existing={apiDocDialog.existing}
        onSaved={async (saved) => {
          await loadApiDocs();
          if (apiDocDialog.existing) setDocRevisions((r) => ({ ...r, [saved.id]: (r[saved.id] ?? 0) + 1 }));
          else openTab({ kind: "apidoc", docId: saved.id });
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
