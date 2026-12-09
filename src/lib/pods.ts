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

const hasPart = (namespace: string, pattern: RegExp) => namespace.toLowerCase().split("-").some((p) => pattern.test(p));

/**
 * Same rule as the Rust side (which enforces it): a dash-separated part of the
 * name is `dev`, `develop`, `development` or `dev<digits>`. Only used to decide
 * what the UI offers.
 */
export const isDevNamespace = (namespace: string) => hasPart(namespace, /^(dev|develop|development|dev\d+)$/);

/** Likewise for staging: a part is `staging`, `stage` or `stg`, with or without digits after it. */
export const isStagingNamespace = (namespace: string) => hasPart(namespace, /^(staging|stage|stg)\d*$/);

/** Where secret values can be shown and changed, and a pod's environment edited. */
export const isDevOrStaging = (namespace: string) => isDevNamespace(namespace) || isStagingNamespace(namespace);

export const revealContainerSecrets = (pod: PodRef, container: string) =>
  invoke<RevealedEnv[]>("reveal_container_secrets", { ...pod, container });

// --- environment editing (dev and staging namespaces only) -----------------------------

export interface EnvEditTarget {
  kind: "Deployment" | "StatefulSet" | "DaemonSet";
  name: string;
  /** e.g. "Helm", "Argo CD", "Flux" when another tool manages the workload. */
  managedBy: string | null;
}

export type EnvChange =
  | { op: "setValue"; name: string; value: string }
  | { op: "remove"; name: string }
  | { op: "setSecret"; secret: string; key: string; value: string }
  | { op: "setConfigMap"; configMap: string; key: string; value: string };

/** A configmap-backed variable with its current value. */
export interface ConfigEnv {
  name: string;
  configMap: string;
  key: string;
  /** null when the ConfigMap or key does not exist. */
  value: string | null;
  fromEnvFrom: boolean;
  /** The ConfigMap is immutable and can't be changed. */
  immutable: boolean;
}

export const containerConfigValues = ({ namespace, name }: PodRef, container: string) =>
  invoke<ConfigEnv[]>("container_config_values", { namespace, pod: name, container });

export interface EnvUpdateResult {
  kind: EnvEditTarget["kind"];
  name: string;
  secretsUpdated: string[];
  configMapsUpdated: string[];
  restarted: boolean;
}

export const envEditTarget = ({ namespace, name }: PodRef) =>
  invoke<EnvEditTarget>("env_edit_target", { namespace, pod: name });

export const updateContainerEnv = ({ namespace, name }: PodRef, container: string, changes: EnvChange[]) =>
  invoke<EnvUpdateResult>("update_container_env", { namespace, pod: name, container, changes });

// --- environment export -----------------------------------------------------

export interface EnvExport {
  path: string;
  /** Variables written with a value. */
  variables: number;
  /** Variables left as a comment (hidden secrets, runtime fields, missing sources). */
  skipped: number;
  secretsIncluded: boolean;
}

/**
 * Saves the container's environment as a `.env` file. The backend first asks
 * for Touch ID or the Mac password, then where to save. Resolves to null when
 * the user cancels either.
 */
export const exportContainerEnv = ({ namespace, name }: PodRef, container: string) =>
  invoke<EnvExport | null>("export_container_env", { namespace, pod: name, container });

// --- restart / stop ---------------------------------------------------------

export type PodAction = "restart" | "stop";

export const podAction = ({ namespace, name }: PodRef, action: PodAction, force = false) =>
  invoke<{ replacedBy: string | null }>("pod_action", { namespace, name, action, force });

// --- importing keys into a Secret (dev and staging namespaces only) ----------------------

export type ImportKeyStatus = "new" | "changed" | "unchanged";

export interface SecretImportPreview {
  secret: string;
  /** Passed back on apply so a Secret changed meanwhile is not overwritten. */
  resourceVersion: string | null;
  immutable: boolean;
  /** Pasted keys with how they compare to the Secret. Values are not returned. */
  keys: { key: string; status: ImportKeyStatus; empty: boolean }[];
  /** Keys only the Secret has. They are left alone. */
  clusterOnly: string[];
  /** The container loads every key of the Secret (`envFrom`). */
  allKeysExposed: boolean;
  workloadKind: EnvEditTarget["kind"];
  workloadName: string;
  /** Tool that appears to manage the Secret and may overwrite the import. */
  managedBy: string | null;
}

export interface SecretImportResult {
  secret: string;
  added: number;
  updated: number;
  workloadKind: EnvEditTarget["kind"];
  workloadName: string;
  restarted: boolean;
  /** The Secret was updated but the restart failed, with the reason. */
  restartError: string | null;
}

/** Compares pasted JSON or `.env` text with a Secret the container uses. Writes nothing. */
export const secretImportPreview = ({ namespace, name }: PodRef, container: string, secret: string, text: string) =>
  invoke<SecretImportPreview>("secret_import_preview", { namespace, pod: name, container, secret, text });

/** Merge-patches the chosen keys into the Secret, then optionally restarts the workload. */
export const secretImportApply = (
  { namespace, name }: PodRef,
  container: string,
  opts: { secret: string; text: string; keys: string[]; resourceVersion: string | null; restart: boolean },
) => invoke<SecretImportResult>("secret_import_apply", { namespace, pod: name, container, ...opts });

// --- logs of a whole namespace ----------------------------------------------

export interface NamespaceLogs {
  /** Where lines come from: `pod` or `pod/container`. */
  sources: string[];
  /** Short display name of each source: the workload's name, not the pod's generated one. */
  sourceLabels: string[];
  /** Lines in time order, each starting with its timestamp. */
  lines: string[];
  /** For each line, the index of its source in `sources`. */
  lineSources: number[];
  /** A cap was hit, so older lines are missing. */
  truncated: boolean;
  /** Containers that could not be read, with the reason. */
  skipped: string[];
  pods: number;
  containers: number;
}

/** Recent logs of every container in a namespace, or of the named pods only. */
export const namespaceLogs = (namespace: string, sinceSeconds: number, pods?: string[]) =>
  invoke<NamespaceLogs>("namespace_logs", { namespace, sinceSeconds, pods: pods?.length ? pods : null });

// --- one Secret, key by key --------------------------------------------------

export interface SecretDetail {
  name: string;
  namespace: string;
  /** e.g. "Opaque" or "kubernetes.io/tls". */
  type: string | null;
  immutable: boolean;
  /** Tool that appears to manage the Secret and may overwrite manual edits. */
  managedBy: string | null;
  /** Keys with the size of their value. No values. */
  keys: { name: string; bytes: number }[];
  /** Values can be shown and changed here (a dev or staging namespace). */
  valuesAllowed: boolean;
}

export interface SecretValue {
  value: string;
  /** Not UTF-8: `value` is base64. */
  binary: boolean;
}

export const secretDetail = (namespace: string, name: string) =>
  invoke<SecretDetail>("secret_detail", { namespace, name });

/** The value of one key. Dev and staging namespaces only. */
export const revealSecretKey = (namespace: string, name: string, key: string) =>
  invoke<SecretValue>("reveal_secret_key", { namespace, name, key });

/**
 * Replaces one key's value. The backend first asks for Touch ID or the Mac
 * password; resolves to false when the user cancels that prompt.
 */
export const updateSecretKey = (namespace: string, name: string, key: string, value: string) =>
  invoke<boolean>("update_secret_key", { namespace, name, key, value });
