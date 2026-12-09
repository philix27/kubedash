import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { Container, ContainerStatus, Pod, Probe } from "kubernetes-types/core/v1";
import {
  Box,
  Copy,
  Download,
  Eye,
  EyeOff,
  FileInput,
  HardDrive,
  HeartPulse,
  KeyRound,
  Loader2,
  Network,
  Pencil,
  Plus,
  Search,
  SquareTerminal,
  Variable,
} from "lucide-react";
import { toast } from "sonner";

import { STATUS_COLORS, StatusLabel, type Tone } from "@/components/status";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { usePolling } from "@/hooks/use-polling";
import { age, formatBytes, formatCores, formatPercent, parseCpu, parseMemory } from "@/lib/cluster";
import { errorMessage } from "@/lib/credentials";
import {
  containerConfigValues,
  envEditTarget,
  exportContainerEnv,
  isDevOrStaging,
  podMetrics,
  revealContainerSecrets,
  type ConfigEnv,
  type EnvEditTarget,
  type PodRef,
  type RevealedEnv,
} from "@/lib/pods";
import { EnvEditor } from "@/views/pod/env-editor";
import { canEditRow, EnvAddDialog, EnvRowDialog, type EditableRow } from "@/views/pod/env-row-dialog";
import { SecretImportDialog } from "@/views/pod/secret-import-dialog";
import { cn } from "@/lib/utils";
import { envRows, SOURCE_LABEL } from "@/views/pod/env-rows";

const mono = "font-mono text-xs";
const SERIES = "#338ced";

async function copyText(text: string, what: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(`Copied ${what}`);
  } catch (err) {
    toast.error("Could not copy", { description: String(err) });
  }
}

function since(ts?: string) {
  return ts ? `${age(ts)} ago` : undefined;
}

function Section({
  icon: Icon,
  title,
  aside,
  children,
  className,
}: {
  icon: typeof Box;
  title: string;
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={cn("rounded-lg border bg-muted/10", className)}>
      <header className="flex min-h-10 items-center justify-between gap-3 border-b px-3 py-2">
        <h4 className="flex items-center gap-2 text-sm font-medium">
          <Icon className="size-4 text-muted-foreground" />
          {title}
        </h4>
        {aside}
      </header>
      <div className="p-3">{children}</div>
    </section>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="text-sm text-muted-foreground">{children}</p>;
}

// --- state & resources ------------------------------------------------------

function containerState(st?: ContainerStatus): { tone: Tone; label: string } {
  if (!st) return { tone: "neutral", label: "Not started" };
  if (st.state?.running) {
    return st.ready
      ? { tone: "good", label: `Running · started ${since(st.state.running.startedAt) ?? "?"}` }
      : { tone: "warning", label: "Running, not ready" };
  }
  if (st.state?.waiting) {
    const r = st.state.waiting.reason ?? "Waiting";
    return { tone: r === "ContainerCreating" || r === "PodInitializing" ? "warning" : "critical", label: r };
  }
  if (st.state?.terminated) {
    const t = st.state.terminated;
    return {
      tone: t.exitCode === 0 ? "neutral" : "critical",
      label: `${t.reason ?? "Terminated"} · exit ${t.exitCode}`,
    };
  }
  return { tone: "neutral", label: "Unknown" };
}

/** Usage against the limit (or the request when there is no limit). */
function ResourceMeter({
  label,
  usage,
  request,
  limit,
  format,
}: {
  label: string;
  usage: number | null;
  request: number | null;
  limit: number | null;
  format: (v: number) => string;
}) {
  const cap = limit ?? request;
  const fraction = usage !== null && cap ? usage / cap : null;
  const tone: Tone | null =
    fraction === null ? null : fraction >= 0.9 ? "critical" : fraction >= 0.75 ? "warning" : null;
  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="font-medium">{label}</span>
        <span className="text-muted-foreground tabular-nums">
          {usage !== null ? format(usage) : "no metrics"}
          {fraction !== null && ` · ${formatPercent(fraction)} of ${limit ? "limit" : "request"}`}
        </span>
      </div>
      <div className="h-2 overflow-hidden rounded-[4px] bg-muted" role="meter" aria-label={`${label} usage`}>
        {fraction !== null && (
          <div
            className="h-full rounded-[4px]"
            style={{ width: `${Math.min(100, fraction * 100)}%`, background: SERIES }}
          />
        )}
      </div>
      <div className="flex justify-between text-[11px] text-muted-foreground tabular-nums">
        <span>request {request !== null ? format(request) : "—"}</span>
        <span className="flex items-center gap-2">
          {tone && <StatusLabel tone={tone} label={tone === "critical" ? "Near limit" : "High"} />}
          limit {limit !== null ? format(limit) : "none"}
        </span>
      </div>
    </div>
  );
}

