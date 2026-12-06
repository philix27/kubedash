import type { ReactNode } from "react";
import { AlertCircle, Boxes, Cpu, HeartPulse, MemoryStick, Server } from "lucide-react";

import { StatusLabel, type Tone } from "@/components/status";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { REFRESH_MS, usePolling } from "@/hooks/use-polling";
import {
  clusterOverview,
  OVERVIEW_KEY,
  formatBytes,
  formatCores,
  formatPercent,
  type HealthStatus,
  type NamespaceSummary,
  type Overview,
} from "@/lib/cluster";

/** Single-hue series color (dark mode step of the reference blue). */
const SERIES = "#338ced";
const MAX_NAMESPACE_BARS = 10;

const HEALTH: Record<HealthStatus, { tone: Tone; label: string }> = {
  healthy: { tone: "good", label: "Healthy" },
  degraded: { tone: "warning", label: "Degraded" },
  unhealthy: { tone: "critical", label: "Unhealthy" },
};

function usageTone(fraction: number): Tone | null {
  if (fraction >= 0.9) return "critical";
  if (fraction >= 0.75) return "warning";
  return null;
}

/** Thin horizontal meter, 4px rounded data end, recessive track. */
function Meter({ fraction, label }: { fraction: number; label: string }) {
  const pct = Math.min(100, Math.max(0, fraction * 100));
  return (
    <div
      className="h-2 w-full overflow-hidden rounded-[4px] bg-muted"
      role="meter"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(pct)}
      aria-label={label}
    >
      <div className="h-full rounded-[4px]" style={{ width: `${pct}%`, background: SERIES }} />
    </div>
  );
}

function StatTile({
  icon,
  title,
  value,
  detail,
  children,
}: {
  icon: ReactNode;
  title: string;
  value: ReactNode;
  detail?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <Card size="sm">
      <CardHeader>
        <CardDescription className="flex items-center gap-2">
          {icon}
          {title}
        </CardDescription>
        <CardTitle className="text-2xl font-semibold tabular-nums">{value}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-2 text-xs text-muted-foreground">
        {children}
        {detail && <div>{detail}</div>}
      </CardContent>
    </Card>
  );
}

function UsageTile({
  icon,
  title,
  usage,
  allocatable,
  format,
  metricsError,
}: {
  icon: ReactNode;
  title: string;
  usage: number | null;
  allocatable: number;
  format: (v: number) => string;
  metricsError: string | null;
}) {
  if (usage === null || allocatable === 0) {
    return (
      <StatTile
        icon={icon}
        title={title}
        value={<span className="text-muted-foreground">—</span>}
        detail={metricsError ?? "No usage data"}
      />
    );
  }
  const fraction = usage / allocatable;
  const tone = usageTone(fraction);
  return (
    <StatTile
      icon={icon}
      title={title}
      value={formatPercent(fraction)}
      detail={
        <span className="flex items-center justify-between gap-2">
          <span className="tabular-nums">
            {format(usage)} of {format(allocatable)}
          </span>
          {tone && <StatusLabel tone={tone} label={tone === "critical" ? "Near capacity" : "High"} />}
        </span>
      }
    >
      <Meter fraction={fraction} label={`${title} utilization`} />
    </StatTile>
  );
}

