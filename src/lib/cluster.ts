import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { ask } from "@tauri-apps/plugin-dialog";

import { cachedFetch, clearCache } from "./cache";
import type { SshCredentialInput } from "./credentials";

export interface ClusterInfo {
  credentialId: number;
  context: string | null;
  server: string;
  kubeconfigPath: string;
  version: string;
  defaultNamespace: string;
}

export interface HealthCheck {
  name: string;
  ok: boolean;
  detail: string | null;
}

export interface NodeSummary {
  name: string;
  ready: boolean;
  roles: string[];
  kubeletVersion: string;
  cpuAllocatable: number;
  memoryAllocatable: number;
  cpuUsage: number | null;
  memoryUsage: number | null;
  pods: number;
}

export interface PodCounts {
  total: number;
  running: number;
  pending: number;
  succeeded: number;
  failed: number;
  unknown: number;
  unhealthy: number;
}

export interface NamespaceSummary {
  name: string;
  pods: number;
  running: number;
}

export type HealthStatus = "healthy" | "degraded" | "unhealthy";

export interface Overview {
  status: HealthStatus;
  checks: HealthCheck[];
  nodes: NodeSummary[];
  pods: PodCounts;
  namespaces: NamespaceSummary[];
  cpuUsage: number | null;
  memoryUsage: number | null;
  cpuAllocatable: number;
  memoryAllocatable: number;
  metricsError: string | null;
}

export type ResourceKind =
  | "pods"
  | "deployments"
  | "statefulsets"
  | "daemonsets"
  | "replicasets"
  | "jobs"
  | "cronjobs"
  | "services"
  | "ingresses"
  | "networkpolicies"
  | "endpointslices"
  | "configmaps"
  | "secrets"
  | "horizontalpodautoscalers"
  | "persistentvolumes"
  | "persistentvolumeclaims";

/**
 * A ConfigMap or Secret as listed: metadata plus the name and size of each
 * key. Values are never sent to the list.
 */
export interface KeySummary {
  metadata?: import("kubernetes-types/meta/v1").ObjectMeta;
  /** Secrets only, e.g. "Opaque" or "kubernetes.io/tls". */
  type: string | null;
  immutable: boolean;
  keys: { name: string; bytes: number }[];
}

/** Error shape returned by every Rust command. */
export interface AppError {
  code: string;
  message: string;
  fingerprint?: string;
}

export function isAppError(err: unknown): err is AppError {
  return typeof err === "object" && err !== null && "code" in err && "message" in err;
}

// Cached lists belong to one connection, so both of these empty the caches.
export const connectCluster = async (credentialId: number, trustFingerprint?: string) => {
  const info = await invoke<ClusterInfo>("connect_cluster", { credentialId, trustFingerprint });
  clearCache();
  held.clear();
  return info;
};

export const disconnectCluster = async () => {
  clearCache();
  held.clear();
  await invoke<void>("disconnect_cluster");
};

/** Whether the API server still answers through the SSH tunnel. */
export const connectionStatus = () =>
  invoke<{ connected: boolean; error: string | null }>("connection_status");

export const clusterOverview = () => invoke<Overview>("cluster_overview");

// The last copy of each list and the version the backend gave it. Sending the
// version back lets the backend answer "unchanged" without re-sending the list.
const held = new Map<string, { version: number; items: unknown[] }>();

async function list<T>(kind: ResourceKind | "namespaces", namespace?: string): Promise<T[]> {
  const key = `resources:${kind}:${namespace ?? "*"}`;
  const ask = (knownVersion: number | null) =>
    invoke<{ version: number; items: T[] | null }>("list_resources", {
      kind,
      namespace: namespace ?? null,
      knownVersion,
    });
  const known = held.get(key);
  let reply = await ask(known?.version ?? null);
  if (reply.items === null) {
    // Unchanged: hand back the very same array, so nothing that depends on it re-renders.
    const current = held.get(key);
    if (current?.version === reply.version) return current.items as T[];
    // The copy went away meanwhile (a reconnect): ask for the list itself.
    reply = await ask(null);
  }
  const items = reply.items ?? [];
  held.set(key, { version: reply.version, items });
  return items;
}

/**
 * Kubernetes objects, trimmed by the backend to what lists show (a pod's own
 * page fetches the pod in full). `namespace` undefined = all namespaces.
 *
 * The backend keeps each list up to date from a watch, so this is answered
 * from its memory. When nothing changed since the last call, the same array
 * is returned.
 */
export const listResources = <T>(kind: ResourceKind, namespace?: string) => list<T>(kind, namespace);

export const listNamespaces = () => list<string>("namespaces");

const CHANGED_EVENT = "kubedash:resources-changed";

/**
 * Passes the backend's "this list changed" notices on inside this window.
 * Call once at startup.
 */
