import type { ReactNode } from "react";
import type { DaemonSet, Deployment, ReplicaSet, StatefulSet } from "kubernetes-types/apps/v1";
import type { HorizontalPodAutoscaler, MetricSpec, MetricStatus } from "kubernetes-types/autoscaling/v2";
import type { CronJob, Job } from "kubernetes-types/batch/v1";
import type { PersistentVolume, PersistentVolumeClaim, Pod, Service } from "kubernetes-types/core/v1";
import type { EndpointSlice } from "kubernetes-types/discovery/v1";
import type { Ingress, NetworkPolicy } from "kubernetes-types/networking/v1";
import type { LabelSelector, ObjectMeta } from "kubernetes-types/meta/v1";

import { StatusLabel, type Tone } from "@/components/status";
import { age, formatBytes, type KeySummary, type ResourceKind } from "@/lib/cluster";

export interface Column<T> {
  header: string;
  cell: (item: T) => ReactNode;
  /** Text used for sorting and search. Defaults to none (not sortable). */
  sortValue?: (item: T) => string | number;
  className?: string;
}

export interface ResourceDef<T extends { metadata?: ObjectMeta }> {
  kind: ResourceKind;
  title: string;
  description: string;
  columns: Column<T>[];
  /** Not in any namespace (e.g. PersistentVolumes): the namespace filter does not apply. */
  clusterScoped?: boolean;
}

// --- shared helpers ---------------------------------------------------------

const mono = "font-mono text-xs";

function ageColumn<T extends { metadata?: ObjectMeta }>(): Column<T> {
  return {
    header: "Age",
    cell: (i) => (
      <span title={i.metadata?.creationTimestamp}>{age(i.metadata?.creationTimestamp)}</span>
    ),
    sortValue: (i) => -new Date(i.metadata?.creationTimestamp ?? 0).getTime(),
    className: "w-16",
  };
}

function readyRatio(ready: number, desired: number): ReactNode {
  const tone: Tone = desired === 0 ? "neutral" : ready >= desired ? "good" : ready === 0 ? "critical" : "warning";
  return <StatusLabel tone={tone} label={`${ready}/${desired}`} />;
}

export function selectorText(selector?: LabelSelector | Record<string, string>): string {
  if (!selector) return "—";
  const s = selector as LabelSelector;
  const labels = "matchLabels" in s || "matchExpressions" in s ? s.matchLabels ?? {} : (selector as Record<string, string>);
  const parts = Object.entries(labels).map(([k, v]) => `${k}=${v}`);
  for (const e of s.matchExpressions ?? []) {
    parts.push(`${e.key} ${e.operator}${e.values?.length ? ` (${e.values.join(", ")})` : ""}`);
  }
  return parts.length ? parts.join(", ") : "(all pods)";
}

function list(items: (string | undefined)[], empty = "—"): ReactNode {
  const v = items.filter(Boolean) as string[];
  if (!v.length) return <span className="text-muted-foreground">{empty}</span>;
  return <span className={mono}>{v.join(", ")}</span>;
}

// --- pods -------------------------------------------------------------------

export function podStatus(pod: Pod): { label: string; tone: Tone } {
  if (pod.metadata?.deletionTimestamp) return { label: "Terminating", tone: "warning" };
  const statuses = pod.status?.containerStatuses ?? [];
  for (const c of statuses) {
    const reason = c.state?.waiting?.reason;
    if (reason && reason !== "ContainerCreating" && reason !== "PodInitializing") {
      return { label: reason, tone: "critical" };
    }
    if (c.state?.terminated?.reason && pod.status?.phase !== "Succeeded") {
      return { label: c.state.terminated.reason, tone: "critical" };
    }
  }
  const phase = pod.status?.phase ?? "Unknown";
  switch (phase) {
    case "Running":
      return statuses.every((c) => c.ready)
        ? { label: "Running", tone: "good" }
        : { label: "Running (not ready)", tone: "warning" };
    case "Pending":
      return { label: "Pending", tone: "warning" };
    case "Succeeded":
      return { label: "Completed", tone: "neutral" };
    case "Failed":
      return { label: pod.status?.reason ?? "Failed", tone: "critical" };
    default:
      return { label: phase, tone: "serious" };
  }
}

