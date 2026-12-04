import { Channel, invoke } from "@tauri-apps/api/core";
import type { Pod } from "kubernetes-types/core/v1";

export interface PodRef {
  namespace: string;
  name: string;
}

export interface PodEvent {
  type: "Normal" | "Warning" | string;
  reason: string;
  message: string;
  count: number;
  firstSeen: string | null;
  lastSeen: string | null;
  source: string | null;
}

export interface ContainerUsage {
  name: string;
  cpu: number;
  memory: number;
}

export type LogEvent =
  | { event: "lines"; data: string[] }
  | { event: "end" }
  | { event: "error"; data: string };

export const getPod = ({ namespace, name }: PodRef) =>
  invoke<Pod>("get_pod", { namespace, name });

export const podEvents = ({ namespace, name }: PodRef) =>
  invoke<PodEvent[]>("pod_events", { namespace, name });

export const podMetrics = ({ namespace, name }: PodRef) =>
  invoke<ContainerUsage[] | null>("pod_metrics", { namespace, name });

export const podLogs = (
  pod: PodRef,
  opts: { container: string; previous: boolean; tailLines: number; timestamps: boolean },
) => invoke<string>("pod_logs", { ...pod, ...opts });

/** Follows a container's logs. Returns a function that stops the stream. */
export async function streamLogs(
  pod: PodRef,
  opts: { container: string; tailLines: number; timestamps: boolean },
  onEvent: (e: LogEvent) => void,
): Promise<() => Promise<void>> {
  const channel = new Channel<LogEvent>();
  channel.onmessage = onEvent;
  const id = await invoke<number>("start_log_stream", { ...pod, ...opts, onEvent: channel });
  return () => invoke<void>("stop_log_stream", { id });
}

export interface RevealedEnv {
  name: string;
  secret: string;
  key: string;
  /** null when the secret or key does not exist. */
  value: string | null;
  /** Not UTF-8: `value` is base64. */
  binary: boolean;
  fromEnvFrom: boolean;
}

/**
 * Same rule as the Rust side (which enforces it): a dash-separated part of the
 * name is `dev`, `develop`, `development` or `dev<digits>`. Only used to decide
 * what the UI offers.
 */
export const isDevNamespace = (namespace: string) =>
  namespace
    .toLowerCase()
    .split("-")
    .some((part) => /^(dev|develop|development|dev\d+)$/.test(part));

export const revealContainerSecrets = (pod: PodRef, container: string) =>
  invoke<RevealedEnv[]>("reveal_container_secrets", { ...pod, container });

// --- environment editing (dev namespaces only) -----------------------------

export interface EnvEditTarget {
  kind: "Deployment" | "StatefulSet" | "DaemonSet";
  name: string;
  /** e.g. "Helm", "Argo CD", "Flux" when another tool manages the workload. */
  managedBy: string | null;
}

export type EnvChange =
  | { op: "setValue"; name: string; value: string }
  | { op: "remove"; name: string }
  | { op: "setSecret"; secret: string; key: string; value: string };

export interface EnvUpdateResult {
  kind: EnvEditTarget["kind"];
  name: string;
  secretsUpdated: string[];
  restarted: boolean;
}

export const envEditTarget = ({ namespace, name }: PodRef) =>
  invoke<EnvEditTarget>("env_edit_target", { namespace, pod: name });

export const updateContainerEnv = ({ namespace, name }: PodRef, container: string, changes: EnvChange[]) =>
  invoke<EnvUpdateResult>("update_container_env", { namespace, pod: name, container, changes });

// --- restart / stop ---------------------------------------------------------

export type PodAction = "restart" | "stop";

export const podAction = ({ namespace, name }: PodRef, action: PodAction, force = false) =>
  invoke<{ replacedBy: string | null }>("pod_action", { namespace, name, action, force });
