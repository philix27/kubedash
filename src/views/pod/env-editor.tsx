import { useMemo, useState } from "react";
import type { Container } from "kubernetes-types/core/v1";
import { Loader2, Plus, RotateCcw, Save, Trash2, TriangleAlert, Undo2 } from "lucide-react";
import { toast } from "sonner";

import { STATUS_COLORS } from "@/components/status";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { errorMessage } from "@/lib/credentials";
import {
  updateContainerEnv,
  type ConfigEnv,
  type EnvChange,
  type EnvEditTarget,
  type PodRef,
  type RevealedEnv,
} from "@/lib/pods";
import { cn } from "@/lib/utils";
import { SOURCE_LABEL, type EnvRow, type EnvSource } from "@/views/pod/env-rows";

const ENV_NAME = /^[-._a-zA-Z][-._a-zA-Z0-9]*$/;
const mono = "font-mono text-xs";

/** One editable line. */
interface Draft {
  id: string;
  /** literal: env value · secret: a Secret key · configmap: a ConfigMap key · ref: not editable here · new: added here */
  kind: "literal" | "secret" | "configmap" | "ref" | "new";
  source: EnvSource;
  name: string;
  value: string;
  original: string;
  ref?: string;
  secret?: string;
  configMap?: string;
  key?: string;
  /** For `ref` rows: why the value can't be edited here. */
  note?: string;
  /** Entry is defined on the container's `env` (so it can be removed). */
  removable: boolean;
  removed: boolean;
}

function initialDrafts(rows: EnvRow[], revealed: RevealedEnv[] | null, configValues: ConfigEnv[]): Draft[] {
  const drafts: Draft[] = [];
  rows.forEach((r, i) => {
    const id = `${i}-${r.name}`;
    if (r.source === "value") {
      drafts.push({
        id,
        kind: "literal",
        source: r.source,
        name: r.name,
        value: r.value ?? "",
        original: r.value ?? "",
        removable: true,
        removed: false,
      });
    } else if (r.source === "secret") {
      const v = revealed?.find((x) => !x.fromEnvFrom && x.secret === r.secretName && x.key === r.key);
      const value = v?.value ?? "";
      drafts.push({
        id,
        kind: "secret",
        source: r.source,
        name: r.name,
        value,
        original: value,
        ref: r.ref,
        secret: r.secretName,
        key: r.key,
        removable: true,
        removed: false,
      });
    } else if (r.source === "envFrom-secret") {
      for (const k of revealed?.filter((x) => x.fromEnvFrom && x.secret === r.ref) ?? []) {
        const value = k.value ?? "";
        drafts.push({
          id: `${id}-${k.key}`,
          kind: "secret",
          source: r.source,
          name: k.name,
          value,
          original: value,
          ref: `${k.secret} · ${k.key}`,
          secret: k.secret,
          key: k.key,
          removable: false,
          removed: false,
        });
      }
    } else if (r.source === "configmap") {
      const v = configValues.find((x) => !x.fromEnvFrom && x.configMap === r.configMapName && x.key === r.key);
      const value = v?.value ?? "";
      drafts.push({
        id,
        kind: v?.immutable ? "ref" : "configmap",
        source: r.source,
        name: r.name,
        value,
        original: value,
        ref: r.ref,
        configMap: r.configMapName,
        key: r.key,
        note: v?.immutable ? "This ConfigMap is immutable" : undefined,
        removable: true,
        removed: false,
      });
    } else if (r.source === "envFrom-configmap") {
      const keys = configValues.filter((x) => x.fromEnvFrom && x.configMap === r.ref);
      for (const k of keys) {
        const value = k.value ?? "";
        drafts.push({
          id: `${id}-${k.key}`,
          kind: k.immutable ? "ref" : "configmap",
          source: r.source,
          name: k.name,
          value,
          original: value,
          ref: `${k.configMap} · ${k.key}`,
          configMap: k.configMap,
          key: k.key,
          note: k.immutable ? "This ConfigMap is immutable" : undefined,
          removable: false,
          removed: false,
        });
      }
      if (!keys.length) {
        drafts.push({
          id,
          kind: "ref",
          source: r.source,
          name: r.name,
          value: "",
          original: "",
          ref: r.ref,
          note: "This ConfigMap has no keys or does not exist",
          removable: false,
          removed: false,
        });
      }
    } else {
      drafts.push({
        id,
        kind: "ref",
        source: r.source,
        name: r.name,
        value: "",
        original: "",
        ref: r.ref,
        removable: true,
        removed: false,
      });
    }
  });
  return drafts;
}