const pods: ResourceDef<Pod> = {
  kind: "pods",
  title: "Pods",
  description: "Running units of work, with their containers' state.",
  columns: [
    {
      header: "Status",
      cell: (p) => <StatusLabel {...podStatus(p)} />,
      sortValue: (p) => podStatus(p).label,
    },
    {
      header: "Ready",
      cell: (p) => {
        const s = p.status?.containerStatuses ?? [];
        return `${s.filter((c) => c.ready).length}/${p.spec?.containers.length ?? s.length}`;
      },
    },
    {
      header: "Restarts",
      cell: (p) => (p.status?.containerStatuses ?? []).reduce((n, c) => n + c.restartCount, 0),
      sortValue: (p) => -(p.status?.containerStatuses ?? []).reduce((n, c) => n + c.restartCount, 0),
    },
    { header: "Node", cell: (p) => list([p.spec?.nodeName]), sortValue: (p) => p.spec?.nodeName ?? "" },
    { header: "Pod IP", cell: (p) => list([p.status?.podIP]) },
    ageColumn(),
  ],
};

// --- workloads --------------------------------------------------------------

function images(spec?: { template?: { spec?: { containers: { image?: string }[] } } }): ReactNode {
  return list(spec?.template?.spec?.containers.map((c) => c.image) ?? []);
}

const deployments: ResourceDef<Deployment> = {
  kind: "deployments",
  title: "Deployments",
  description: "Stateless apps managed through ReplicaSets.",
  columns: [
    {
      header: "Ready",
      cell: (d) => readyRatio(d.status?.readyReplicas ?? 0, d.spec?.replicas ?? 1),
      sortValue: (d) => (d.status?.readyReplicas ?? 0) - (d.spec?.replicas ?? 1),
    },
    { header: "Up-to-date", cell: (d) => d.status?.updatedReplicas ?? 0 },
    { header: "Available", cell: (d) => d.status?.availableReplicas ?? 0 },
    { header: "Images", cell: (d) => images(d.spec) },
    ageColumn(),
  ],
};

const statefulsets: ResourceDef<StatefulSet> = {
  kind: "statefulsets",
  title: "StatefulSets",
  description: "Apps with stable identities and per-replica storage.",
  columns: [
    {
      header: "Ready",
      cell: (s) => readyRatio(s.status?.readyReplicas ?? 0, s.spec?.replicas ?? 1),
      sortValue: (s) => (s.status?.readyReplicas ?? 0) - (s.spec?.replicas ?? 1),
    },
    { header: "Service", cell: (s) => list([s.spec?.serviceName]) },
    { header: "Images", cell: (s) => images(s.spec) },
    ageColumn(),
  ],
};

const daemonsets: ResourceDef<DaemonSet> = {
  kind: "daemonsets",
  title: "DaemonSets",
  description: "One pod per (matching) node.",
  columns: [
    {
      header: "Ready",
      cell: (d) => readyRatio(d.status?.numberReady ?? 0, d.status?.desiredNumberScheduled ?? 0),
      sortValue: (d) => (d.status?.numberReady ?? 0) - (d.status?.desiredNumberScheduled ?? 0),
    },
    { header: "Current", cell: (d) => d.status?.currentNumberScheduled ?? 0 },
    { header: "Up-to-date", cell: (d) => d.status?.updatedNumberScheduled ?? 0 },
    { header: "Available", cell: (d) => d.status?.numberAvailable ?? 0 },
    { header: "Node selector", cell: (d) => list([selectorText(d.spec?.template.spec?.nodeSelector) === "(all pods)" ? undefined : selectorText(d.spec?.template.spec?.nodeSelector)], "any node") },
    ageColumn(),
  ],
};

const replicasets: ResourceDef<ReplicaSet> = {
  kind: "replicasets",
  title: "ReplicaSets",
  description: "Keep a set number of identical pods running (usually owned by a Deployment).",
  columns: [
    {
      header: "Ready",
      cell: (r) => readyRatio(r.status?.readyReplicas ?? 0, r.spec?.replicas ?? 0),
      sortValue: (r) => (r.status?.readyReplicas ?? 0) - (r.spec?.replicas ?? 0),
    },
    { header: "Current", cell: (r) => r.status?.replicas ?? 0 },
    {
      header: "Owner",
      cell: (r) => list(r.metadata?.ownerReferences?.map((o) => `${o.kind}/${o.name}`) ?? []),
    },
    ageColumn(),
  ],
};

