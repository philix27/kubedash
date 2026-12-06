import { useEffect, useMemo, useState } from "react";
import { Popover } from "@base-ui/react/popover";
import type { Pod } from "kubernetes-types/core/v1";
import { Boxes, ChevronDown, Clock, RefreshCw, Search } from "lucide-react";

import { LogViewer } from "@/components/log-viewer";
import { StatusLabel } from "@/components/status";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { podStatus } from "@/features/resource-defs";
import { REFRESH_MS, usePolling } from "@/hooks/use-polling";
import { useReload } from "@/hooks/use-reload";
import { listResources, resourcesKey } from "@/lib/cluster";
import { errorMessage } from "@/lib/credentials";
import { namespaceLogs, type NamespaceLogs } from "@/lib/pods";
import { cn } from "@/lib/utils";

const DURATIONS: { seconds: number; label: string }[] = [
  { seconds: 5 * 60, label: "Last 5 minutes" },
  { seconds: 15 * 60, label: "Last 15 minutes" },
  { seconds: 30 * 60, label: "Last 30 minutes" },
  { seconds: 60 * 60, label: "Last 1 hour" },
  { seconds: 3 * 60 * 60, label: "Last 3 hours" },
  { seconds: 6 * 60 * 60, label: "Last 6 hours" },
  { seconds: 12 * 60 * 60, label: "Last 12 hours" },
  { seconds: 24 * 60 * 60, label: "Last 24 hours" },
];

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * Chooses which pods to read. Nothing ticked means all pods, including ones
 * created later. The choice is applied when the popup closes, so ticking
 * several pods fetches once.
 */