// --- probes -----------------------------------------------------------------

function ProbeRow({ kind, probe }: { kind: string; probe?: Probe }) {
  if (!probe) {
    return (
      <div className="flex items-center gap-3 py-1.5 text-sm">
        <span className="w-20 shrink-0 text-muted-foreground">{kind}</span>
        <span className="text-muted-foreground">not configured</span>
      </div>
    );
  }
  const [type, target] = probe.httpGet
    ? [
        "HTTP",
        `${probe.httpGet.scheme === "HTTPS" ? "https" : "http"}://:${probe.httpGet.port}${probe.httpGet.path ?? "/"}`,
      ]
    : probe.tcpSocket
      ? ["TCP", `:${probe.tcpSocket.port}`]
      : probe.grpc
        ? ["gRPC", `:${probe.grpc.port}`]
        : probe.exec
          ? ["exec", probe.exec.command?.join(" ") ?? ""]
          : ["?", ""];
  return (
    <div className="flex items-start gap-3 py-1.5 text-sm">
      <span className="w-20 shrink-0 text-muted-foreground">{kind}</span>
      <div className="min-w-0 space-y-0.5">
        <div className="flex items-center gap-2">
          <Badge variant="secondary" className="font-mono text-[10px]">
            {type}
          </Badge>
          <span className={cn(mono, "break-all")}>{target}</span>
        </div>
        <div className="text-xs text-muted-foreground">
          delay {probe.initialDelaySeconds ?? 0}s · every {probe.periodSeconds ?? 10}s · timeout{" "}
          {probe.timeoutSeconds ?? 1}s · fails after {probe.failureThreshold ?? 3}
        </div>
      </div>
    </div>
  );
}

// --- environment ------------------------------------------------------------

function MaskedValue() {
  return (
    <span className="inline-flex items-center gap-1.5 text-muted-foreground">
      <KeyRound className="size-3.5" />
      <span className="tracking-widest select-none">••••••••</span>
    </span>
  );
}

function ValueCell({ value, binary, label }: { value: string; binary?: boolean; label: string }) {
  return (
    <div className="group/value flex items-start gap-1">
      <span className={cn(mono, "max-h-24 min-w-0 flex-1 overflow-auto break-all whitespace-pre-wrap")}>
        {value === "" ? <span className="text-muted-foreground italic">empty</span> : value}
      </span>
      {binary && (
        <Badge variant="outline" className="shrink-0 text-[10px]">
          base64
        </Badge>
      )}
      {value !== "" && (
        <Button
          variant="ghost"
          size="icon-xs"
          className="shrink-0 opacity-0 group-hover/value:opacity-100"
          title={`Copy ${label}`}
          onClick={() => copyText(value, label)}
        >
          <Copy />
        </Button>
      )}
    </div>
  );
}