function jobStatus(j: Job): { label: string; tone: Tone } {
  const cond = j.status?.conditions?.find((c) => c.status === "True" && (c.type === "Complete" || c.type === "Failed"));
  if (cond?.type === "Complete") return { label: "Complete", tone: "good" };
  if (cond?.type === "Failed") return { label: cond.reason ?? "Failed", tone: "critical" };
  if (j.spec?.suspend) return { label: "Suspended", tone: "neutral" };
  return { label: "Running", tone: "warning" };
}

function duration(start?: string, end?: string): string {
  if (!start) return "—";
  const s = ((end ? new Date(end).getTime() : Date.now()) - new Date(start).getTime()) / 1000;
  if (s < 60) return `${Math.round(s)}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${Math.round(s % 60)}s`;
  return `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m`;
}

const jobs: ResourceDef<Job> = {
  kind: "jobs",
  title: "Jobs",
  description: "Run-to-completion tasks.",
  columns: [
    { header: "Status", cell: (j) => <StatusLabel {...jobStatus(j)} />, sortValue: (j) => jobStatus(j).label },
    { header: "Completions", cell: (j) => `${j.status?.succeeded ?? 0}/${j.spec?.completions ?? 1}` },
    { header: "Duration", cell: (j) => duration(j.status?.startTime, j.status?.completionTime) },
    {
      header: "Owner",
      cell: (j) => list(j.metadata?.ownerReferences?.map((o) => `${o.kind}/${o.name}`) ?? []),
    },
    ageColumn(),
  ],
};

const cronjobs: ResourceDef<CronJob> = {
  kind: "cronjobs",
  title: "CronJobs",
  description: "Jobs created on a schedule.",
  columns: [
    { header: "Schedule", cell: (c) => <span className={mono}>{c.spec?.schedule}</span> },
    {
      header: "State",
      cell: (c) =>
        c.spec?.suspend ? <StatusLabel tone="neutral" label="Suspended" /> : <StatusLabel tone="good" label="Active" />,
    },
    { header: "Running jobs", cell: (c) => c.status?.active?.length ?? 0 },
    {
      header: "Last run",
      cell: (c) => (c.status?.lastScheduleTime ? `${age(c.status.lastScheduleTime)} ago` : "never"),
    },
    {
      header: "Last success",
      cell: (c) => (c.status?.lastSuccessfulTime ? `${age(c.status.lastSuccessfulTime)} ago` : "—"),
    },
    ageColumn(),
  ],
};

// --- networking -------------------------------------------------------------

export function serviceExternal(s: Service): string[] {
  return [
    ...(s.spec?.externalIPs ?? []),
    ...(s.status?.loadBalancer?.ingress?.map((i) => i.ip ?? i.hostname) ?? []),
  ].filter(Boolean) as string[];
}

const services: ResourceDef<Service> = {
  kind: "services",
  title: "Services",
  description: "Stable addresses in front of a set of pods.",
  columns: [
    { header: "Type", cell: (s) => s.spec?.type ?? "ClusterIP", sortValue: (s) => s.spec?.type ?? "" },
    { header: "Cluster IP", cell: (s) => list([s.spec?.clusterIP]) },
    { header: "External", cell: (s) => list(serviceExternal(s)) },
    {
      header: "Ports",
      cell: (s) =>
        list(
          s.spec?.ports?.map(
            (p) => `${p.port}${p.nodePort ? `:${p.nodePort}` : ""}/${p.protocol ?? "TCP"}`,
          ) ?? [],
        ),
    },
    { header: "Selector", cell: (s) => list([s.spec?.selector ? selectorText(s.spec.selector) : undefined], "none") },
    ageColumn(),
  ],
};

const ingresses: ResourceDef<Ingress> = {
  kind: "ingresses",
  title: "Ingress",
  description: "HTTP(S) routing from outside the cluster to services.",
  columns: [
    { header: "Class", cell: (i) => list([i.spec?.ingressClassName]) },
    {
      header: "Rules",
      cell: (i) => {
        const rules = (i.spec?.rules ?? []).flatMap((r) =>
          (r.http?.paths ?? []).map((p) => {
            const svc = p.backend.service;
            const port = svc?.port?.number ?? svc?.port?.name ?? "";
            return `${r.host ?? "*"}${p.path ?? "/"} → ${svc?.name ?? p.backend.resource?.name ?? "?"}${port ? `:${port}` : ""}`;
          }),
        );
        return (
          <div className={`${mono} space-y-0.5`}>
            {rules.length ? rules.map((r) => <div key={r}>{r}</div>) : <span className="text-muted-foreground">default backend</span>}
          </div>
        );
      },
    },
    {
      header: "Address",
      cell: (i) => list(i.status?.loadBalancer?.ingress?.map((x) => x.ip ?? x.hostname) ?? []),
    },
    { header: "TLS", cell: (i) => (i.spec?.tls?.length ? "443" : "—") },
    ageColumn(),
  ],
};