function PodPicker({
  pods,
  selected,
  onChange,
}: {
  pods: Pod[];
  selected: string[];
  onChange: (names: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState("");

  const names = useMemo(() => pods.map((p) => p.metadata?.name ?? "").filter(Boolean).sort(), [pods]);
  const q = query.trim().toLowerCase();
  const shown = names.filter((n) => n.toLowerCase().includes(q));
  const byName = useMemo(() => new Map(pods.map((p) => [p.metadata?.name ?? "", p])), [pods]);

  function onOpenChange(next: boolean) {
    if (next) {
      setDraft(new Set(selected));
      setQuery("");
    } else {
      const chosen = [...draft].sort();
      if (chosen.join("\n") !== [...selected].sort().join("\n")) onChange(chosen);
    }
    setOpen(next);
  }

  const toggle = (name: string, on: boolean) =>
    setDraft((prev) => {
      const next = new Set(prev);
      if (on) next.add(name);
      else next.delete(name);
      return next;
    });

  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger render={<Button variant="outline" size="sm" className="max-w-64" />}>
        <Boxes />
        <span className="truncate">
          {selected.length === 0
            ? `All pods (${names.length})`
            : selected.length === 1
              ? selected[0]
              : `${selected.length} of ${names.length} pods`}
        </span>
        <ChevronDown className="text-muted-foreground" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="bottom" align="start" sideOffset={6} className="isolate z-50">
          <Popover.Popup
            aria-label="Pods to show"
            className="flex max-h-[28rem] w-96 origin-(--transform-origin) flex-col rounded-lg border bg-popover text-sm text-popover-foreground shadow-lg outline-none transition-[opacity,scale] duration-150 data-ending-style:scale-95 data-ending-style:opacity-0 data-starting-style:scale-95 data-starting-style:opacity-0"
          >
            <div className="relative border-b p-2">
              <Search className="pointer-events-none absolute top-1/2 left-4.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Filter pods…"
                className="h-7 pl-8 text-xs"
                spellCheck={false}
                autoComplete="off"
                autoFocus
              />
            </div>
            <div className="flex items-center justify-between px-3 py-1.5 text-xs text-muted-foreground">
              <span>{draft.size === 0 ? "All pods" : `${draft.size} selected`}</span>
              <span className="flex gap-1">
                {q && shown.length > 0 && (
                  <Button variant="ghost" size="xs" onClick={() => setDraft(new Set([...draft, ...shown]))}>
                    Select matches
                  </Button>
                )}
                <Button variant="ghost" size="xs" disabled={draft.size === 0} onClick={() => setDraft(new Set())}>
                  All pods
                </Button>
              </span>
            </div>
            <ul className="min-h-0 flex-1 overflow-y-auto px-1 pb-1">
              {shown.map((name) => {
                const pod = byName.get(name);
                return (
                  <li key={name}>
                    <label className="flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-xs hover:bg-muted">
                      <Checkbox checked={draft.has(name)} onCheckedChange={(on) => toggle(name, on === true)} />
                      <span className="min-w-0 flex-1 truncate font-mono" title={name}>
                        {name}
                      </span>
                      {pod && <StatusLabel {...podStatus(pod)} className="shrink-0 text-muted-foreground" />}
                    </label>
                  </li>
                );
              })}
              {shown.length === 0 && (
                <li className="px-2 py-3 text-center text-xs text-muted-foreground">
                  {names.length === 0 ? "No pods in this namespace." : "No pod matches."}
                </li>
              )}
            </ul>
            <div className="flex justify-end border-t p-2">
              <Button size="sm" onClick={() => onOpenChange(false)}>
                Show logs
              </Button>
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** Recent logs of every pod and container in a namespace, in one timeline. */
export function LogsView({ namespace }: { namespace?: string }) {
  const [seconds, setSeconds] = useState(30 * 60);
  /** Pod names to show; empty means all. */
  const [selected, setSelected] = useState<string[]>([]);
  const [logs, setLogs] = useState<NamespaceLogs | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fetchedAt, setFetchedAt] = useState<Date | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  useReload(() => setReloadKey((k) => k + 1));

  const pods = usePolling(
    () => (namespace ? listResources<Pod>("pods", namespace) : Promise.resolve([])),
    [namespace],
    REFRESH_MS,
    namespace ? resourcesKey("pods", namespace) : undefined,
  );

  // A selection belongs to its namespace.
  useEffect(() => {
    setSelected([]);
    setLogs(null);
  }, [namespace]);

  const selectedKey = selected.join("\n");
  useEffect(() => {
    if (!namespace) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    namespaceLogs(namespace, seconds, selected)
      .then((result) => {
        if (cancelled) return;
        setLogs(result);
        setFetchedAt(new Date());
      })
      .catch((err) => {
        if (cancelled) return;
        setLogs(null);
        setError(errorMessage(err));
      })
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [namespace, seconds, selectedKey, reloadKey]);

  // Short workload names in the column; full pod names on hover and in the filter.
  const lineSources = useMemo(
    () => (logs ? logs.lineSources.map((i) => logs.sourceLabels[i] ?? "") : undefined),
    [logs],
  );
  const lineSourceDetails = useMemo(
    () => (logs ? logs.lineSources.map((i) => logs.sources[i] ?? "") : undefined),
    [logs],
  );

  if (!namespace) {
    return (
      <div className="flex h-full items-center justify-center">
        <p className="max-w-sm text-center text-sm text-muted-foreground">
          Logs are read one namespace at a time. Pick a namespace with the switcher at the top right.
        </p>
      </div>
    );
  }

  const duration = DURATIONS.find((d) => d.seconds === seconds)!;
  const status = error ? (
    <StatusLabel tone="critical" label={error} />
  ) : loading && !logs ? (
    "Loading…"
  ) : logs ? (
    <span className="inline-flex items-center gap-3">
      <span>
        {plural(logs.pods, "pod")}, {plural(logs.containers, "container")} · {duration.label.toLowerCase()}
        {fetchedAt && ` · fetched ${fetchedAt.toLocaleTimeString()}`}
      </span>
      {logs.truncated && (
        <span title="A container or the whole view reached its line limit. Older lines are left out; pick a shorter period or fewer pods to see them.">
          <StatusLabel tone="warning" label="Older lines left out" />
        </span>
      )}
      {logs.skipped.length > 0 && (
        <span title={logs.skipped.join("\n")}>
          <StatusLabel tone="neutral" label={`${plural(logs.skipped.length, "container")} not read`} />
        </span>
      )}
    </span>
  ) : null;

  return (
    <div className="flex h-full min-h-96 flex-col">
      <LogViewer
        lines={logs?.lines ?? []}
        lineSources={lineSources}
        lineSourceDetails={lineSourceDetails}
        title={`${namespace} · logs`}
        status={status}
        emptyText={
          error ?? (loading ? "Loading…" : `No log output in the ${duration.label.toLowerCase()}.`)
        }
        toolbar={
          <>
            <Select value={String(seconds)} onValueChange={(v) => v && setSeconds(Number(v))}>
              <SelectTrigger size="sm" className="w-44">
                <Clock className="size-3.5 text-muted-foreground" />
                <SelectValue>{(v: string) => DURATIONS.find((d) => String(d.seconds) === v)?.label}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {DURATIONS.map((d) => (
                  <SelectItem key={d.seconds} value={String(d.seconds)}>
                    {d.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <PodPicker pods={pods.data ?? []} selected={selected} onChange={setSelected} />
            <Button variant="ghost" size="sm" onClick={() => setReloadKey((k) => k + 1)} disabled={loading}>
              <RefreshCw className={cn(loading && "animate-spin")} /> Refresh
            </Button>
          </>
        }
      />
    </div>
  );
}
