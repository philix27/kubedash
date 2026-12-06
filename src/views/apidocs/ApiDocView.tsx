import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { BookOpen, ChevronRight, Globe, Loader2, Plus, RefreshCw, Search, Send, Settings2, Trash2, X } from "lucide-react";
import { toast } from "sonner";

import { CodeBlock, CodeEditor } from "@/components/code-editor";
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
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  fetchApiSpec,
  getApiDoc,
  saveApiDoc,
  saveApiEnvironments,
  sendApiRequest,
  type ApiDoc,
  type ApiDocContent,
  type ApiEnvironment,
  type ApiResponse,
  type NameValue,
} from "@/lib/apidocs";
import { errorMessage } from "@/lib/credentials";
import { buildUrl, parseSpec, resolveServer, type ApiOperation, type ApiParam, type ApiSpec } from "@/lib/openapi";
import { cn } from "@/lib/utils";

/** The environment used when none is saved: the server the document names. */
const DOCUMENT_ENV = "\u0000document";

const METHOD_COLORS: Record<string, string> = {
  GET: "bg-[#0aac23]/15 text-[#0a8f3c] dark:text-[#4cc38a]",
  POST: "bg-[#338ced]/15 text-[#2f6fde] dark:text-[#6aa5ff]",
  PUT: "bg-[#f0a020]/15 text-[#b76e00] dark:text-[#f0b24a]",
  PATCH: "bg-[#8250df]/15 text-[#8250df] dark:text-[#b392f0]",
  DELETE: "bg-[#e5484d]/15 text-[#cf222e] dark:text-[#ff7b72]",
};


/** What the user typed into one operation's "Try it" form. */
interface Draft {
  /** Keyed by `${in}:${name}`. */
  params: Record<string, string>;
  body: string;
  headers: NameValue[];
}

type Outcome = { response: ApiResponse } | { error: string };

const paramKey = (p: ApiParam) => `${p.in}:${p.name}`;

function newDraft(op: ApiOperation): Draft {
  return {
    params: Object.fromEntries(op.parameters.map((p) => [paramKey(p), p.example])),
    body: op.body?.example ?? "",
    headers: [],
  };
}

/** The HTTP method as a tinted pill. */
function Method({ method, size = "sm", className }: { method: string; size?: "sm" | "lg"; className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded font-mono font-semibold",
        size === "lg" ? "h-7 min-w-16 px-2.5 text-xs" : "h-4.5 min-w-11 px-1 text-[0.62rem]",
        METHOD_COLORS[method] ?? "bg-muted text-muted-foreground",
        className,
      )}
    >
      {method}
    </span>
  );
}

/** Later headers replace earlier ones of the same name, whatever the case. */
function mergeHeaders(...groups: NameValue[][]): NameValue[] {
  const merged = new Map<string, NameValue>();
  for (const h of groups.flat()) {
    const name = h.name.trim();
    if (name) merged.set(name.toLowerCase(), { name, value: h.value });
  }
  return [...merged.values()];
}