/** Pods per namespace as horizontal bars; the long tail folds into "Other". */
function NamespaceDistribution({ namespaces }: { namespaces: NamespaceSummary[] }) {
  const withPods = namespaces.filter((n) => n.pods > 0);
  const shown = withPods.slice(0, MAX_NAMESPACE_BARS);
  const rest = withPods.slice(MAX_NAMESPACE_BARS);
  const rows: NamespaceSummary[] = rest.length
    ? [
        ...shown,
        {
          name: `Other (${rest.length} namespaces)`,
          pods: rest.reduce((n, r) => n + r.pods, 0),
          running: rest.reduce((n, r) => n + r.running, 0),
        },
      ]
    : shown;
  const max = Math.max(1, ...rows.map((r) => r.pods));
  const empty = namespaces.length - withPods.length;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Namespace distribution</CardTitle>
        <CardDescription>
          Pods per namespace{empty > 0 ? ` · ${empty} namespace${empty === 1 ? "" : "s"} without pods` : ""}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">No pods in the cluster.</p>
        ) : (
          <ul className="space-y-[2px]">
            {rows.map((r) => (
              <li key={r.name}>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <div className="grid cursor-default grid-cols-[minmax(7rem,12rem)_1fr_3rem] items-center gap-3 rounded-md px-1 py-1.5 hover:bg-muted/50" />
                    }
                  >
                    <span className="truncate text-sm" title={r.name}>
                      {r.name}
                    </span>
                    <span className="h-3">
                      <span
                        className="block h-full rounded-r-[4px]"
                        style={{ width: `${(r.pods / max) * 100}%`, background: SERIES, minWidth: 2 }}
                      />
                    </span>
                    <span className="text-right text-sm tabular-nums">{r.pods}</span>
                  </TooltipTrigger>
                  <TooltipContent side="right">
                    {r.name}: {r.pods} pods, {r.running} running
                  </TooltipContent>
                </Tooltip>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

function NodesTable({ overview }: { overview: Overview }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Nodes</CardTitle>
        <CardDescription>
          {overview.nodes.filter((n) => n.ready).length} of {overview.nodes.length} ready
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Roles</TableHead>
              <TableHead className="w-40">CPU</TableHead>
              <TableHead className="w-40">Memory</TableHead>
              <TableHead className="text-right">Pods</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {overview.nodes.map((n) => (
              <TableRow key={n.name}>
                <TableCell className="font-medium">
                  {n.name}
                  <div className="text-xs font-normal text-muted-foreground">{n.kubeletVersion}</div>
                </TableCell>
                <TableCell>
                  <StatusLabel tone={n.ready ? "good" : "critical"} label={n.ready ? "Ready" : "Not ready"} />
                </TableCell>
                <TableCell className="text-muted-foreground">{n.roles.join(", ") || "worker"}</TableCell>
                <TableCell>
                  <NodeUsage usage={n.cpuUsage} total={n.cpuAllocatable} format={formatCores} label="CPU" />
                </TableCell>
                <TableCell>
                  <NodeUsage usage={n.memoryUsage} total={n.memoryAllocatable} format={formatBytes} label="Memory" />
                </TableCell>
                <TableCell className="text-right tabular-nums">{n.pods}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

function NodeUsage({
  usage,
  total,
  format,
  label,
}: {
  usage: number | null;
  total: number;
  format: (v: number) => string;
  label: string;
}) {
  if (usage === null || total === 0) {
    return <span className="text-xs text-muted-foreground">{total ? `${format(total)} allocatable` : "—"}</span>;
  }
  return (
    <div className="space-y-1" title={`${format(usage)} of ${format(total)}`}>
      <div className="flex justify-between text-xs tabular-nums">
        <span>{formatPercent(usage / total)}</span>
        <span className="text-muted-foreground">{format(total)}</span>
      </div>
      <Meter fraction={usage / total} label={`${label} utilization`} />
    </div>
  );
}

export function OverviewView() {
  const { data, error } = usePolling(clusterOverview, [], REFRESH_MS, OVERVIEW_KEY);

  if (!data) {
    if (error) return <ErrorCard message={error} />;
    return (
      <div className="grid grid-cols-2 gap-4 xl:grid-cols-5">
        {Array.from({ length: 5 }).map((_, i) => (
          <Skeleton key={i} className="h-32" />
        ))}
        <Skeleton className="col-span-full h-72" />
      </div>
    );
  }

  const health = HEALTH[data.status];
  const failing = data.checks.filter((c) => !c.ok);

  return (
    <div className="space-y-4">
      {error && <ErrorCard message={`Showing last data. Refresh failed: ${error}`} />}

      <div className="grid grid-cols-2 gap-4 xl:grid-cols-5">
        <StatTile
          icon={<HeartPulse className="size-4" />}
          title="Cluster health"
          value={<StatusLabel tone={health.tone} label={health.label} className="text-2xl [&_svg]:size-5" />}
        >
          <ul className="space-y-1">
            {(failing.length ? failing : data.checks).map((c) => (
              <li key={c.name}>
                <StatusLabel tone={c.ok ? "good" : "critical"} label={`${c.name}${c.detail ? `: ${c.detail}` : ""}`} />
              </li>
            ))}
          </ul>
        </StatTile>

        <StatTile
          icon={<Server className="size-4" />}
          title="Nodes"
          value={
            <span>
              {data.nodes.filter((n) => n.ready).length}
              <span className="text-base font-normal text-muted-foreground"> / {data.nodes.length} ready</span>
            </span>
          }
        />

        <StatTile
          icon={<Boxes className="size-4" />}
          title="Running pods"
          value={
            <span>
              {data.pods.running}
              <span className="text-base font-normal text-muted-foreground"> / {data.pods.total}</span>
            </span>
          }
          detail={
            <span className="flex flex-wrap gap-x-3 gap-y-1">
              {data.pods.pending > 0 && <StatusLabel tone="warning" label={`${data.pods.pending} pending`} />}
              {data.pods.unhealthy > 0 && <StatusLabel tone="critical" label={`${data.pods.unhealthy} failing`} />}
              {data.pods.succeeded > 0 && <StatusLabel tone="neutral" label={`${data.pods.succeeded} completed`} />}
              {data.pods.pending + data.pods.unhealthy + data.pods.succeeded === 0 && "All pods running"}
            </span>
          }
        />

        <UsageTile
          icon={<Cpu className="size-4" />}
          title="CPU"
          usage={data.cpuUsage}
          allocatable={data.cpuAllocatable}
          format={formatCores}
          metricsError={data.metricsError}
        />
        <UsageTile
          icon={<MemoryStick className="size-4" />}
          title="Memory"
          usage={data.memoryUsage}
          allocatable={data.memoryAllocatable}
          format={formatBytes}
          metricsError={data.metricsError}
        />
      </div>

      <div className="grid gap-4 xl:grid-cols-[2fr_3fr]">
        <NamespaceDistribution namespaces={data.namespaces} />
        <NodesTable overview={data} />
      </div>
    </div>
  );
}

export function ErrorCard({ message }: { message: string }) {
  return (
    <div className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
      <AlertCircle className="mt-0.5 size-4 shrink-0" />
      <span className="break-words">{message}</span>
    </div>
  );
}
