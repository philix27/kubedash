import { useState, type ComponentType } from "react";
import {
  ArrowLeftRight,
  Box,
  Boxes,
  CalendarClock,
  Copy,
  Globe,
  LayoutDashboard,
  Layers,
  ListChecks,
  LogOut,
  Network,
  Server,
  Shield,
  Share2,
  Split,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { usePolling } from "@/hooks/use-polling";
import { listNamespaces, type ClusterInfo, type ResourceKind } from "@/lib/cluster";
import type { SshCredential } from "@/lib/credentials";
import { cn } from "@/lib/utils";
import { OverviewView } from "@/views/OverviewView";
import { PortMappingsView } from "@/views/PortMappingsView";
import { ResourceView } from "@/views/ResourceView";

type ViewId = "overview" | "portmappings" | ResourceKind;

interface NavItem {
  id: ViewId;
  label: string;
  icon: ComponentType<{ className?: string }>;
}

const NAV: { section: string | null; items: NavItem[] }[] = [
  { section: null, items: [{ id: "overview", label: "Overview", icon: LayoutDashboard }] },
  {
    section: "Workloads",
    items: [
      { id: "pods", label: "Pods", icon: Box },
      { id: "deployments", label: "Deployments", icon: Layers },
      { id: "statefulsets", label: "StatefulSets", icon: Boxes },
      { id: "daemonsets", label: "DaemonSets", icon: Server },
      { id: "replicasets", label: "ReplicaSets", icon: Copy },
      { id: "jobs", label: "Jobs", icon: ListChecks },
      { id: "cronjobs", label: "CronJobs", icon: CalendarClock },
    ],
  },
  {
    section: "Networking",
    items: [
      { id: "services", label: "Services", icon: Share2 },
      { id: "ingresses", label: "Ingress", icon: Globe },
      { id: "networkpolicies", label: "Network policies", icon: Shield },
      { id: "endpointslices", label: "Endpoints", icon: Split },
      { id: "portmappings", label: "Port mappings", icon: ArrowLeftRight },
    ],
  },
];

const ALL = "__all__";

interface DashboardPageProps {
  credential: SshCredential;
  cluster: ClusterInfo;
  onDisconnect: () => void;
}

export function DashboardPage({ credential, cluster, onDisconnect }: DashboardPageProps) {
  const [view, setView] = useState<ViewId>("overview");
  const [namespace, setNamespace] = useState<string>(ALL);
  const namespaces = usePolling(listNamespaces, [], 60_000);
  const ns = namespace === ALL ? undefined : namespace;
  const showNamespace = view !== "overview";

  return (
    <div className="flex h-screen bg-background text-foreground">
      <aside className="flex w-60 shrink-0 flex-col border-r bg-muted/20">
        <div className="space-y-1 p-4">
          <div className="flex items-center gap-2">
            <Network className="size-4 text-muted-foreground" />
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
        </div>
        <nav className="flex-1 space-y-4 overflow-y-auto px-2 pb-4">
          {NAV.map((group) => (
            <div key={group.section ?? "main"} className="space-y-0.5">
              {group.section && (
                <div className="px-2 pb-1 text-xs font-medium tracking-wide text-muted-foreground uppercase">
                  {group.section}
                </div>
              )}
              {group.items.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setView(item.id)}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground",
                    view === item.id && "bg-muted font-medium text-foreground",
                  )}
                >
                  <item.icon className="size-4" />
                  {item.label}
                </button>
              ))}
            </div>
          ))}
        </nav>
        <div className="border-t p-2">
          <Button variant="ghost" className="w-full justify-start" onClick={onDisconnect}>
            <LogOut /> Disconnect
          </Button>
        </div>
      </aside>

      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center justify-between gap-4 border-b px-6">
          <h1 className="text-lg font-semibold">
            {NAV.flatMap((g) => g.items).find((i) => i.id === view)?.label}
          </h1>
          {showNamespace && (
            <Select value={namespace} onValueChange={(v) => setNamespace((v as string) ?? ALL)}>
              <SelectTrigger className="w-56">
                <SelectValue>
                  {(v: string) => (v === ALL ? "All namespaces" : v)}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>All namespaces</SelectItem>
                {(namespaces.data ?? []).map((n) => (
                  <SelectItem key={n} value={n}>
                    {n}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </header>
        <div className="flex-1 overflow-y-auto p-6">
          {view === "overview" ? (
            <OverviewView />
          ) : view === "portmappings" ? (
            <PortMappingsView namespace={ns} />
          ) : (
            <ResourceView key={view} kind={view} namespace={ns} />
          )}
        </div>
      </main>
    </div>
  );
}