function pretty(body: string): string {
  try {
    return JSON.stringify(JSON.parse(body), null, 2);
  } catch {
    return body;
  }
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * One saved API document: its operations on the left, and on the right the
 * selected operation's reference and a form to send it for real.
 */
export function ApiDocView({ doc }: { doc: ApiDoc }) {
  const [content, setContent] = useState<ApiDocContent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [reloading, setReloading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setContent(await getApiDoc(doc.id));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [doc.id]);
  useEffect(() => {
    load();
  }, [load]);

  const parsed = useMemo((): { spec: ApiSpec } | { error: string } | null => {
    if (!content) return null;
    try {
      return { spec: parseSpec(content.spec) };
    } catch (err) {
      return { error: errorMessage(err) };
    }
  }, [content]);
  const spec = parsed && "spec" in parsed ? parsed.spec : null;

  // --- Environments -------------------------------------------------------
  const envKey = `kubedash.apiEnv.${doc.id}`;
  const [envName, setEnvName] = useState(() => localStorage.getItem(envKey) ?? "");
  const [envDialog, setEnvDialog] = useState(false);

  const environments = useMemo((): ApiEnvironment[] => {
    if (content?.environments.length) return content.environments;
    // Nothing saved yet: fall back to the server the document names.
    const server = spec?.servers.map((s) => resolveServer(s, content?.sourceUrl ?? null)).find(Boolean);
    return [{ name: DOCUMENT_ENV, baseUrl: server ?? "", headers: [] }];
  }, [content, spec]);
  const environment = environments.find((e) => e.name === envName) ?? environments[0];
  const envLabel = (name: string) => (name === DOCUMENT_ENV ? "Document server" : name);

  function chooseEnv(name: string) {
    setEnvName(name);
    localStorage.setItem(envKey, name);
  }

  // --- Operations ---------------------------------------------------------
  const [search, setSearch] = useState("");
  // Each operation opens in its own tab over the right-hand pane.
  const [openIds, setOpenIds] = useState<string[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({});
  const [sending, setSending] = useState<string | null>(null);

  const groups = useMemo(() => {
    if (!spec) return [];
    const q = search.trim().toLowerCase();
    const shown = q
      ? spec.operations.filter((o) => `${o.method} ${o.path} ${o.summary} ${o.tag}`.toLowerCase().includes(q))
      : spec.operations;
    return spec.tags
      .map((tag) => ({ tag, operations: shown.filter((o) => o.tag === tag) }))
      .filter((g) => g.operations.length > 0);
  }, [spec, search]);

  // Tabs of operations a reloaded document no longer has are dropped.
  const openOps = useMemo(
    () => openIds.flatMap((id) => spec?.operations.find((o) => o.id === id) ?? []),
    [openIds, spec],
  );
  const active = openOps.find((o) => o.id === activeId) ?? null;

  function openOperation(id: string) {
    setOpenIds((ids) => (ids.includes(id) ? ids : [...ids, id]));
    setActiveId(id);
  }

  function closeOperation(id: string) {
    const at = openOps.findIndex((o) => o.id === id);
    const rest = openOps.filter((o) => o.id !== id);
    setOpenIds(rest.map((o) => o.id));
    // Like a browser: the tab to the left takes over.
    if (activeId === id) setActiveId(rest[Math.max(0, at - 1)]?.id ?? null);
  }

  function updateDraft(op: ApiOperation, change: Partial<Draft>) {
    setDrafts((d) => ({ ...d, [op.id]: { ...(d[op.id] ?? newDraft(op)), ...change } }));
  }

  async function send(op: ApiOperation, d: Draft) {
    const fail = (message: string) => setOutcomes((o) => ({ ...o, [op.id]: { error: message } }));
    if (!environment.baseUrl.trim()) {
      fail("This environment has no base URL. Open Environments and set one.");
      return;
    }
    const value = (p: ApiParam) => (d.params[paramKey(p)] ?? "").trim();
    const missing = op.parameters.filter((p) => p.in === "path" && !value(p)).map((p) => p.name);
    if (missing.length) {
      fail(`Fill in the path parameter${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}`);
      return;
    }
    const filled = (where: ApiParam["in"]) => op.parameters.filter((p) => p.in === where && value(p));
    const body = op.body && d.body.trim() ? d.body : null;
    const cookies = filled("cookie").map((p) => `${p.name}=${value(p)}`);
    const request = {
      method: op.method,
      url: buildUrl(
        environment.baseUrl.trim(),
        op.path,
        Object.fromEntries(filled("path").map((p) => [p.name, value(p)])),
        filled("query").map((p) => [p.name, value(p)]),
      ),
      headers: mergeHeaders(
        [{ name: "Accept", value: "application/json, */*;q=0.8" }],
        body && op.body ? [{ name: "Content-Type", value: op.body.contentType }] : [],
        environment.headers,
        filled("header").map((p) => ({ name: p.name, value: value(p) })),
        cookies.length ? [{ name: "Cookie", value: cookies.join("; ") }] : [],
        d.headers,
      ),
      body,
    };
    setSending(op.id);
    try {
      const response = await sendApiRequest(request);
      setOutcomes((o) => ({ ...o, [op.id]: { response } }));
    } catch (err) {
      fail(errorMessage(err));
    } finally {
      setSending(null);
    }
  }

  /** Downloads the document again from where it came from. */
  async function reload() {
    if (!content?.sourceUrl) return;
    setReloading(true);
    try {
      const text = await fetchApiSpec(content.sourceUrl);
      const next = parseSpec(text);
      await saveApiDoc({
        id: content.id,
        credentialId: content.credentialId,
        name: content.name,
        sourceUrl: content.sourceUrl,
        spec: text,
      });
      setContent({ ...content, spec: text });
      toast.success(`Reloaded ${content.name}`, { description: `${next.operations.length} operations` });
    } catch (err) {
      toast.error("Could not reload", { description: errorMessage(err) });
    } finally {
      setReloading(false);
    }
  }

  if (loading && !content) {
    return (
      <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
        <Loader2 className="mr-2 size-4 animate-spin" /> Loading…
      </div>
    );
  }
  if (error || !content || !spec) {
    return (
      <div className="mx-auto max-w-xl space-y-3 py-10">
        <p className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm break-words">
          {error ?? (parsed && "error" in parsed ? parsed.error : "Could not load this API doc.")}
        </p>
        <Button variant="outline" onClick={load}>
          <RefreshCw /> Retry
        </Button>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1">
        <div className="flex w-72 shrink-0 flex-col border-r bg-sidebar">
          <div className="flex shrink-0 items-center gap-1 p-2">
            <Button
              variant="outline"
              size="icon-sm"
              onClick={() => setDetailsOpen(true)}
              title={`${content.name}: details and environment`}
              aria-label="API doc details"
              className="shrink-0"
            >
              <BookOpen />
            </Button>
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={`Search ${spec.operations.length} operations`}
                className="h-8 pl-8 text-sm"
                aria-label="Search operations"
              />
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-1.5">
            {groups.map((g) => (
              <div key={g.tag} className="mb-2">
                <div className="px-2 py-1 text-[0.7rem] font-medium tracking-wide text-muted-foreground uppercase">{g.tag}</div>
                {g.operations.map((o) => (
                  <button
                    key={o.id}
                    type="button"
                    onClick={() => openOperation(o.id)}
                    title={o.summary || o.id}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs text-muted-foreground hover:bg-muted hover:text-foreground",
                      active?.id === o.id && "bg-muted text-foreground",
                      o.deprecated && "line-through opacity-70",
                    )}
                  >
                    <Method method={o.method} />
                    <span className="min-w-0 truncate font-mono">{o.path}</span>
                  </button>
                ))}
              </div>
            ))}
            {groups.length === 0 && (
              <p className="px-2 py-4 text-xs text-muted-foreground">
                {spec.operations.length === 0 ? "This document describes no operations." : "No operation matches."}
              </p>
            )}
          </div>
        </div>

        <div className="flex min-w-0 flex-1 flex-col">
          {openOps.length > 0 && (
            <OperationTabs tabs={openOps} activeId={active?.id ?? null} onSelect={setActiveId} onClose={closeOperation} />
          )}
          <div className="min-h-0 flex-1 overflow-y-auto bg-muted/20">
            {/* Open operations stay mounted, so going back to one is instant. */}
            {openOps.map((op) => {
              const draft = drafts[op.id] ?? newDraft(op);
              return (
                <div key={op.id} hidden={op.id !== active?.id}>
                  <OperationPanel
                    op={op}
                    draft={draft}
                    onDraft={(change) => updateDraft(op, change)}
                    environment={envLabel(environment.name)}
                    baseUrl={environment.baseUrl}
                    envHeaders={environment.headers}
                    sending={sending === op.id}
                    outcome={outcomes[op.id]}
                    onSend={() => send(op, draft)}
                  />
                </div>
              );
            })}
            {!active && (
              <div className="space-y-2 p-6">
                <h2 className="text-sm font-medium">{spec.title}</h2>
                {spec.description && (
                  <p className="max-w-2xl text-xs whitespace-pre-wrap text-muted-foreground select-text">{spec.description}</p>
                )}
                <p className="text-xs text-muted-foreground">
                  {spec.operations.length === 0
                    ? "This document describes no operations."
                    : "Pick an operation on the left. Each one opens in its own tab."}
                </p>
              </div>
            )}
          </div>
        </div>
      </div>

      <Sheet open={detailsOpen} onOpenChange={setDetailsOpen}>
        <SheetContent side="right" className="gap-0">
          <SheetHeader className="pr-12">
            <SheetTitle className="flex items-center gap-2">
              <BookOpen className="size-4 shrink-0 text-muted-foreground" />
              <span className="truncate">{content.name}</span>
            </SheetTitle>
            <SheetDescription>{spec.format}</SheetDescription>
          </SheetHeader>
          <dl className="mx-4 divide-y rounded-lg border">
            {(
              [
                ["Title", spec.title],
                ["Version", spec.version],
                ["Operations", String(spec.operations.length)],
                ["Source", content.sourceUrl ?? "Pasted"],
              ] as const
            )
              .filter(([, value]) => value)
              .map(([label, value]) => (
                <div key={label} className="flex items-baseline justify-between gap-4 px-3 py-2">
                  <dt className="shrink-0 text-xs text-muted-foreground">{label}</dt>
                  <dd className="min-w-0 text-right font-mono text-xs break-all select-text">{value}</dd>
                </div>
              ))}
          </dl>
          {content.sourceUrl && (
            <div className="px-4 pt-3">
              <Button variant="outline" size="sm" onClick={reload} disabled={reloading}>
                <RefreshCw className={cn(reloading && "animate-spin")} /> Reload from source
              </Button>
            </div>
          )}

          <div className="space-y-2 px-4 pt-6">
            <Label className="text-xs">Environment</Label>
            <Select value={environment.name} onValueChange={(v) => v && chooseEnv(v)}>
              <SelectTrigger className="w-full" aria-label="Environment">
                <Globe className="size-3.5 text-muted-foreground" />
                <SelectValue>{(v: string) => envLabel(v)}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {environments.map((e) => (
                  <SelectItem key={e.name} value={e.name}>
                    {envLabel(e.name)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="font-mono text-xs break-all text-muted-foreground select-text">
              {environment.baseUrl || "No base URL"}
            </p>
            {environment.headers.length > 0 && (
              <p className="text-xs text-muted-foreground">
                Sends {environment.headers.map((h) => h.name).join(", ")} with every request.
              </p>
            )}
            <Button variant="outline" size="sm" onClick={() => setEnvDialog(true)}>
              <Settings2 /> Manage environments
            </Button>
          </div>
        </SheetContent>
      </Sheet>

      <EnvironmentsDialog
        open={envDialog}
        onOpenChange={setEnvDialog}
        initial={
          content.environments.length
            ? content.environments
            : [{ name: "default", baseUrl: environments[0].baseUrl, headers: [] }]
        }
        onSave={async (next) => {
          await saveApiEnvironments(content.id, next);
          setContent({ ...content, environments: next });
          if (!next.some((e) => e.name === envName) && next[0]) chooseEnv(next[0].name);
        }}
      />
    </div>
  );
}

/** The strip of open operations over the right-hand pane. */
function OperationTabs({
  tabs,
  activeId,
  onSelect,
  onClose,
}: {
  tabs: ApiOperation[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
}) {
  return (
    <div
      role="tablist"
      aria-label="Open operations"
      className="flex shrink-0 overflow-x-auto overflow-y-hidden border-b bg-muted/30 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      {tabs.map((op) => {
        const active = op.id === activeId;
        return (
          <div
            key={op.id}
            className={cn(
              "relative flex h-9 max-w-64 shrink-0 items-center gap-1.5 border-r pr-1 pl-3 text-xs",
              active ? "bg-background text-foreground" : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
            )}
            title={op.summary ? `${op.id}: ${op.summary}` : op.id}
            onAuxClick={(e) => {
              // Middle click closes, as in a browser.
              if (e.button === 1) onClose(op.id);
            }}
          >
            <button
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => onSelect(op.id)}
              className="flex h-full min-w-0 items-center gap-1.5"
            >
              <Method method={op.method} />
              <span className="truncate font-mono">{op.path}</span>
            </button>
            <button
              type="button"
              onClick={() => onClose(op.id)}
              aria-label={`Close ${op.id}`}
              className="flex size-5 shrink-0 items-center justify-center rounded hover:bg-foreground/10"
            >
              <X className="size-3" />
            </button>
            {active && <span className="absolute inset-x-0 bottom-0 h-0.5 bg-[#338ced]" aria-hidden />}
          </div>
        );
      })}
    </div>
  );
}

/** A small strip of sections inside a card: "Params 3 · Body · Headers". */
function SectionTabs<T extends string>({
  tabs,
  active,
  onSelect,
  trailing,
}: {
  tabs: { id: T; label: string; count?: number }[];
  active: T;
  onSelect: (id: T) => void;
  trailing?: ReactNode;
}) {
  return (
    <div className="flex items-center gap-1 border-b bg-muted/40 px-2">
      {tabs.map((t) => (
        <button
          key={t.id}
          type="button"
          role="tab"
          aria-selected={t.id === active}
          onClick={() => onSelect(t.id)}
          className={cn(
            "relative flex h-9 items-center gap-1.5 px-2 text-xs font-medium text-muted-foreground hover:text-foreground",
            t.id === active && "text-foreground",
          )}
        >
          {t.label}
          {!!t.count && (
            <span className="rounded-full bg-[#338ced]/15 px-1.5 text-[0.65rem] text-[#2f6fde] dark:text-[#6aa5ff]">
              {t.count}
            </span>
          )}
          {t.id === active && <span className="absolute inset-x-2 bottom-0 h-0.5 rounded-t bg-[#338ced]" aria-hidden />}
        </button>
      ))}
      {trailing && <div className="ml-auto flex items-center gap-2 pl-2">{trailing}</div>}
    </div>
  );
}

type RequestTab = "params" | "body" | "headers";

function OperationPanel({
  op,
  draft,
  onDraft,
  environment,
  baseUrl,
  envHeaders,
  sending,
  outcome,
  onSend,
}: {
  op: ApiOperation;
  draft: Draft;
  onDraft: (change: Partial<Draft>) => void;
  /** The environment's name, as shown. */
  environment: string;
  baseUrl: string;
  envHeaders: NameValue[];
  sending: boolean;
  outcome: Outcome | undefined;
  onSend: () => void;
}) {
  const [tab, setTab] = useState<RequestTab>(op.parameters.length ? "params" : op.body ? "body" : "headers");
  const setParam = (p: ApiParam, value: string) => onDraft({ params: { ...draft.params, [paramKey(p)]: value } });
  const setHeader = (i: number, change: Partial<NameValue>) =>
    onDraft({ headers: draft.headers.map((h, at) => (at === i ? { ...h, ...change } : h)) });

  const tabs: { id: RequestTab; label: string; count?: number }[] = [
    { id: "params", label: "Params", count: op.parameters.length },
    ...(op.body ? [{ id: "body" as const, label: "Body" }] : []),
    { id: "headers", label: "Headers", count: envHeaders.length + draft.headers.length },
  ];

  return (
    <form
      className="mx-auto max-w-5xl space-y-4 p-5"
      onSubmit={(e) => {
        e.preventDefault();
        if (!sending) onSend();
      }}
    >
      {/* Address bar: method, where it goes, Send. */}
      <div className="flex items-center gap-2 rounded-lg border bg-card p-1.5 shadow-xs">
        <Method method={op.method} size="lg" />
        <div className="min-w-0 flex-1 truncate font-mono text-sm select-text" title={`${baseUrl}${op.path}`}>
          <span className="text-muted-foreground">{baseUrl.replace(/\/+$/, "") || "(no base URL)"}</span>
          <span>{op.path}</span>
        </div>
        <span
          className="hidden shrink-0 items-center gap-1 rounded-md bg-muted px-2 py-1 text-xs text-muted-foreground sm:flex"
          title="Environment. Change it from the details panel."
        >
          <Globe className="size-3" /> {environment}
        </span>
        <Button type="submit" size="sm" disabled={sending} className="bg-[#338ced] text-white hover:bg-[#2a7bd4]">
          {sending ? <Loader2 className="animate-spin" /> : <Send />} Send
        </Button>
      </div>

      {(op.summary || op.description || op.deprecated) && (
        <div className="space-y-1 px-1">
          <div className="flex flex-wrap items-center gap-2">
            {op.summary && <h2 className="text-sm font-medium">{op.summary}</h2>}
            {op.deprecated && (
              <span className="rounded-full bg-destructive/15 px-2 py-0.5 text-[0.7rem] font-medium text-destructive">
                deprecated
              </span>
            )}
          </div>
          {op.description && op.description !== op.summary && (
            <p className="max-w-3xl text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground select-text">
              {op.description}
            </p>
          )}
        </div>
      )}

      {/* Request */}
      <div className="overflow-hidden rounded-lg border bg-card">
        <SectionTabs tabs={tabs} active={tab} onSelect={setTab} />

        {tab === "params" &&
          (op.parameters.length === 0 ? (
            <p className="p-4 text-xs text-muted-foreground">This operation takes no parameters.</p>
          ) : (
            <div className="divide-y">
              {op.parameters.map((p) => (
                <div key={paramKey(p)} className="grid grid-cols-[minmax(0,15rem)_minmax(0,1fr)] items-start gap-4 px-4 py-2.5">
                  <div className="space-y-1 pt-1 text-xs">
                    <div className="truncate font-mono font-medium" title={p.name}>
                      {p.name}
                      {p.required && <span className="text-destructive"> *</span>}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 text-muted-foreground">
                      <span className="rounded bg-muted px-1.5 py-px text-[0.65rem] tracking-wide uppercase">{p.in}</span>
                      <span className="truncate">{p.type}</span>
                    </div>
                  </div>
                  <div className="space-y-1">
                    {p.enum.length > 0 ? (
                      <select
                        value={draft.params[paramKey(p)] ?? ""}
                        onChange={(e) => setParam(p, e.target.value)}
                        aria-label={p.name}
                        className="h-8 w-full rounded-md border bg-background px-2 font-mono text-xs outline-none focus-visible:border-ring"
                      >
                        <option value="">{p.required ? "Choose…" : "(not sent)"}</option>
                        {p.enum.map((v) => (
                          <option key={v} value={v}>
                            {v}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <Input
                        value={draft.params[paramKey(p)] ?? ""}
                        onChange={(e) => setParam(p, e.target.value)}
                        placeholder={p.required ? "required" : "not sent when empty"}
                        className="bg-background font-mono text-xs"
                        spellCheck={false}
                        autoComplete="off"
                        aria-label={p.name}
                      />
                    )}
                    {p.description && <p className="text-xs text-muted-foreground">{p.description}</p>}
                  </div>
                </div>
              ))}
            </div>
          ))}

        {tab === "body" && op.body && (
          <div>
            <div className="flex items-center gap-2 px-4 pt-2.5 text-xs text-muted-foreground">
              <span className="rounded bg-muted px-1.5 py-px font-mono">{op.body.contentType}</span>
              {op.body.required && <span className="text-destructive">required</span>}
              {draft.body !== op.body.example && (
                <button
                  type="button"
                  onClick={() => onDraft({ body: op.body?.example ?? "" })}
                  className="ml-auto underline-offset-2 hover:text-foreground hover:underline"
                >
                  Reset to example
                </button>
              )}
            </div>
            <CodeEditor
              value={draft.body}
              onChange={(body) => onDraft({ body })}
              contentType={op.body.contentType}
              aria-label="Request body"
            />
          </div>
        )}

        {tab === "headers" && (
          <div className="space-y-2 p-4">
            {envHeaders.map((h) => (
              <div key={h.name} className="flex items-center gap-2 text-xs">
                <span className="w-56 shrink-0 truncate font-mono">{h.name}</span>
                <span className="min-w-0 flex-1 truncate font-mono text-muted-foreground">••••••••</span>
                <span className="shrink-0 rounded bg-muted px-1.5 py-px text-[0.65rem] text-muted-foreground">
                  from {environment}
                </span>
              </div>
            ))}
            {draft.headers.map((h, i) => (
              <div key={i} className="flex gap-2">
                <Input
                  value={h.name}
                  onChange={(e) => setHeader(i, { name: e.target.value })}
                  placeholder="Name"
                  className="w-56 bg-background font-mono text-xs"
                  spellCheck={false}
                  autoComplete="off"
                  aria-label="Header name"
                />
                <Input
                  value={h.value}
                  onChange={(e) => setHeader(i, { value: e.target.value })}
                  placeholder="Value"
                  className="bg-background font-mono text-xs"
                  spellCheck={false}
                  autoComplete="off"
                  aria-label="Header value"
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="Remove header"
                  onClick={() => onDraft({ headers: draft.headers.filter((_, at) => at !== i) })}
                >
                  <X />
                </Button>
              </div>
            ))}
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => onDraft({ headers: [...draft.headers, { name: "", value: "" }] })}
            >
              <Plus /> Add header
            </Button>
          </div>
        )}
      </div>

      {/* Response */}
      {(outcome || sending) && <ResponseCard outcome={outcome} sending={sending} />}

      {op.responses.length > 0 && <DocumentedResponses responses={op.responses} />}
    </form>
  );
}

function statusTone(status: number): string {
  if (status >= 200 && status < 300) return "bg-[#0aac23]/15 text-[#0a8f3c] dark:text-[#4cc38a]";
  if (status >= 300 && status < 400) return "bg-[#338ced]/15 text-[#2f6fde] dark:text-[#6aa5ff]";
  if (status >= 400 && status < 500) return "bg-[#f0a020]/15 text-[#b76e00] dark:text-[#f0b24a]";
  if (status >= 500) return "bg-[#e5484d]/15 text-[#cf222e] dark:text-[#ff7b72]";
  return "bg-muted text-muted-foreground";
}

function StatusPill({ children, status }: { children: ReactNode; status: number }) {
  return (
    <span className={cn("rounded-md px-2 py-0.5 font-mono text-xs font-semibold", statusTone(status))}>{children}</span>
  );
}

function ResponseCard({ outcome, sending }: { outcome: Outcome | undefined; sending: boolean }) {
  const [tab, setTab] = useState<"body" | "headers">("body");
  if (!outcome) {
    return (
      <div className="flex items-center gap-2 rounded-lg border bg-card p-4 text-xs text-muted-foreground">
        <Loader2 className="size-3.5 animate-spin" /> Waiting for the response…
      </div>
    );
  }
  if ("error" in outcome) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-xs break-words select-text">
        <div className="mb-0.5 font-medium text-destructive">No response</div>
        {outcome.error}
      </div>
    );
  }
  const r = outcome.response;
  return (
    <div className={cn("overflow-hidden rounded-lg border bg-card transition-opacity", sending && "opacity-60")}>
      <SectionTabs
        tabs={[
          { id: "body", label: "Response" },
          { id: "headers", label: "Headers", count: r.headers.length },
        ]}
        active={tab}
        onSelect={setTab}
        trailing={
          <>
            <StatusPill status={r.status}>
              {r.status} {r.statusText}
            </StatusPill>
            <span className="text-xs text-muted-foreground">{r.durationMs} ms</span>
            <span className="text-xs text-muted-foreground">{formatBytes(r.sizeBytes)}</span>
          </>
        }
      />
      {tab === "headers" ? (
        <div className="max-h-96 divide-y overflow-auto text-xs">
          {r.headers.map((h, i) => (
            <div key={i} className="grid grid-cols-[minmax(0,15rem)_minmax(0,1fr)] gap-4 px-4 py-1.5 font-mono select-text">
              <span className="truncate text-[#0550ae] dark:text-[#79c0ff]">{h.name}</span>
              <span className="break-all">{h.value}</span>
            </div>
          ))}
        </div>
      ) : r.binary ? (
        <p className="p-4 text-xs text-muted-foreground">The body is binary and is not shown.</p>
      ) : r.body ? (
        <CodeBlock text={pretty(r.body)} className="max-h-[32rem] rounded-none bg-muted/30 p-4" />
      ) : (
        <p className="p-4 text-xs text-muted-foreground">Empty body.</p>
      )}
      {r.truncated && (
        <p className="border-t px-4 py-2 text-xs text-muted-foreground">The body was too long and is cut off.</p>
      )}
    </div>
  );
}

function DocumentedResponses({ responses }: { responses: ApiOperation["responses"] }) {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <div className="overflow-hidden rounded-lg border bg-card">
      <div className="border-b bg-muted/40 px-4 py-2 text-xs font-medium text-muted-foreground">Documented responses</div>
      <div className="divide-y">
        {responses.map((r) => (
          <div key={r.status}>
            <button
              type="button"
              disabled={!r.example}
              onClick={() => setOpen(open === r.status ? null : r.status)}
              className="flex w-full items-center gap-3 px-4 py-2 text-left text-xs enabled:hover:bg-muted/40"
            >
              <StatusPill status={Number(r.status)}>{r.status}</StatusPill>
              <span className="min-w-0 flex-1 text-muted-foreground">{r.description}</span>
              {r.example && (
                <ChevronRight className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", open === r.status && "rotate-90")} />
              )}
            </button>
            {r.example && open === r.status && (
              <CodeBlock text={r.example} className="max-h-96 rounded-none border-t bg-muted/30 p-4" />
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

/** Edits the list of environments (name, base URL, headers sent with every request). */
function EnvironmentsDialog({
  open,
  onOpenChange,
  initial,
  onSave,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initial: ApiEnvironment[];
  onSave: (environments: ApiEnvironment[]) => Promise<void>;
}) {
  const [envs, setEnvs] = useState<ApiEnvironment[]>(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Start from the saved list each time the dialog opens.
  useEffect(() => {
    if (!open) return;
    setEnvs(initial.map((e) => ({ ...e, headers: e.headers.map((h) => ({ ...h })) })));
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const update = (i: number, change: Partial<ApiEnvironment>) =>
    setEnvs((list) => list.map((e, at) => (at === i ? { ...e, ...change } : e)));

  async function save() {
    const cleaned = envs.map((e) => ({
      name: e.name.trim(),
      baseUrl: e.baseUrl.trim(),
      headers: e.headers.map((h) => ({ name: h.name.trim(), value: h.value })).filter((h) => h.name),
    }));
    const names = cleaned.map((e) => e.name.toLowerCase());
    if (cleaned.some((e) => !e.name)) return setError("Every environment needs a name.");
    if (new Set(names).size !== names.length) return setError("Two environments have the same name.");
    const bad = cleaned.find((e) => !/^https?:\/\/\S+$/i.test(e.baseUrl));
    if (bad) return setError(`"${bad.name}" needs a base URL that starts with http:// or https://`);
    setBusy(true);
    setError(null);
    try {
      await onSave(cleaned);
      onOpenChange(false);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Environments</DialogTitle>
          <DialogDescription>
            Where requests are sent, and the headers sent with every one (an Authorization token, for example). Kept in
            the Keychain.
          </DialogDescription>
        </DialogHeader>

        <div className="max-h-[60vh] space-y-3 overflow-y-auto pr-1">
          {envs.map((env, i) => (
            <div key={i} className="space-y-2 rounded-lg border p-3">
              <div className="flex gap-2">
                <Input
                  value={env.name}
                  onChange={(e) => update(i, { name: e.target.value })}
                  placeholder="Name, e.g. dev"
                  className="w-40"
                  autoComplete="off"
                  aria-label="Environment name"
                  disabled={busy}
                />
                <Input
                  value={env.baseUrl}
                  onChange={(e) => update(i, { baseUrl: e.target.value })}
                  placeholder="https://api.dev.example.com"
                  className="font-mono text-xs"
                  spellCheck={false}
                  autoComplete="off"
                  aria-label="Base URL"
                  disabled={busy}
                />
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`Delete environment ${env.name}`}
                  title="Delete environment"
                  onClick={() => setEnvs((list) => list.filter((_, at) => at !== i))}
                  disabled={busy}
                >
                  <Trash2 />
                </Button>
              </div>
              {env.headers.map((h, hi) => {
                const setHeader = (change: Partial<NameValue>) =>
                  update(i, { headers: env.headers.map((x, at) => (at === hi ? { ...x, ...change } : x)) });
                return (
                  <div key={hi} className="flex gap-2">
                    <Input
                      value={h.name}
                      onChange={(e) => setHeader({ name: e.target.value })}
                      placeholder="Header, e.g. Authorization"
                      className="w-56 font-mono text-xs"
                      spellCheck={false}
                      autoComplete="off"
                      aria-label="Header name"
                      disabled={busy}
                    />
                    <Input
                      value={h.value}
                      onChange={(e) => setHeader({ value: e.target.value })}
                      placeholder="Value, e.g. Bearer …"
                      className="font-mono text-xs"
                      spellCheck={false}
                      autoComplete="off"
                      aria-label="Header value"
                      disabled={busy}
                    />
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label="Remove header"
                      onClick={() => update(i, { headers: env.headers.filter((_, at) => at !== hi) })}
                      disabled={busy}
                    >
                      <X />
                    </Button>
                  </div>
                );
              })}
              <Button
                variant="ghost"
                size="xs"
                onClick={() => update(i, { headers: [...env.headers, { name: "", value: "" }] })}
                disabled={busy}
              >
                <Plus /> Add header
              </Button>
            </div>
          ))}
          {envs.length === 0 && (
            <p className="text-xs text-muted-foreground">
              No environments. Requests go to the server the document names.
            </p>
          )}
          <Button
            variant="outline"
            size="sm"
            onClick={() => setEnvs((list) => [...list, { name: "", baseUrl: "", headers: [] }])}
            disabled={busy}
          >
            <Plus /> Add environment
          </Button>
        </div>

        {error && (
          <p className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs break-words">{error}</p>
        )}

        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={save} disabled={busy}>
            {busy && <Loader2 className="animate-spin" />} Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