function EnvironmentSection({
  container,
  podRef,
  init = false,
}: {
  container: Container;
  podRef: PodRef;
  init?: boolean;
}) {
  const rows = useMemo(() => envRows(container), [container]);
  const dev = isDevOrStaging(podRef.namespace);
  const hasSecrets = rows.some((r) => r.source === "secret" || r.source === "envFrom-secret");
  const [query, setQuery] = useState("");
  const [revealed, setRevealed] = useState<RevealedEnv[] | null>(null);
  const [revealing, setRevealing] = useState(false);
  const hasConfigMaps = rows.some((r) => r.source === "configmap" || r.source === "envFrom-configmap");
  /** Current values of configmap-backed variables, loaded for editing. */
  const [configValues, setConfigValues] = useState<ConfigEnv[]>([]);
  /** Set while editing: where the changes will be written. */
  const [editTarget, setEditTarget] = useState<EnvEditTarget | null>(null);
  const [preparingEdit, setPreparingEdit] = useState(false);
  /** The "add variable" popup is open. */
  const [adding, setAdding] = useState(false);
  /** The "import keys into Secret" popup is open. */
  const [importing, setImporting] = useState(false);

  /** Row being edited in the popup. */
  const [editingRow, setEditingRow] = useState<EditableRow | null>(null);
  const [exporting, setExporting] = useState(false);

  /** The backend asks for Touch ID / password, then where to save. */
  async function exportEnv() {
    setExporting(true);
    try {
      const result = await exportContainerEnv(podRef, container.name);
      if (!result) return; // cancelled
      const skipped = result.skipped ? `, ${result.skipped} left as comments` : "";
      toast.success(`Exported ${result.variables} variable${result.variables === 1 ? "" : "s"}${skipped}`, {
        description:
          result.path + (result.secretsIncluded ? " · contains secret values in plain text, keep it private." : ""),
      });
    } catch (err) {
      toast.error("Could not export environment variables", { description: errorMessage(err) });
    } finally {
      setExporting(false);
    }
  }

  // Leave edit mode when switching pods / containers.
  useEffect(() => () => setEditTarget(null), [podRef.namespace, podRef.name, container.name]);

  // Forget revealed values when the container changes or the tab closes.
  useEffect(() => () => setRevealed(null), [podRef.namespace, podRef.name, container.name]);

  async function toggleReveal(on: boolean) {
    if (!on) {
      setRevealed(null);
      return;
    }
    setRevealing(true);
    try {
      setRevealed(await revealContainerSecrets(podRef, container.name));
    } catch (err) {
      toast.error("Could not reveal secret values", { description: errorMessage(err) });
      setRevealed(null);
    } finally {
      setRevealing(false);
    }
  }

  /** Edit mode needs the owning workload and (for secret / configmap rows) current values. */
  async function startEdit() {
    setPreparingEdit(true);
    try {
      const target = await envEditTarget(podRef);
      if (hasSecrets && !revealed) setRevealed(await revealContainerSecrets(podRef, container.name));
      setConfigValues(hasConfigMaps ? await containerConfigValues(podRef, container.name) : []);
      setEditTarget(target);
    } catch (err) {
      toast.error("Can't edit these variables", { description: errorMessage(err) });
    } finally {
      setPreparingEdit(false);
    }
  }

  function stopEdit() {
    setEditTarget(null);
    setRevealed(null);
  }

  const byKey = new Map((revealed ?? []).filter((r) => !r.fromEnvFrom).map((r) => [`${r.secret}/${r.key}`, r]));

  // With values revealed, expand `envFrom` secrets into one row per key.
  const displayRows: EditableRow[] = rows.flatMap((r) => {
    if (r.source === "envFrom-secret" && revealed) {
      const keys = revealed.filter((x) => x.fromEnvFrom && x.secret === r.ref);
      if (keys.length)
        return keys.map((k) => ({ name: k.name, source: r.source, ref: `${k.secret} · ${k.key}`, revealed: k }));
    }
    if (r.source === "secret" && revealed && r.secretKey) return [{ ...r, revealed: byKey.get(r.secretKey) }];
    return [r];
  });

  const q = query.trim().toLowerCase();
  const filtered = q
    ? displayRows.filter(
        (r) =>
          r.name.toLowerCase().includes(q) ||
          r.ref?.toLowerCase().includes(q) ||
          r.value?.toLowerCase().includes(q) ||
          r.revealed?.value?.toLowerCase().includes(q),
      )
    : displayRows;

  return (
    <Section
      icon={Variable}
      title={`${container.name}${init ? " (init)" : ""} · ${rows.length} variable${rows.length === 1 ? "" : "s"}`}
      aside={
        <div className="flex flex-wrap items-center justify-end gap-3">
          {editTarget ? (
            <Badge variant="outline" className="gap-1.5" style={{ borderColor: `${STATUS_COLORS.warning}80` }}>
              <Pencil className="size-3" /> Editing
            </Badge>
          ) : (
            <>
              {rows.length > 6 && (
                <div className="relative w-48">
                  <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Filter…"
                    className="h-7 pl-7 text-xs"
                  />
                </div>
              )}
              {hasSecrets &&
                (dev ? (
                  <Label className="flex items-center gap-2 text-xs font-normal">
                    {revealing ? (
                      <Loader2 className="size-3.5 animate-spin" />
                    ) : revealed ? (
                      <Eye className="size-3.5" style={{ color: STATUS_COLORS.warning }} />
                    ) : (
                      <EyeOff className="size-3.5 text-muted-foreground" />
                    )}
                    Show secret values
                    <Switch size="sm" checked={revealed !== null} disabled={revealing} onCheckedChange={toggleReveal} />
                  </Label>
                ) : (
                  <span
                    className="flex items-center gap-1.5 text-xs text-muted-foreground"
                    title="Secret values can only be revealed for pods in dev and staging namespaces (a name part that is “dev” or “staging”, e.g. dev, payments-dev, staging)."
                  >
                    <EyeOff className="size-3.5" /> Secrets hidden (not a dev or staging namespace)
                  </span>
                ))}
              <Button
                variant="outline"
                size="xs"
                onClick={exportEnv}
                disabled={exporting || rows.length === 0}
                title="Save as a .env file. Asks for Touch ID or your Mac password first."
              >
                {exporting ? <Loader2 className="animate-spin" /> : <Download />} Export
              </Button>
              {dev && (
                <>
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={() => setAdding(true)}
                    title="Add a new environment variable"
                  >
                    <Plus /> Add
                  </Button>
                  {hasSecrets && (
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={() => setImporting(true)}
                      title="Add or update keys of a Secret from pasted JSON or .env text"
                    >
                      <FileInput /> Import to Secret
                    </Button>
                  )}
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={startEdit}
                    disabled={preparingEdit}
                  >
                    {preparingEdit ? <Loader2 className="animate-spin" /> : <Pencil />} Edit
                  </Button>
                </>
              )}
            </>
          )}
        </div>
      }
    >
      {editTarget ? (
        <EnvEditor
          container={container}
          podRef={podRef}
          rows={rows}
          revealed={revealed}
          configValues={configValues}
          target={editTarget}
          onCancel={stopEdit}
          onApplied={stopEdit}
        />
      ) : (
        <>
          {revealed && (
            <p className="mb-3 flex items-center gap-2 rounded-md border border-[#fbb315]/40 bg-[#fbb315]/10 px-3 py-2 text-xs">
              <Eye className="size-3.5 shrink-0" style={{ color: STATUS_COLORS.warning }} />
              Secret values are visible. They are hidden again when you turn this off or leave the tab.
            </p>
          )}
          {rows.length === 0 ? (
            <Empty>No environment variables.</Empty>
          ) : filtered.length === 0 ? (
            <Empty>No variables match.</Empty>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-[30%]">Name</TableHead>
                  <TableHead>Value</TableHead>
                  <TableHead className="w-[25%]">Source</TableHead>
                  {dev && <TableHead className="w-10" />}
                </TableRow>
              </TableHeader>
              <TableBody>
                {filtered.map((r, i) => (
                  <TableRow key={`${r.name}-${i}`}>
                    <TableCell className={cn(mono, "align-top font-medium break-all whitespace-normal")}>
                      {r.name}
                    </TableCell>
                    <TableCell className="align-top whitespace-normal">
                      {r.source === "value" ? (
                        <ValueCell value={r.value ?? ""} label={r.name} />
                      ) : r.source === "secret" || r.source === "envFrom-secret" ? (
                        r.revealed ? (
                          r.revealed.value === null ? (
                            <span className="text-xs text-muted-foreground italic">secret or key not found</span>
                          ) : (
                            <ValueCell value={r.revealed.value} binary={r.revealed.binary} label={r.name} />
                          )
                        ) : (
                          <MaskedValue />
                        )
                      ) : (
                        <span className="text-xs text-muted-foreground">resolved at runtime</span>
                      )}
                    </TableCell>
                    <TableCell className="align-top whitespace-normal">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge
                          variant={r.source.includes("secret") ? "outline" : "secondary"}
                          className={cn("text-[10px]", r.source.includes("secret") && "border-[#fbb315]/50")}
                        >
                          {SOURCE_LABEL[r.source]}
                        </Badge>
                        {r.ref && <span className={cn(mono, "break-all text-muted-foreground")}>{r.ref}</span>}
                      </div>
                    </TableCell>
                    {dev && (
                      <TableCell className="text-right align-top">
                        {canEditRow(r) && (
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            title={`Edit ${r.name}`}
                            aria-label={`Edit ${r.name}`}
                            onClick={() => setEditingRow(r)}
                          >
                            <Pencil />
                          </Button>
                        )}
                      </TableCell>
                    )}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </>
      )}
      {importing && (
        <SecretImportDialog
          container={container}
          podRef={podRef}
          onClose={(applied) => {
            setImporting(false);
            // Shown values may be stale now.
            if (applied) setRevealed(null);
          }}
        />
      )}
      {adding && (
        <EnvAddDialog
          podRef={podRef}
          container={container}
          existingNames={rows.filter((r) => !r.source.startsWith("envFrom")).map((r) => r.name)}
          onClose={() => setAdding(false)}
        />
      )}
      {editingRow && (
        <EnvRowDialog
          podRef={podRef}
          container={container}
          row={editingRow}
          onClose={(saved) => {
            setEditingRow(null);
            // Values shown were read before the change.
            if (saved) setRevealed(null);
          }}
        />
      )}
    </Section>
  );
}

// --- container card ---------------------------------------------------------

function ContainerCard({
  container,
  status,
  init,
  usage,
}: {
  container: Container;
  status?: ContainerStatus;
  init: boolean;
  usage?: { cpu: number; memory: number };
}) {
  const state = containerState(status);
  const last = status?.lastState?.terminated;
  const req = container.resources?.requests ?? {};
  const lim = container.resources?.limits ?? {};
  const command = [...(container.command ?? []), ...(container.args ?? [])];

  return (
    <Card>
      <CardHeader className="gap-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted">
              <Box className="size-4" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h3 className="truncate font-semibold">{container.name}</h3>
                {init && <Badge variant="outline">init</Badge>}
              </div>
              <StatusLabel {...state} className="text-sm" />
            </div>
          </div>
          <div className="flex items-center gap-4 text-sm">
            <div className="text-right">
              <div className="text-xs text-muted-foreground">Restarts</div>
              <div className="font-semibold tabular-nums">{status?.restartCount ?? 0}</div>
            </div>
            <div className="text-right">
              <div className="text-xs text-muted-foreground">Ready</div>
              <div className="font-semibold">{status?.ready ? "Yes" : "No"}</div>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2 rounded-md border bg-muted/30 px-3 py-1.5">
          <span className="shrink-0 text-xs text-muted-foreground">Image</span>
          <span className={cn(mono, "min-w-0 flex-1 truncate")} title={status?.imageID || container.image}>
            {container.image}
          </span>
          <Badge variant="secondary" className="shrink-0 text-[10px]">
            {container.imagePullPolicy ?? "IfNotPresent"}
          </Badge>
          <Button
            variant="ghost"
            size="icon-xs"
            title="Copy image"
            onClick={() => copyText(container.image ?? "", "image")}
          >
            <Copy />
          </Button>
        </div>

        {last && (
          <div className="rounded-md border border-[#dc3c3d]/40 bg-[#dc3c3d]/10 px-3 py-2 text-xs">
            <StatusLabel
              tone="critical"
              label={`Last terminated: ${last.reason ?? "Terminated"} · exit ${last.exitCode} · ${since(last.finishedAt) ?? ""}`}
            />
            {last.message && <p className="mt-1 whitespace-pre-wrap text-muted-foreground">{last.message}</p>}
          </div>
        )}
      </CardHeader>

      <CardContent className="space-y-4">
        <div className="grid gap-4 rounded-lg border bg-muted/10 p-3 md:grid-cols-2">
          <ResourceMeter
            label="CPU"
            usage={usage?.cpu ?? null}
            request={parseCpu(req.cpu)}
            limit={parseCpu(lim.cpu)}
            format={formatCores}
          />
          <ResourceMeter
            label="Memory"
            usage={usage?.memory ?? null}
            request={parseMemory(req.memory)}
            limit={parseMemory(lim.memory)}
            format={formatBytes}
          />
        </div>

        <div className="grid gap-4 xl:grid-cols-2">
          <Section icon={Network} title="Ports">
            {container.ports?.length ? (
              <div className="flex flex-wrap gap-2">
                {container.ports.map((p) => (
                  <Badge
                    key={`${p.containerPort}/${p.protocol}`}
                    variant="outline"
                    className="h-auto gap-1.5 py-1 font-mono text-xs font-normal"
                  >
                    {p.name && <span className="text-muted-foreground">{p.name}</span>}
                    {p.containerPort}/{p.protocol ?? "TCP"}
                    {p.hostPort && <span className="text-muted-foreground">→ host {p.hostPort}</span>}
                  </Badge>
                ))}
              </div>
            ) : (
              <Empty>No ports declared.</Empty>
            )}
          </Section>

          <Section icon={SquareTerminal} title="Command">
            {command.length ? (
              <pre className="max-h-32 overflow-auto dark rounded-md bg-[#161618] p-2 font-mono text-foreground dark:bg-black/40 text-xs break-all whitespace-pre-wrap">
                {command.join(" ")}
              </pre>
            ) : (
              <Empty>Image default entrypoint.</Empty>
            )}
            {container.workingDir && (
              <p className="mt-2 text-xs text-muted-foreground">
                working dir <span className={mono}>{container.workingDir}</span>
              </p>
            )}
          </Section>

          <Section icon={HeartPulse} title="Health checks">
            <div className="divide-y">
              <ProbeRow kind="Liveness" probe={container.livenessProbe} />
              <ProbeRow kind="Readiness" probe={container.readinessProbe} />
              {container.startupProbe && <ProbeRow kind="Startup" probe={container.startupProbe} />}
            </div>
          </Section>

          <Section icon={HardDrive} title={`Volume mounts (${container.volumeMounts?.length ?? 0})`}>
            {container.volumeMounts?.length ? (
              <div className="divide-y">
                {container.volumeMounts.map((m) => (
                  <div key={m.mountPath} className="flex items-center justify-between gap-3 py-1.5">
                    <span className={cn(mono, "min-w-0 break-all")}>{m.mountPath}</span>
                    <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                      {m.name}
                      {m.subPath && `/${m.subPath}`}
                      {m.readOnly && (
                        <Badge variant="secondary" className="text-[10px]">
                          ro
                        </Badge>
                      )}
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <Empty>No volumes mounted.</Empty>
            )}
          </Section>
        </div>
      </CardContent>
    </Card>
  );
}

/** Environment variables of every container, one section each. */
export function EnvironmentTab({ pod, podRef }: { pod: Pod; podRef: PodRef }) {
  return (
    <div className="space-y-4">
      {(pod.spec?.initContainers ?? []).map((c) => (
        <EnvironmentSection key={`init-${c.name}`} container={c} podRef={podRef} init />
      ))}
      {(pod.spec?.containers ?? []).map((c) => (
        <EnvironmentSection key={c.name} container={c} podRef={podRef} />
      ))}
    </div>
  );
}

export function ContainersTab({ pod, podRef }: { pod: Pod; podRef: PodRef }) {
  const metrics = usePolling(() => podMetrics(podRef), [podRef.namespace, podRef.name]);
  const statuses = pod.status?.containerStatuses ?? [];
  const initStatuses = pod.status?.initContainerStatuses ?? [];
  return (
    <div className="space-y-4">
      {(pod.spec?.initContainers ?? []).map((c) => (
        <ContainerCard
          key={`init-${c.name}`}
          container={c}
          init
          status={initStatuses.find((s) => s.name === c.name)}
        />
      ))}
      {(pod.spec?.containers ?? []).map((c) => (
        <ContainerCard
          key={c.name}
          container={c}
          init={false}
          status={statuses.find((s) => s.name === c.name)}
          usage={metrics.data?.find((m) => m.name === c.name)}
        />
      ))}
    </div>
  );
}
