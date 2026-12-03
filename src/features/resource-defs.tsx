import type { ReactNode } from "react";
import type { DaemonSet, Deployment, ReplicaSet, StatefulSet } from "kubernetes-types/apps/v1";
import type { CronJob, Job } from "kubernetes-types/batch/v1";
import type { Pod, Service } from "kubernetes-types/core/v1";
import type { EndpointSlice } from "kubernetes-types/discovery/v1";
import type { Ingress, NetworkPolicy } from "kubernetes-types/networking/v1";
import type { LabelSelector, ObjectMeta } from "kubernetes-types/meta/v1";

import { StatusLabel, type Tone } from "@/components/status";
import { age, type ResourceKind } from "@/lib/cluster";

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
};
