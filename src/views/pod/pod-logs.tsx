import { useEffect, useRef, useState } from "react";
import type { Pod } from "kubernetes-types/core/v1";
import { Loader2, Pause, Play, RefreshCw, Trash2 } from "lucide-react";

import { LogViewer } from "@/components/log-viewer";
import { StatusLabel } from "@/components/status";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useReload } from "@/hooks/use-reload";
import { errorMessage } from "@/lib/credentials";
import { podLogs, streamLogs, type PodRef } from "@/lib/pods";

/** Keep at most this many lines of a live stream in memory. */
const MAX_LIVE_LINES = 20_000;
const TAIL_OPTIONS = [100, 500, 1000, 5000];

interface ContainerOption {
  name: string;
  init: boolean;
  restarts: number;
}

export function containerOptions(pod: Pod): ContainerOption[] {
  const restarts = (name: string) =>
    [...(pod.status?.containerStatuses ?? []), ...(pod.status?.initContainerStatuses ?? [])].find(
      (s) => s.name === name,
    )?.restartCount ?? 0;
  return [
    ...(pod.spec?.containers ?? []).map((c) => ({ name: c.name, init: false, restarts: restarts(c.name) })),
    ...(pod.spec?.initContainers ?? []).map((c) => ({ name: c.name, init: true, restarts: restarts(c.name) })),
  ];
}