const networkpolicies: ResourceDef<NetworkPolicy> = {
  kind: "networkpolicies",
  title: "Network policies",
  description: "Which traffic pods may send and receive.",
  columns: [
    { header: "Pod selector", cell: (n) => <span className={mono}>{selectorText(n.spec?.podSelector)}</span> },
    { header: "Policy types", cell: (n) => (n.spec?.policyTypes ?? ["Ingress"]).join(", ") },
    {
      header: "Ingress rules",
      cell: (n) => (n.spec?.policyTypes?.includes("Ingress") || !n.spec?.policyTypes ? (n.spec?.ingress?.length ?? 0) || "deny all" : "—"),
    },
    {
      header: "Egress rules",
      cell: (n) => (n.spec?.policyTypes?.includes("Egress") ? (n.spec?.egress?.length ?? 0) || "deny all" : "—"),
    },
    ageColumn(),
  ],
};

const endpointslices: ResourceDef<EndpointSlice> = {
  kind: "endpointslices",
  title: "Endpoints",
  description: "The pod addresses behind each service (EndpointSlices).",
  columns: [
    {
      header: "Service",
      cell: (e) => list([e.metadata?.labels?.["kubernetes.io/service-name"]]),
      sortValue: (e) => e.metadata?.labels?.["kubernetes.io/service-name"] ?? "",
    },
    {
      header: "Ready",
      cell: (e) => {
        const all = e.endpoints ?? [];
        const ready = all.filter((x) => x.conditions?.ready !== false).length;
        return readyRatio(ready, all.length);
      },
    },
    {
      header: "Addresses",
      cell: (e) =>
        list(
          (e.endpoints ?? []).flatMap((x) => x.addresses),
          "none",
        ),
    },
    {
      header: "Ports",
      cell: (e) => list(e.ports?.map((p) => `${p.name ? `${p.name} ` : ""}${p.port}/${p.protocol ?? "TCP"}`) ?? []),
    },
    ageColumn(),
  ],
};

// --- configuration ----------------------------------------------------------

const totalBytes = (i: KeySummary) => i.keys.reduce((n, k) => n + k.bytes, 0);

/** Keys and Size, shared by ConfigMaps and Secrets (names only, no values). */
function keyColumns(): Column<KeySummary>[] {
  return [
    {
      header: "Keys",
      cell: (i) =>
        i.keys.length === 0 ? (
          <span className="text-muted-foreground">none</span>
        ) : (
          <div className="flex max-w-xl items-baseline gap-2">
            <span className="shrink-0 tabular-nums">{i.keys.length}</span>
            <span className={`${mono} truncate text-muted-foreground`} title={i.keys.map((k) => k.name).join("\n")}>
              {i.keys.map((k) => k.name).join(", ")}
            </span>
          </div>
        ),
      sortValue: (i) => -i.keys.length,
    },
    {
      header: "Size",
      cell: (i) => formatBytes(totalBytes(i)),
      sortValue: (i) => -totalBytes(i),
      className: "w-24",
    },
  ];
}

const immutableColumn: Column<KeySummary> = {
  header: "Immutable",
  cell: (i) => (i.immutable ? "yes" : <span className="text-muted-foreground">no</span>),
  className: "w-24",
};

const configmaps: ResourceDef<KeySummary> = {
  kind: "configmaps",
  title: "ConfigMaps",
  description: "Non-secret configuration that pods read as environment variables or files.",
  columns: [...keyColumns(), immutableColumn, ageColumn()],
};

const secrets: ResourceDef<KeySummary> = {
  kind: "secrets",
  title: "Secrets",
  description: "Sensitive configuration. Only key names and sizes are shown here, never values.",
  columns: [
    {
      header: "Type",
      cell: (s) => <span className={mono}>{s.type ?? "Opaque"}</span>,
      sortValue: (s) => s.type ?? "",
    },
    ...keyColumns(),
    immutableColumn,
    ageColumn(),
  ],
};

