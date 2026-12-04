import { useEffect, useState } from "react";
import type { Container } from "kubernetes-types/core/v1";
import { Loader2, TriangleAlert } from "lucide-react";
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
import { Label } from "@/components/ui/label";
import { errorMessage } from "@/lib/credentials";
import {
  containerConfigValues,
  envEditTarget,
  revealContainerSecrets,
  updateContainerEnv,
  type EnvChange,
  type EnvEditTarget,
  type PodRef,
  type RevealedEnv,
} from "@/lib/pods";
import { SOURCE_LABEL, type EnvRow } from "@/views/pod/env-rows";

const ENV_NAME = /^[-._a-zA-Z][-._a-zA-Z0-9]*$/;
const VALUE_FIELD =
  "w-full resize-y rounded-md border bg-transparent px-3 py-2 font-mono text-xs break-all outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50";

/** A row of the environment table; `revealed` is set on expanded `envFrom` secret keys. */
export type EditableRow = EnvRow & { revealed?: RevealedEnv };

/** Rows whose value this dialog can change. */
export function canEditRow(r: EditableRow): boolean {
  return (
    r.source === "value" ||
    r.source === "secret" ||
    r.source === "configmap" ||
    (r.source === "envFrom-secret" && !!r.revealed)
  );
}

/** What is needed to edit one variable, loaded when the dialog opens. */
interface Loaded {
  target: EnvEditTarget;
  value: string;
  /** Why the value can't be changed here, if it can't. */
  blocked?: string;
  /** Builds the change for a new value. */
  change: (value: string) => EnvChange;
}

async function load(podRef: PodRef, container: string, row: EditableRow): Promise<Loaded> {
  const target = await envEditTarget(podRef);
  if (row.source === "value") {
    return { target, value: row.value ?? "", change: (value) => ({ op: "setValue", name: row.name, value }) };
  }
  if (row.source === "configmap") {
    const configMap = row.configMapName ?? "";
    const key = row.key ?? "";
    const found = (await containerConfigValues(podRef, container)).find(
      (x) => !x.fromEnvFrom && x.configMap === configMap && x.key === key,
    );
    return {
      target,
      value: found?.value ?? "",
      blocked: found?.immutable ? `ConfigMap ${configMap} is immutable and can't be changed.` : undefined,
      change: (value) => ({ op: "setConfigMap", configMap, key, value }),
    };
  }
  // Secret-backed: a `secretKeyRef` entry, or one key of an `envFrom` secret.
  const secret = row.revealed?.secret ?? row.secretName ?? "";
  const key = row.revealed?.key ?? row.key ?? "";
  const found =
    row.revealed ??
    (await revealContainerSecrets(podRef, container)).find(
      (x) => !x.fromEnvFrom && x.secret === secret && x.key === key,
    );
  return {
    target,
    value: found?.binary ? "" : (found?.value ?? ""),
    blocked: found?.binary ? "This secret value is binary and can't be edited as text." : undefined,
    change: (value) => ({ op: "setSecret", secret, key, value }),
  };
}