function ContainerSelect({
  options,
  value,
  onChange,
}: {
  options: ContainerOption[];
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <Select value={value} onValueChange={(v) => v && onChange(v as string)}>
      <SelectTrigger size="sm" className="w-52">
        <SelectValue>{(v: string) => v}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        {options.map((o) => (
          <SelectItem key={o.name} value={o.name}>
            {o.name}
            {o.init && <span className="text-xs text-muted-foreground">init</span>}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function Toggle({ label, checked, onChange, disabled }: { label: string; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <Label className="flex items-center gap-2 text-xs font-normal">
      <Switch size="sm" checked={checked} onCheckedChange={onChange} disabled={disabled} />
      {label}
    </Label>
  );
}

type StreamStatus = "connecting" | "streaming" | "ended" | "error";

/** Follows the selected container's logs as they are written. */
export function LiveLogsTab({ pod, podRef }: { pod: Pod; podRef: PodRef }) {
  const options = containerOptions(pod);
  const [container, setContainer] = useState(options[0]?.name ?? "");
  const [paused, setPaused] = useState(false);
  const [restartKey, setRestartKey] = useState(0);
  const [lines, setLines] = useState<string[]>([]);
  const [status, setStatus] = useState<StreamStatus>("connecting");
  const [error, setError] = useState<string | null>(null);
  // Lines received while paused, shown on resume.
  const held = useRef<string[]>([]);
  const [heldCount, setHeldCount] = useState(0);
  const pausedRef = useRef(paused);
  pausedRef.current = paused;

  useEffect(() => {
    if (!container) return;
    let cancelled = false;
    let stop: (() => Promise<void>) | undefined;
    setLines([]);
    held.current = [];
    setHeldCount(0);
    setStatus("connecting");
    setError(null);

    const append = (incoming: string[]) =>
      setLines((prev) => {
        const next = prev.concat(incoming);
        return next.length > MAX_LIVE_LINES ? next.slice(next.length - MAX_LIVE_LINES) : next;
      });

    // Always ask for timestamps: the viewer shows them in their own column.
    streamLogs(podRef, { container, tailLines: 200, timestamps: true }, (e) => {
      if (cancelled) return;
      if (e.event === "lines") {
        if (pausedRef.current) {
          held.current.push(...e.data);
          setHeldCount(held.current.length);
        } else append(e.data);
      } else if (e.event === "end") {
        setStatus("ended");
      } else {
        setStatus("error");
        setError(e.data);
      }
    })
      .then((s) => {
        if (cancelled) s();
        else {
          stop = s;
          setStatus((st) => (st === "connecting" ? "streaming" : st));
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setStatus("error");
        setError(errorMessage(err));
      });

    return () => {
      cancelled = true;
      stop?.();
    };
  }, [podRef.namespace, podRef.name, container, restartKey]);

  function togglePause() {
    if (paused && held.current.length) {
      const flushed = held.current;
      held.current = [];
      setHeldCount(0);
      setLines((prev) => prev.concat(flushed).slice(-MAX_LIVE_LINES));
    }
    setPaused((p) => !p);
  }

  const statusLabel =
    status === "connecting" ? (
      <span className="inline-flex items-center gap-1">
        <Loader2 className="size-3 animate-spin" /> Connecting…
      </span>
    ) : status === "streaming" ? (
      <StatusLabel tone={paused ? "warning" : "good"} label={paused ? `Paused (${heldCount} new lines)` : "Live"} />
    ) : status === "ended" ? (
      <StatusLabel tone="neutral" label="Stream ended (container stopped)" />
    ) : (
      <StatusLabel tone="critical" label={`Error: ${error}`} />
    );

  return (
    <div className="flex h-[calc(100vh-15rem)] min-h-96 flex-col">
      <LogViewer
        lines={lines}
        title={`${podRef.name} / ${container} · live`}
        status={statusLabel}
        emptyText={status === "connecting" ? "Connecting…" : "Waiting for log output…"}
        toolbar={
          <>
            <ContainerSelect options={options} value={container} onChange={setContainer} />
            <Button variant="outline" size="sm" onClick={togglePause} disabled={status !== "streaming"}>
              {paused ? <Play /> : <Pause />} {paused ? "Resume" : "Pause"}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setLines([])} title="Clear the view (stream continues)">
              <Trash2 /> Clear
            </Button>
            {(status === "ended" || status === "error") && (
              <Button variant="ghost" size="sm" onClick={() => setRestartKey((k) => k + 1)}>
                <RefreshCw /> Reconnect
              </Button>
            )}
          </>
        }
      />
    </div>
  );
}

/** Snapshot of a container's logs, including the previous (crashed) instance. */
export function ContainerLogsTab({ pod, podRef }: { pod: Pod; podRef: PodRef }) {
  const options = containerOptions(pod);
  const [container, setContainer] = useState(options[0]?.name ?? "");
  const [previous, setPrevious] = useState(false);
  const [tailLines, setTailLines] = useState(1000);
  const [lines, setLines] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fetchedAt, setFetchedAt] = useState<Date | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  useReload(() => setReloadKey((k) => k + 1));

  const selected = options.find((o) => o.name === container);
  const canPrevious = (selected?.restarts ?? 0) > 0;

  useEffect(() => {
    if (!canPrevious && previous) setPrevious(false);
  }, [canPrevious, previous]);

  useEffect(() => {
    if (!container) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    podLogs(podRef, { container, previous: previous && canPrevious, tailLines, timestamps: true })
      .then((text) => {
        if (cancelled) return;
        setLines(text ? text.replace(/\n$/, "").split("\n") : []);
        setFetchedAt(new Date());
      })
      .catch((err) => {
        if (cancelled) return;
        setLines([]);
        setError(errorMessage(err));
      })
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [podRef.namespace, podRef.name, container, previous, canPrevious, tailLines, reloadKey]);

  return (
    <div className="flex h-[calc(100vh-15rem)] min-h-96 flex-col">
      <LogViewer
        lines={lines}
        title={`${podRef.name} / ${container}${previous ? " · previous" : ""}`}
        emptyText={error ?? (loading ? "Loading…" : "No log output.")}
        status={
          error ? (
            <StatusLabel tone="critical" label={error} />
          ) : loading ? (
            "Loading…"
          ) : fetchedAt ? (
            `${previous ? "Previous instance · " : ""}fetched ${fetchedAt.toLocaleTimeString()}`
          ) : null
        }
        toolbar={
          <>
            <ContainerSelect options={options} value={container} onChange={setContainer} />
            <Select value={String(tailLines)} onValueChange={(v) => v && setTailLines(Number(v))}>
              <SelectTrigger size="sm" className="w-36">
                <SelectValue>{(v: string) => `Last ${v} lines`}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {TAIL_OPTIONS.map((n) => (
                  <SelectItem key={n} value={String(n)}>
                    Last {n} lines
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Toggle
              label={canPrevious ? `Previous instance (${selected?.restarts} restarts)` : "Previous instance"}
              checked={previous}
              onChange={setPrevious}
              disabled={!canPrevious}
            />
            <Button variant="ghost" size="sm" onClick={() => setReloadKey((k) => k + 1)} disabled={loading}>
              <RefreshCw className={loading ? "animate-spin" : undefined} /> Refresh
            </Button>
          </>
        }
      />
    </div>
  );
}