/** "cpu 45% / 80%": the current value of one HPA metric against its target. */
function hpaMetric(spec: MetricSpec, current?: MetricStatus): string {
  const source = spec.resource ?? spec.containerResource ?? spec.pods ?? spec.object ?? spec.external;
  const seen = current?.resource ?? current?.containerResource ?? current?.pods ?? current?.object ?? current?.external;
  const name =
    spec.resource?.name ??
    spec.containerResource?.name ??
    spec.pods?.metric.name ??
    spec.object?.metric.name ??
    spec.external?.metric.name ??
    spec.type;
  const t = source?.target;
  const c = seen?.current;
  if (t?.averageUtilization != null) {
    return `${name} ${c?.averageUtilization != null ? `${c.averageUtilization}%` : "?"} / ${t.averageUtilization}%`;
  }
  if (t?.averageValue != null) return `${name} ${c?.averageValue ?? "?"} / ${t.averageValue}`;
  if (t?.value != null) return `${name} ${c?.value ?? "?"} / ${t.value}`;
  return name;
}

/** The status entry that reports on the same metric as a spec entry. */
function currentMetric(h: HorizontalPodAutoscaler, spec: MetricSpec, index: number): MetricStatus | undefined {
  const all = h.status?.currentMetrics ?? [];
  const nameOf = (m: MetricSpec | MetricStatus) =>
    m.resource?.name ?? m.containerResource?.name ?? m.pods?.metric.name ?? m.object?.metric.name ?? m.external?.metric.name;
  return all.find((m) => m.type === spec.type && nameOf(m) === nameOf(spec)) ?? (all[index]?.type === spec.type ? all[index] : undefined);
}

function hpaStatus(h: HorizontalPodAutoscaler): { label: string; tone: Tone } {
  const cond = (type: string) => h.status?.conditions?.find((c) => c.type === type);
  const able = cond("AbleToScale");
  const active = cond("ScalingActive");
  const limited = cond("ScalingLimited");
  if (able?.status === "False") return { label: able.reason ?? "Can't scale", tone: "critical" };
  if (active?.status === "False") {
    // Scaled to zero on purpose is not a fault.
    return active.reason === "ScalingDisabled"
      ? { label: "Disabled", tone: "neutral" }
      : { label: active.reason ?? "Inactive", tone: "critical" };
  }
  if (limited?.status === "True") {
    const max = h.spec?.maxReplicas;
    const atMax = max != null && (h.status?.desiredReplicas ?? 0) >= max;
    return { label: atMax ? "At max replicas" : "At min replicas", tone: atMax ? "warning" : "neutral" };
  }
  return { label: "Active", tone: "good" };
}

const horizontalpodautoscalers: ResourceDef<HorizontalPodAutoscaler> = {
  kind: "horizontalpodautoscalers",
  title: "Autoscalers",
  description: "Horizontal Pod Autoscalers: replica counts adjusted to match a metric target.",
  columns: [
    { header: "Status", cell: (h) => <StatusLabel {...hpaStatus(h)} />, sortValue: (h) => hpaStatus(h).label },
    {
      header: "Target",
      cell: (h) => list([h.spec?.scaleTargetRef ? `${h.spec.scaleTargetRef.kind}/${h.spec.scaleTargetRef.name}` : undefined]),
      sortValue: (h) => h.spec?.scaleTargetRef?.name ?? "",
    },
    {
      header: "Replicas",
      cell: (h) => `${h.status?.currentReplicas ?? 0} (${h.spec?.minReplicas ?? 1}–${h.spec?.maxReplicas ?? "?"})`,
      sortValue: (h) => -(h.status?.currentReplicas ?? 0),
    },
    {
      header: "Metrics (current / target)",
      cell: (h) => {
        const metrics = (h.spec?.metrics ?? []).map((m, i) => hpaMetric(m, currentMetric(h, m, i)));
        return (
          <div className={`${mono} space-y-0.5`}>
            {metrics.length ? metrics.map((m, i) => <div key={i}>{m}</div>) : <span className="text-muted-foreground">none</span>}
          </div>
        );
      },
    },
    {
      header: "Last scaled",
      cell: (h) => (h.status?.lastScaleTime ? `${age(h.status.lastScaleTime)} ago` : "never"),
    },
    ageColumn(),
  ],
};