/** Popup to change the value of one environment variable and save it. */
export function EnvRowDialog({
  podRef,
  container,
  row,
  onClose,
}: {
  podRef: PodRef;
  container: Container;
  row: EditableRow;
  /** `saved` is true when the change was applied. */
  onClose: (saved: boolean) => void;
}) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    load(podRef, container.name, row)
      .then((l) => {
        if (cancelled) return;
        setLoaded(l);
        setValue(l.value);
      })
      .catch((err) => !cancelled && setError(errorMessage(err)));
    return () => {
      cancelled = true;
    };
    // The dialog is mounted per row; its inputs don't change while open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const isSecret = row.source === "secret" || row.source === "envFrom-secret";
  const isConfigMap = row.source === "configmap";
  const changed = !!loaded && value !== loaded.value;

  async function save() {
    if (!loaded) return;
    setSaving(true);
    try {
      const result = await updateContainerEnv(podRef, container.name, [loaded.change(value)]);
      toast.success(`Saved ${row.name}`, {
        description: `${result.kind} ${result.name} is restarting its pods with the new value; this pod will go away once its replacement is ready.`,
      });
      onClose(true);
    } catch (err) {
      toast.error(`Could not save ${row.name}`, { description: errorMessage(err) });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !saving && onClose(false)}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="font-mono text-base break-all">{row.name}</DialogTitle>
          <DialogDescription className="flex flex-wrap items-center gap-1.5">
            <Badge variant={isSecret ? "outline" : "secondary"} className="text-[10px]">
              {SOURCE_LABEL[row.source]}
            </Badge>
            {row.ref && <span className="font-mono text-xs break-all">{row.ref}</span>}
            <span>
              · container <span className="font-mono">{container.name}</span>
            </span>
          </DialogDescription>
        </DialogHeader>

        {error ? (
          <p className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs">{error}</p>
        ) : !loaded ? (
          <p className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" /> Loading current value…
          </p>
        ) : (
          <>
            {loaded.blocked ? (
              <p className="rounded-md border px-3 py-2 text-xs text-muted-foreground">{loaded.blocked}</p>
            ) : (
              <textarea
                value={value}
                onChange={(e) => setValue(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && changed && !saving) save();
                }}
                rows={Math.min(10, Math.max(3, value.split("\n").length + 1))}
                aria-label={`Value of ${row.name}`}
                autoFocus
                spellCheck={false}
                autoComplete="off"
                disabled={saving}
                className={VALUE_FIELD}
              />
            )}
            <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
              <li>
                Saving restarts all pods of {loaded.target.kind}{" "}
                <span className="font-mono">{loaded.target.name}</span>.
              </li>
              {isSecret && (
                <li>
                  The value is written to the Secret itself, so any other workload that uses it gets it too (after it
                  restarts).
                </li>
              )}
              {isConfigMap && (
                <li>
                  The value is written to the ConfigMap itself, so any other workload that uses it gets it too (after
                  it restarts).
                </li>
              )}
            </ul>
            {loaded.target.managedBy && (
              <p className="flex items-start gap-2 rounded-md border border-[#fbb315]/40 bg-[#fbb315]/10 px-3 py-2 text-xs">
                <TriangleAlert className="mt-0.5 size-3.5 shrink-0" style={{ color: STATUS_COLORS.warning }} />
                Managed by {loaded.target.managedBy}: this change will be overwritten on its next sync or deploy.
              </p>
            )}
          </>
        )}

        <DialogFooter>
          <Button variant="ghost" onClick={() => onClose(false)} disabled={saving}>
            Cancel
          </Button>
          <Button onClick={save} disabled={!changed || saving || !!loaded?.blocked}>
            {saving && <Loader2 className="animate-spin" />}
            Save and restart
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Popup to add one new `name=value` variable to the container and save it. */
export function EnvAddDialog({
  podRef,
  container,
  existingNames,
  onClose,
}: {
  podRef: PodRef;
  container: Container;
  /** Names already set on the container, to refuse duplicates. */
  existingNames: string[];
  onClose: (saved: boolean) => void;
}) {
  const [target, setTarget] = useState<EnvEditTarget | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    envEditTarget(podRef)
      .then((t) => !cancelled && setTarget(t))
      .catch((err) => !cancelled && setError(errorMessage(err)));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const trimmed = name.trim();
  const nameError = !trimmed
    ? null
    : !ENV_NAME.test(trimmed)
      ? "Use letters, digits, _ - and . only, and don't start with a digit."
      : existingNames.includes(trimmed)
        ? `${trimmed} already exists. Edit it from its row instead.`
        : null;
  const canSave = !!target && !!trimmed && !nameError && !saving;

  async function save() {
    if (!canSave) return;
    setSaving(true);
    try {
      const result = await updateContainerEnv(podRef, container.name, [{ op: "setValue", name: trimmed, value }]);
      toast.success(`Added ${trimmed}`, {
        description: `${result.kind} ${result.name} is restarting its pods with the new variable; this pod will go away once its replacement is ready.`,
      });
      onClose(true);
    } catch (err) {
      toast.error(`Could not add ${trimmed}`, { description: errorMessage(err) });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !saving && onClose(false)}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Add environment variable</DialogTitle>
          <DialogDescription>
            Container <span className="font-mono">{container.name}</span> in{" "}
            <span className="font-mono">{podRef.namespace}</span>.
          </DialogDescription>
        </DialogHeader>

        {error ? (
          <p className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs">{error}</p>
        ) : (
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              save();
            }}
          >
            <div className="space-y-1.5">
              <Label htmlFor="env-add-name" className="text-xs">
                Name
              </Label>
              <Input
                id="env-add-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="NEW_VARIABLE"
                className={`font-mono text-xs ${nameError ? "border-destructive" : ""}`}
                autoFocus
                spellCheck={false}
                autoComplete="off"
                disabled={saving}
                aria-invalid={!!nameError}
              />
              {nameError && <p className="text-xs text-destructive">{nameError}</p>}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="env-add-value" className="text-xs">
                Value
              </Label>
              <textarea
                id="env-add-value"
                value={value}
                onChange={(e) => setValue(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") save();
                }}
                rows={3}
                spellCheck={false}
                autoComplete="off"
                disabled={saving}
                className={VALUE_FIELD}
              />
            </div>
            <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
              <li>
                Saved as a plain value on{" "}
                {target ? (
                  <>
                    {target.kind} <span className="font-mono">{target.name}</span>
                  </>
                ) : (
                  "the owning workload"
                )}
                , not in a Secret. All its pods are restarted.
              </li>
            </ul>
            {target?.managedBy && (
              <p className="flex items-start gap-2 rounded-md border border-[#fbb315]/40 bg-[#fbb315]/10 px-3 py-2 text-xs">
                <TriangleAlert className="mt-0.5 size-3.5 shrink-0" style={{ color: STATUS_COLORS.warning }} />
                Managed by {target.managedBy}: this variable will be removed on its next sync or deploy.
              </p>
            )}
          </form>
        )}

        <DialogFooter>
          <Button variant="ghost" onClick={() => onClose(false)} disabled={saving}>
            Cancel
          </Button>
          <Button onClick={save} disabled={!canSave}>
            {saving && <Loader2 className="animate-spin" />}
            Add and restart
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