function newDraft(): Draft {
  return {
    id: `new-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    kind: "new",
    source: "value",
    name: "",
    value: "",
    original: "",
    removable: true,
    removed: false,
  };
}

function toChanges(drafts: Draft[]): { changes: EnvChange[]; errors: string[] } {
  const changes: EnvChange[] = [];
  const errors: string[] = [];
  const names = new Set(drafts.filter((d) => d.kind !== "new" && !d.removed).map((d) => d.name));
  for (const d of drafts) {
    if (d.kind === "new") {
      const name = d.name.trim();
      if (!name && !d.value) continue; // untouched blank row
      if (!ENV_NAME.test(name)) errors.push(`"${name || "(empty)"}" is not a valid variable name`);
      else if (names.has(name)) errors.push(`${name} already exists`);
      else {
        names.add(name);
        changes.push({ op: "setValue", name, value: d.value });
      }
    } else if (d.removed) {
      if (d.removable) changes.push({ op: "remove", name: d.name });
    } else if (d.value !== d.original) {
      if (d.kind === "literal") changes.push({ op: "setValue", name: d.name, value: d.value });
      if (d.kind === "secret" && d.secret && d.key) {
        changes.push({ op: "setSecret", secret: d.secret, key: d.key, value: d.value });
      }
      if (d.kind === "configmap" && d.configMap && d.key) {
        changes.push({ op: "setConfigMap", configMap: d.configMap, key: d.key, value: d.value });
      }
    }
  }
  return { changes, errors };
}

function describe(c: EnvChange): { verb: string; text: string } {
  switch (c.op) {
    case "setValue":
      return { verb: "set", text: `${c.name}=${c.value}` };
    case "remove":
      return { verb: "remove", text: c.name };
    case "setSecret":
      return { verb: "secret", text: `${c.secret} · ${c.key} (new value hidden)` };
    case "setConfigMap":
      return { verb: "config", text: `${c.configMap} · ${c.key}=${c.value}` };
  }
}

export function EnvEditor({
  container,
  podRef,
  rows,
  revealed,
  configValues,
  target,
  onCancel,
  onApplied,
}: {
  container: Container;
  podRef: PodRef;
  rows: EnvRow[];
  revealed: RevealedEnv[] | null;
  configValues: ConfigEnv[];
  target: EnvEditTarget;
  onCancel: () => void;
  onApplied: () => void;
}) {
  const [drafts, setDrafts] = useState<Draft[]>(() => initialDrafts(rows, revealed, configValues));
  const [reviewing, setReviewing] = useState(false);
  const [applying, setApplying] = useState(false);
  const { changes, errors } = useMemo(() => toChanges(drafts), [drafts]);

  const update = (id: string, patch: Partial<Draft>) =>
    setDrafts((ds) => ds.map((d) => (d.id === id ? { ...d, ...patch } : d)));

  function addRow() {
    setDrafts((ds) => [newDraft(), ...ds]);
  }

  async function apply() {
    setApplying(true);
    try {
      const result = await updateContainerEnv(podRef, container.name, changes);
      toast.success(`Updated ${result.kind} ${result.name}`, {
        description:
          (result.secretsUpdated.length ? `Secrets updated: ${result.secretsUpdated.join(", ")}. ` : "") +
          (result.configMapsUpdated.length ? `ConfigMaps updated: ${result.configMapsUpdated.join(", ")}. ` : "") +
          "Pods are being replaced with the new environment; this pod will go away once its replacement is ready.",
      });
      setReviewing(false);
      onApplied();
    } catch (err) {
      toast.error("Could not apply changes", { description: errorMessage(err) });
    } finally {
      setApplying(false);
    }
  }

  return (
    <div className="space-y-3">
      <p className="flex items-center gap-2 text-xs text-muted-foreground">
        Changes are saved to{" "}
        <Badge variant="outline">
          {target.kind} {target.name}
        </Badge>{" "}
        and its pods are restarted.
      </p>
      {target.managedBy && (
        <p className="flex items-start gap-2 rounded-md border border-[#fbb315]/40 bg-[#fbb315]/10 px-3 py-2 text-xs">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0" style={{ color: STATUS_COLORS.warning }} />
          This workload looks managed by {target.managedBy}. Manual changes will be overwritten on its next sync or
          deploy. Change the values in {target.managedBy}'s source to make them permanent.
        </p>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button variant="outline" size="sm" onClick={addRow}>
          <Plus /> Add variable
        </Button>
        <div className="flex items-center gap-2">
          {errors.length > 0 ? (
            <span className="text-xs text-destructive">{errors[0]}</span>
          ) : (
            <span className="text-xs text-muted-foreground">
              {changes.length ? `${changes.length} change${changes.length === 1 ? "" : "s"}` : "No changes"}
            </span>
          )}
          <Button variant="ghost" size="sm" onClick={onCancel}>
            Cancel
          </Button>
          <Button size="sm" disabled={!changes.length || errors.length > 0} onClick={() => setReviewing(true)}>
            <Save /> Review & apply
          </Button>
        </div>
      </div>

      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="w-[30%]">Name</TableHead>
            <TableHead>Value</TableHead>
            <TableHead className="w-[22%]">Source</TableHead>
            <TableHead className="w-10" />
          </TableRow>
        </TableHeader>
        <TableBody>
          {drafts.map((d) => {
            const changed = d.kind === "new" ? !!(d.name || d.value) : d.removed || d.value !== d.original;
            return (
              <TableRow
                key={d.id}
                className={cn(d.removed && "opacity-50", changed && !d.removed && "bg-[#338ced]/[0.06]")}
              >
                <TableCell className="align-top">
                  {d.kind === "new" ? (
                    <Input
                      value={d.name}
                      onChange={(e) => update(d.id, { name: e.target.value })}
                      placeholder="NEW_VARIABLE"
                      aria-label="Variable name"
                      className={cn("h-7", mono, d.name && !ENV_NAME.test(d.name) && "border-destructive")}
                      autoFocus
                      spellCheck={false}
                    />
                  ) : (
                    <span className={cn(mono, "font-medium break-all", d.removed && "line-through")}>{d.name}</span>
                  )}
                </TableCell>
                <TableCell className="align-top whitespace-normal">
                  {d.kind === "ref" ? (
                    <span className="text-xs text-muted-foreground">
                      {d.note ?? `Set from a ${d.source}; not editable here`}
                    </span>
                  ) : (
                    <Input
                      value={d.value}
                      onChange={(e) => update(d.id, { value: e.target.value })}
                      disabled={d.removed}
                      placeholder={d.kind === "new" ? "value" : undefined}
                      aria-label={`Value of ${d.name || "new variable"}`}
                      className={cn("h-7", mono)}
                      spellCheck={false}
                      autoComplete="off"
                    />
                  )}
                </TableCell>
                <TableCell className="align-top whitespace-normal">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge
                      variant={d.kind === "secret" ? "outline" : "secondary"}
                      className={cn("text-[10px]", d.kind === "secret" && "border-[#fbb315]/50")}
                    >
                      {d.kind === "new" ? "new value" : SOURCE_LABEL[d.source]}
                    </Badge>
                    {d.ref && <span className={cn(mono, "break-all text-muted-foreground")}>{d.ref}</span>}
                  </div>
                </TableCell>
                <TableCell className="align-top">
                  {d.kind === "new" ? (
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      title="Discard"
                      onClick={() => setDrafts((ds) => ds.filter((x) => x.id !== d.id))}
                    >
                      <Trash2 />
                    </Button>
                  ) : d.removed ? (
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      title="Keep"
                      onClick={() => update(d.id, { removed: false })}
                    >
                      <Undo2 />
                    </Button>
                  ) : d.value !== d.original ? (
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      title="Undo change"
                      onClick={() => update(d.id, { value: d.original })}
                    >
                      <RotateCcw />
                    </Button>
                  ) : d.removable ? (
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      title="Remove variable"
                      onClick={() => update(d.id, { removed: true })}
                    >
                      <Trash2 />
                    </Button>
                  ) : null}
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>

      <Dialog open={reviewing} onOpenChange={(open) => !applying && setReviewing(open)}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>
              Apply {changes.length} environment change{changes.length === 1 ? "" : "s"}?
            </DialogTitle>
            <DialogDescription>
              {target.kind} <span className="font-mono">{target.name}</span> in{" "}
              <span className="font-mono">{podRef.namespace}</span>, container{" "}
              <span className="font-mono">{container.name}</span>.
            </DialogDescription>
          </DialogHeader>
          <ul className="max-h-60 space-y-1 overflow-auto rounded-md border bg-muted/20 p-2">
            {changes.map((c, i) => {
              const { verb, text } = describe(c);
              return (
                <li key={i} className="flex items-start gap-2 text-xs">
                  <Badge
                    variant={verb === "remove" ? "destructive" : "secondary"}
                    className="w-14 shrink-0 justify-center text-[10px]"
                  >
                    {verb}
                  </Badge>
                  <span className={cn(mono, "break-all")}>{text}</span>
                </li>
              );
            })}
          </ul>
          <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
            <li>All pods of this {target.kind} are restarted with the new environment.</li>
            {changes.some((c) => c.op === "setSecret") && (
              <li>Secret changes also affect any other workload that uses the same Secret (after it restarts).</li>
            )}
            {changes.some((c) => c.op === "setConfigMap") && (
              <li>
                ConfigMap changes are written to the ConfigMap itself and also affect any other workload that uses it
                (after it restarts).
              </li>
            )}
            {target.managedBy && (
              <li style={{ color: STATUS_COLORS.warning }}>
                Managed by {target.managedBy}: these changes will be overwritten on its next sync or deploy.
              </li>
            )}
          </ul>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setReviewing(false)} disabled={applying}>
              Cancel
            </Button>
            <Button onClick={apply} disabled={applying}>
              {applying && <Loader2 className="animate-spin" />}
              Apply and restart
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