// --- storage ----------------------------------------------------------------

const ACCESS_MODE: Record<string, string> = {
  ReadWriteOnce: "RWO",
  ReadOnlyMany: "ROX",
  ReadWriteMany: "RWX",
  ReadWriteOncePod: "RWOP",
};

function accessModes(modes?: string[]): ReactNode {
  if (!modes?.length) return <span className="text-muted-foreground">—</span>;
  return <span title={modes.join(", ")}>{modes.map((m) => ACCESS_MODE[m] ?? m).join(", ")}</span>;
}

function volumeStatus(v: PersistentVolume): { label: string; tone: Tone } {
  const phase = v.status?.phase ?? "Unknown";
  if (v.metadata?.deletionTimestamp) return { label: "Terminating", tone: "warning" };
  const tone: Tone =
    phase === "Bound" ? "good" : phase === "Available" ? "neutral" : phase === "Released" ? "warning" : phase === "Failed" ? "critical" : "serious";
  return { label: phase, tone };
}

function claimStatus(c: PersistentVolumeClaim): { label: string; tone: Tone } {
  const phase = c.status?.phase ?? "Unknown";
  if (c.metadata?.deletionTimestamp) return { label: "Terminating", tone: "warning" };
  const tone: Tone = phase === "Bound" ? "good" : phase === "Pending" ? "warning" : phase === "Lost" ? "critical" : "serious";
  return { label: phase, tone };
}

const persistentvolumes: ResourceDef<PersistentVolume> = {
  kind: "persistentvolumes",
  title: "Volumes",
  description: "Persistent Volumes: storage provisioned for the cluster. They belong to no namespace.",
  clusterScoped: true,
  columns: [
    { header: "Status", cell: (v) => <StatusLabel {...volumeStatus(v)} />, sortValue: (v) => volumeStatus(v).label },
    { header: "Capacity", cell: (v) => v.spec?.capacity?.storage ?? "—" },
    { header: "Access", cell: (v) => accessModes(v.spec?.accessModes) },
    { header: "Reclaim", cell: (v) => v.spec?.persistentVolumeReclaimPolicy ?? "—" },
    {
      header: "Storage class",
      cell: (v) => list([v.spec?.storageClassName]),
      sortValue: (v) => v.spec?.storageClassName ?? "",
    },
    {
      header: "Claim",
      cell: (v) => list([v.spec?.claimRef ? `${v.spec.claimRef.namespace}/${v.spec.claimRef.name}` : undefined], "unclaimed"),
      sortValue: (v) => (v.spec?.claimRef ? `${v.spec.claimRef.namespace}/${v.spec.claimRef.name}` : ""),
    },
    ageColumn(),
  ],
};

const persistentvolumeclaims: ResourceDef<PersistentVolumeClaim> = {
  kind: "persistentvolumeclaims",
  title: "Claims",
  description: "Persistent Volume Claims: storage requested by workloads.",
  columns: [
    { header: "Status", cell: (c) => <StatusLabel {...claimStatus(c)} />, sortValue: (c) => claimStatus(c).label },
    { header: "Volume", cell: (c) => list([c.spec?.volumeName], "not bound"), sortValue: (c) => c.spec?.volumeName ?? "" },
    {
      header: "Capacity",
      cell: (c) => {
        const requested = c.spec?.resources?.requests?.storage;
        const actual = c.status?.capacity?.storage;
        if (!actual) return requested ? <span title="Requested; not bound yet">{requested} requested</span> : "—";
        return actual;
      },
    },
    { header: "Access", cell: (c) => accessModes(c.status?.accessModes ?? c.spec?.accessModes) },
    {
      header: "Storage class",
      cell: (c) => list([c.spec?.storageClassName]),
      sortValue: (c) => c.spec?.storageClassName ?? "",
    },
    ageColumn(),
  ],
};

/* eslint-disable @typescript-eslint/no-explicit-any */
export const RESOURCE_DEFS: Record<ResourceKind, ResourceDef<any>> = {
  pods,
  deployments,
  statefulsets,
  daemonsets,
  replicasets,
  jobs,
  cronjobs,
  services,
  ingresses,
  networkpolicies,
  endpointslices,
  configmaps,
  secrets,
  horizontalpodautoscalers,
  persistentvolumes,
  persistentvolumeclaims,
};
