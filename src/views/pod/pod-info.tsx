import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Pod } from "kubernetes-types/core/v1";
import { ChevronDown, ChevronUp, Copy, Search, X } from "lucide-react";
import { toast } from "sonner";
import YAML from "yaml";

import { StatusLabel } from "@/components/status";
import { renderYaml } from "@/components/yaml-code";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { usePolling } from "@/hooks/use-polling";
import { useTabActive } from "@/hooks/use-tab-active";
import { age } from "@/lib/cluster";
import { podEvents, type PodRef } from "@/lib/pods";
import { ErrorCard } from "@/views/OverviewView";

const mono = "font-mono text-xs";
const none = <span className="text-muted-foreground">—</span>;

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[10rem_1fr] gap-3 py-1.5 text-sm">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children ?? none}</dd>
    </div>
  );
}

function KeyValues({ values }: { values?: Record<string, string> }) {
  const entries = Object.entries(values ?? {});
  if (!entries.length) return none;
  return (
    <div className="flex flex-wrap gap-1">
      {entries.map(([k, v]) => (
        <Badge key={k} variant="outline" className="h-auto max-w-full font-mono text-[11px] font-normal break-all whitespace-normal">
          {k}={v}
        </Badge>
      ))}
    </div>
  );
}

function since(ts?: string) {
  return ts ? `${age(ts)} ago` : undefined;
}

// --- Overview ---------------------------------------------------------------