export function installResourceEvents() {
  listen<string>("resources-changed", (e) =>
    window.dispatchEvent(new CustomEvent(CHANGED_EVENT, { detail: e.payload })),
  ).catch(() => {
    // Without notices, lists still refresh on their timer.
  });
}

/** Runs `onChange` when the cluster reports a change to the list behind `key`. */
export function onResourcesChanged(key: string, onChange: () => void): () => void {
  const handler = (e: Event) => {
    if ((e as CustomEvent<string>).detail === key) onChange();
  };
  window.addEventListener(CHANGED_EVENT, handler);
  return () => window.removeEventListener(CHANGED_EVENT, handler);
}

// --- client cache -----------------------------------------------------------

/** Cache keys, for `usePolling`'s `cacheKey`. */
export const OVERVIEW_KEY = "overview";
export const NAMESPACES_KEY = "resources:namespaces:*";
export const resourcesKey = (kind: ResourceKind, namespace?: string) => `resources:${kind}:${namespace ?? "*"}`;

/** Kinds that change by the second; the rest are refreshed less often. */
const FAST_KINDS: ResourceKind[] = ["pods", "deployments", "statefulsets", "daemonsets", "replicasets", "jobs"];

/** How often a list of `kind` is refreshed while it is on screen. */
export const refreshInterval = (kind: ResourceKind) => (FAST_KINDS.includes(kind) ? 10_000 : 30_000);

/**
 * `listResources` through the client cache: reuses a copy fetched within
 * `maxAgeMs` (0 always asks the cluster) and shares a request already on its
 * way with the other views that want the same list.
 */
export const listResourcesCached = <T>(kind: ResourceKind, namespace: string | undefined, maxAgeMs: number) =>
  cachedFetch(resourcesKey(kind, namespace), () => listResources<T>(kind, namespace), maxAgeMs);

// --- formatting -------------------------------------------------------------

export function formatCores(cores: number): string {
  if (cores < 1) return `${Math.round(cores * 1000)}m`;
  return `${cores.toFixed(cores < 10 ? 2 : 1)} cores`;
}

export function formatBytes(bytes: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 && i > 0 ? 1 : 0)} ${units[i]}`;
}

export function formatPercent(fraction: number): string {
  return `${Math.round(fraction * 100)}%`;
}

/** "3d", "5h", "12m", "40s" since an ISO timestamp, like kubectl's AGE. */
export function age(timestamp?: string | null): string {
  if (!timestamp) return "—";
  const s = Math.max(0, (Date.now() - new Date(timestamp).getTime()) / 1000);
  if (s < 60) return `${Math.floor(s)}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

export interface TestResult {
  version: string | null;
  context: string | null;
  server: string | null;
  kubeError: string | null;
}

export const testConnection = (
  input: SshCredentialInput,
  trustFingerprint?: string,
) => invoke<TestResult>("test_connection", { input, trustFingerprint });

/**
 * Runs `attempt`. If the SSH host key is unknown, asks the user whether to
 * trust it (showing its fingerprint) and retries with that fingerprint; the
 * key is then added to ~/.ssh/known_hosts. Returns null if the user declines.
 */
export async function withHostKeyTrust<T>(
  attempt: (trustFingerprint?: string) => Promise<T>,
): Promise<T | null> {
  try {
    return await attempt();
  } catch (err) {
    if (!isAppError(err) || err.code !== "unknown_host_key" || !err.fingerprint) throw err;
    const trusted = await ask(
      `${err.message}\n\nOnly continue if this fingerprint matches the server. It will be added to ~/.ssh/known_hosts.`,
      { title: "Unknown host key", kind: "warning", okLabel: "Trust and connect", cancelLabel: "Cancel" },
    );
    if (!trusted) return null;
    return await attempt(err.fingerprint);
  }
}

/** Kubernetes CPU quantity → cores ("250m" → 0.25). */
export function parseCpu(q?: string): number | null {
  if (!q) return null;
  const m = /^([0-9.e+-]+)([num]?)$/.exec(q.trim());
  if (!m) return null;
  const scale = { n: 1e-9, u: 1e-6, m: 1e-3, "": 1 }[m[2] as "n" | "u" | "m" | ""];
  return Number(m[1]) * scale;
}

/** Kubernetes memory quantity → bytes ("128Mi" → 134217728). */
export function parseMemory(q?: string): number | null {
  if (!q) return null;
  const m = /^([0-9.e+-]+)(Ki|Mi|Gi|Ti|Pi|Ei|k|M|G|T|P|E|m)?$/.exec(q.trim());
  if (!m) return null;
  const scale: Record<string, number> = {
    Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40, Pi: 2 ** 50, Ei: 2 ** 60,
    k: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, E: 1e18, m: 1e-3,
  };
  return Number(m[1]) * (m[2] ? scale[m[2]] : 1);
}
