import type { Container, EnvVar } from "kubernetes-types/core/v1";

export type EnvSource = "value" | "secret" | "configmap" | "field" | "resource" | "envFrom-secret" | "envFrom-configmap";

export interface EnvRow {
  name: string;
  source: EnvSource;
  /** Literal value, or a description of where it comes from. */
  value?: string;
  ref?: string;
  /** Secret identity "<secret>/<key>", to match revealed values. */
  secretKey?: string;
  /** For secret-backed rows: the Secret and key the value is stored in. */
  secretName?: string;
  key?: string;
  /** For configmap-backed rows: the ConfigMap the value is stored in (with `key`). */
  configMapName?: string;
}

export const SOURCE_LABEL: Record<EnvSource, string> = {
  value: "value",
  secret: "secret",
  configmap: "configmap",
  field: "field",
  resource: "resource",
  "envFrom-secret": "secret (all keys)",
  "envFrom-configmap": "configmap (all keys)",
};

export function envRows(c: Container): EnvRow[] {
  const rows: EnvRow[] = [];
  for (const f of c.envFrom ?? []) {
    if (f.secretRef) {
      rows.push({ name: `${f.prefix ?? ""}*`, source: "envFrom-secret", ref: f.secretRef.name });
    } else if (f.configMapRef) {
      rows.push({ name: `${f.prefix ?? ""}*`, source: "envFrom-configmap", ref: f.configMapRef.name });
    }
  }
  for (const e of c.env ?? []) rows.push(envRow(e));
  return rows;
}

function envRow(e: EnvVar): EnvRow {
  const f = e.valueFrom;
  if (e.value !== undefined || !f) return { name: e.name, source: "value", value: e.value ?? "" };
  if (f.secretKeyRef)
    return {
      name: e.name,
      source: "secret",
      ref: `${f.secretKeyRef.name} · ${f.secretKeyRef.key}`,
      secretKey: `${f.secretKeyRef.name}/${f.secretKeyRef.key}`,
      secretName: f.secretKeyRef.name,
      key: f.secretKeyRef.key,
    };
  if (f.configMapKeyRef)
    return {
      name: e.name,
      source: "configmap",
      ref: `${f.configMapKeyRef.name} · ${f.configMapKeyRef.key}`,
      configMapName: f.configMapKeyRef.name,
      key: f.configMapKeyRef.key,
    };
  if (f.fieldRef) return { name: e.name, source: "field", ref: f.fieldRef.fieldPath };
  return { name: e.name, source: "resource", ref: f.resourceFieldRef?.resource };
}