export function PodOverviewTab({ pod }: { pod: Pod }) {
  const s = pod.status;
  const spec = pod.spec;
  return (
    <div className="grid gap-4 xl:grid-cols-2">
      <Card>
        <CardHeader>
          <CardTitle>Details</CardTitle>
        </CardHeader>
        <CardContent>
          <dl className="divide-y">
            <Field label="Phase">{s?.phase}</Field>
            <Field label="Node">{spec?.nodeName && <span className={mono}>{spec.nodeName}</span>}</Field>
            <Field label="Pod IP">
              {s?.podIPs?.length ? <span className={mono}>{s.podIPs.map((i) => i.ip).join(", ")}</span> : s?.podIP}
            </Field>
            <Field label="Host IP">{s?.hostIP && <span className={mono}>{s.hostIP}</span>}</Field>
            <Field label="Started">
              {s?.startTime && <span title={s.startTime}>{since(s.startTime)}</span>}
            </Field>
            <Field label="Created">
              <span title={pod.metadata?.creationTimestamp}>{since(pod.metadata?.creationTimestamp)}</span>
            </Field>
            <Field label="QoS class">{s?.qosClass}</Field>
            <Field label="Service account">{spec?.serviceAccountName}</Field>
            <Field label="Restart policy">{spec?.restartPolicy}</Field>
            <Field label="Priority">
              {spec?.priorityClassName ? `${spec.priorityClassName} (${spec.priority ?? 0})` : spec?.priority}
            </Field>
            <Field label="Controlled by">
              {pod.metadata?.ownerReferences?.length
                ? pod.metadata.ownerReferences.map((o) => `${o.kind}/${o.name}`).join(", ")
                : undefined}
            </Field>
            {s?.message && <Field label="Message">{s.message}</Field>}
            {s?.reason && <Field label="Reason">{s.reason}</Field>}
          </dl>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Conditions</CardTitle>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Condition</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Changed</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {(s?.conditions ?? []).map((c) => (
                <TableRow key={c.type}>
                  <TableCell>{c.type}</TableCell>
                  <TableCell>
                    <StatusLabel
                      tone={c.status === "True" ? "good" : c.status === "False" ? "critical" : "neutral"}
                      label={c.status + (c.reason ? ` (${c.reason})` : "")}
                    />
                  </TableCell>
                  <TableCell className="text-muted-foreground">{since(c.lastTransitionTime) ?? "—"}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Labels & annotations</CardTitle>
        </CardHeader>
        <CardContent>
          <dl>
            <Field label="Labels">
              <KeyValues values={pod.metadata?.labels} />
            </Field>
            <Field label="Annotations">
              <KeyValues values={pod.metadata?.annotations} />
            </Field>
            <Field label="Node selector">
              <KeyValues values={spec?.nodeSelector} />
            </Field>
          </dl>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Volumes</CardTitle>
          <CardDescription>{spec?.volumes?.length ?? 0} volumes</CardDescription>
        </CardHeader>
        <CardContent>
          {spec?.volumes?.length ? (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead>Source</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {spec.volumes.map((v) => {
                  const { name, ...rest } = v;
                  const [type, source] = Object.entries(rest)[0] ?? ["unknown", {}];
                  const src = source as Record<string, unknown>;
                  const ref =
                    src.claimName ?? src.secretName ?? src.name ?? src.path ?? src.medium ?? (type === "projected" ? "service account token" : "");
                  return (
                    <TableRow key={name}>
                      <TableCell className="font-medium">{name}</TableCell>
                      <TableCell>{type}</TableCell>
                      <TableCell className={mono}>{String(ref || "—")}</TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          ) : (
            <p className="text-sm text-muted-foreground">No volumes.</p>
          )}
        </CardContent>
      </Card>

      {spec?.tolerations?.length ? (
        <Card className="xl:col-span-2">
          <CardHeader>
            <CardTitle>Tolerations</CardTitle>
          </CardHeader>
          <CardContent className={mono}>
            {spec.tolerations.map((t, i) => (
              <div key={i}>
                {t.key ?? "*"} {t.operator ?? "Equal"} {t.value ?? ""} {t.effect ? `:${t.effect}` : ""}
                {t.tolerationSeconds != null ? ` for ${t.tolerationSeconds}s` : ""}
              </div>
            ))}
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}

// --- Events -----------------------------------------------------------------

export function EventsTab({ podRef }: { podRef: PodRef }) {
  const { data, error } = usePolling(() => podEvents(podRef), [podRef.namespace, podRef.name]);
  if (!data) return error ? <ErrorCard message={error} /> : <Skeleton className="h-48" />;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Events</CardTitle>
        <CardDescription>
          Recent events for this pod. Kubernetes keeps events for about an hour by default.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {error && <ErrorCard message={`Showing last data. Refresh failed: ${error}`} />}
        {data.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">No recent events.</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Type</TableHead>
                <TableHead>Reason</TableHead>
                <TableHead>Message</TableHead>
                <TableHead>Count</TableHead>
                <TableHead>Last seen</TableHead>
                <TableHead>Source</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.map((e, i) => (
                <TableRow key={i}>
                  <TableCell>
                    <StatusLabel tone={e.type === "Warning" ? "warning" : "neutral"} label={e.type} />
                  </TableCell>
                  <TableCell className="font-medium">{e.reason}</TableCell>
                  <TableCell className="max-w-xl whitespace-normal">{e.message}</TableCell>
                  <TableCell className="tabular-nums">{e.count}</TableCell>
                  <TableCell className="text-muted-foreground" title={e.lastSeen ?? undefined}>
                    {e.lastSeen ? `${age(e.lastSeen)} ago` : "—"}
                  </TableCell>
                  <TableCell className="text-muted-foreground">{e.source ?? "—"}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}

// --- Manifest ---------------------------------------------------------------

/** Start offsets of every case-insensitive occurrence of `query` in `text`. */
function findMatches(text: string, query: string): number[] {
  if (!query) return [];
  const hay = text.toLowerCase();
  const needle = query.toLowerCase();
  const out: number[] = [];
  for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + needle.length)) out.push(i);
  return out;
}

export function ManifestTab({ pod }: { pod: Pod }) {
  const yaml = useMemo(() => YAML.stringify(pod), [pod]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [current, setCurrent] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const pre = useRef<HTMLPreElement>(null);

  const matches = useMemo(() => findMatches(yaml, query), [yaml, query]);
  const active = matches.length ? Math.min(current, matches.length - 1) : -1;

  // Syntax-coloured text with <mark> around each search match.
  const content = useMemo(
    () => renderYaml(yaml, matches, query.length, active),
    [yaml, matches, active, query.length],
  );

  // Keep the current match in view.
  useEffect(() => {
    if (active < 0) return;
    pre.current?.querySelector(`[data-match="${active}"]`)?.scrollIntoView({ block: "center" });
  }, [active, query]);

  // ⌘F / Ctrl+F opens the search while this tab is shown.
  const tabActive = useTabActive();
  useEffect(() => {
    if (!tabActive) return;
    function onKey(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        openSearch();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [tabActive]);

  function openSearch() {
    setSearchOpen(true);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.select();
    });
  }

  function closeSearch() {
    setSearchOpen(false);
    setQuery("");
    setCurrent(0);
  }

  function step(delta: number) {
    if (!matches.length) return;
    setCurrent((c) => (Math.min(c, matches.length - 1) + delta + matches.length) % matches.length);
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(yaml);
      toast.success("Copied YAML");
    } catch (err) {
      toast.error("Could not copy", { description: String(err) });
    }
  }

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-4">
        <div className="space-y-1">
          <CardTitle>YAML</CardTitle>
          <CardDescription>Live object from the API server (managedFields omitted).</CardDescription>
        </div>
        <div className="flex items-center gap-2">
          {searchOpen && (
            <div className="flex items-center gap-1">
              <div className="relative w-56">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  ref={input}
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    setCurrent(0);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      step(e.shiftKey ? -1 : 1);
                    } else if (e.key === "Escape") {
                      closeSearch();
                    }
                  }}
                  placeholder="Search YAML…"
                  className="h-8 pr-16 pl-8"
                  aria-label="Search YAML"
                />
                <span className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-xs text-muted-foreground tabular-nums">
                  {query ? (matches.length ? `${active + 1} of ${matches.length}` : "0 of 0") : ""}
                </span>
              </div>
              <Button variant="ghost" size="icon-sm" title="Previous match (Shift+Enter)" onClick={() => step(-1)} disabled={!matches.length}>
                <ChevronUp />
              </Button>
              <Button variant="ghost" size="icon-sm" title="Next match (Enter)" onClick={() => step(1)} disabled={!matches.length}>
                <ChevronDown />
              </Button>
              <Button variant="ghost" size="icon-sm" title="Close search (Esc)" onClick={closeSearch}>
                <X />
              </Button>
            </div>
          )}
          {!searchOpen && (
            <Button variant="outline" size="icon-sm" title="Search YAML (⌘F)" aria-label="Search YAML" onClick={openSearch}>
              <Search />
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={copy}>
            <Copy /> Copy
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        <pre
          ref={pre}
          className="max-h-[calc(100vh-18rem)] overflow-auto dark rounded-lg border bg-[#161618] p-3 font-mono text-xs leading-5 text-foreground dark:bg-black/40"
        >
          {content}
        </pre>
      </CardContent>
    </Card>
  );
}
