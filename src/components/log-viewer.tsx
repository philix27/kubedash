import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDownToLine, Braces, Copy, Maximize2, Minimize2, Search, WrapText } from "lucide-react";
import { toast } from "sonner";

import { STATUS_COLORS } from "@/components/status";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { parseLine, type LogLevel, type ParsedLine } from "@/lib/log-parse";
import { useTabActive } from "@/hooks/use-tab-active";
import { cn } from "@/lib/utils";

// ---------------------------------------------------------------------------
// Line parsing
// ---------------------------------------------------------------------------

/** "14:03:11.123" for today, "Dec 2 14:03:11.123" for older lines. */
function formatTime(ts: string): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return ts;
  const ms = String(d.getMilliseconds()).padStart(3, "0");
  const time = `${d.toLocaleTimeString(undefined, { hour12: false })}.${ms}`;
  if (d.toDateString() === new Date().toDateString()) return time;
  return `${d.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${time}`;
}

const LEVEL_STYLE: Record<Exclude<LogLevel, null>, { color: string; label: string; row: string; text: string }> = {
  error: { color: STATUS_COLORS.critical, label: "ERR", row: "bg-[#dc3c3d]/10", text: "text-foreground" },
  warn: { color: STATUS_COLORS.warning, label: "WRN", row: "bg-[#fbb315]/[0.06]", text: "text-foreground" },
  info: { color: "#338ced", label: "INF", row: "", text: "text-foreground/90" },
  debug: { color: "var(--muted-foreground)", label: "DBG", row: "", text: "text-muted-foreground" },
};

type LevelFilter = "all" | "warn" | "error";
const LEVEL_FILTERS: Record<LevelFilter, string> = {
  all: "All levels",
  warn: "Warnings & errors",
  error: "Errors only",
};

function highlight(text: string, query: string): ReactNode {
  if (!query) return text;
  const lower = text.toLowerCase();
  const q = query.toLowerCase();
  const parts: ReactNode[] = [];
  let pos = 0;
  for (let i = lower.indexOf(q); i !== -1; i = lower.indexOf(q, i + q.length)) {
    parts.push(text.slice(pos, i));
    parts.push(
      <mark key={i} className="rounded-[2px] bg-[#fbb315] text-black">
        {text.slice(i, i + q.length)}
      </mark>,
    );
    pos = i + q.length;
  }
  parts.push(text.slice(pos));
  return parts;
}

// ---------------------------------------------------------------------------
// Structured JSON
// ---------------------------------------------------------------------------

const JSON_COLORS = {
  key: "#79b8ff",
  string: "#a5d6a7",
  number: "#f2a65a",
  literal: "#c49cff", // true / false / null
  punct: "var(--muted-foreground)",
};

const INLINE_ARRAY_MAX = 80;

function JsonScalar({ value, query }: { value: unknown; query: string }) {
  if (typeof value === "string") {
    return <span style={{ color: JSON_COLORS.string }}>"{highlight(value, query)}"</span>;
  }
  if (typeof value === "number") return <span style={{ color: JSON_COLORS.number }}>{highlight(String(value), query)}</span>;
  return <span style={{ color: JSON_COLORS.literal }}>{String(value)}</span>;
}

const isScalar = (v: unknown) => v === null || typeof v !== "object";

/** Short arrays of scalars stay on one line: [1, 2, "a"]. */
function inlineArray(v: unknown): v is unknown[] {
  return Array.isArray(v) && v.every(isScalar) && JSON.stringify(v).length <= INLINE_ARRAY_MAX;
}

/**
 * One key-value pair per line; nested objects and long arrays are indented
 * below their key. The outermost braces are omitted to keep it compact.
 */
function JsonEntries({ value, depth, query }: { value: object; depth: number; query: string }) {
  const entries: [string | null, unknown][] = Array.isArray(value)
    ? value.map((v) => [null, v])
    : Object.entries(value);
  return (
    <>
      {entries.map(([key, v], i) => {
        const label = key !== null && (
          <>
            <span style={{ color: JSON_COLORS.key }}>{highlight(key, query)}</span>
            <span style={{ color: JSON_COLORS.punct }}>: </span>
          </>
        );
        const indent = { paddingLeft: `${depth * 2}ch` };
        if (isScalar(v) || inlineArray(v)) {
          return (
            <div key={i} style={indent} className="break-all whitespace-pre-wrap">
              {key === null && <span style={{ color: JSON_COLORS.punct }}>- </span>}
              {label}
              {Array.isArray(v) ? (
                <span>
                  <span style={{ color: JSON_COLORS.punct }}>[</span>
                  {v.map((x, j) => (
                    <span key={j}>
                      {j > 0 && <span style={{ color: JSON_COLORS.punct }}>, </span>}
                      <JsonScalar value={x} query={query} />
                    </span>
                  ))}
                  <span style={{ color: JSON_COLORS.punct }}>]</span>
                </span>
              ) : (
                <JsonScalar value={v} query={query} />
              )}
            </div>
          );
        }
        const nested = v as object;
        const empty = Array.isArray(nested) ? nested.length === 0 : Object.keys(nested).length === 0;
        return (
          <div key={i}>
            <div style={indent}>
              {key === null && <span style={{ color: JSON_COLORS.punct }}>- </span>}
              {label}
              {empty && <span style={{ color: JSON_COLORS.punct }}>{Array.isArray(nested) ? "[]" : "{}"}</span>}
            </div>
            {!empty && <JsonEntries value={nested} depth={depth + 1} query={query} />}
          </div>
        );
      })}
    </>
  );
}

// ---------------------------------------------------------------------------
// Viewer
// ---------------------------------------------------------------------------

interface LogViewerProps {
  lines: string[];
  /** Controls shown left of the filter box. */
  toolbar?: ReactNode;
  /** Status text shown in the footer. */
  status?: ReactNode;
  emptyText?: string;
  /** Shown in the header while fullscreen (e.g. pod / container name). */
  title?: string;
  /**
   * When lines come from several places: for each line, where it is from
   * (e.g. `pod/container`). Shown in its own column and matched by the filter.
   */
  lineSources?: string[];
  /**
   * The full name behind each `lineSources` entry when that is shortened
   * (e.g. the pod behind a workload name): shown on hover, matched by the
   * filter, and what tells two sources with the same short name apart.
   */
  lineSourceDetails?: string[];
}

/** Colours for the source column; a source keeps its colour by name. */
const SOURCE_COLORS = ["#79b8ff", "#a5d6a7", "#f2a65a", "#c49cff", "#f48fb1", "#80deea", "#e6ee9c", "#ffab91"];

function sourceColor(source: string): string {
  let hash = 0;
  for (let i = 0; i < source.length; i++) hash = (hash * 31 + source.charCodeAt(i)) | 0;
  return SOURCE_COLORS[Math.abs(hash) % SOURCE_COLORS.length];
}

/**
 * Log console: line numbers, level colouring, timestamp column, filter with
 * highlighting, level filter, wrap, copy and fullscreen. Only visible rows are
 * rendered, so large live streams stay fast. Sticks to the bottom while new
 * lines arrive unless the user scrolls up.
 */
export function LogViewer({ lines, toolbar, status, emptyText = "No log output.", title, lineSources, lineSourceDetails }: LogViewerProps) {
  const [filter, setFilter] = useState("");
  const [levelFilter, setLevelFilter] = useState<LevelFilter>("all");
  const [wrap, setWrap] = useState(true);
  /** Show JSON lines as indented key-value lines (off = the raw one-line text). */
  const [structured, setStructured] = useState(true);
  const [stick, setStick] = useState(true);
  const [fullscreen, setFullscreen] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);

  // Parse incrementally: live streams only append, so reuse earlier results.
  const parsedCache = useRef<{ source: string[]; parsed: ParsedLine[] }>({ source: [], parsed: [] });
  const parsed = useMemo(() => {
    const cache = parsedCache.current;
    const appendOnly =
      cache.source.length > 0 &&
      lines.length >= cache.source.length &&
      lines[0] === cache.source[0] &&
      lines[cache.source.length - 1] === cache.source[cache.source.length - 1];
    const result = appendOnly
      ? cache.parsed.concat(lines.slice(cache.source.length).map((l, i) => parseLine(l, cache.source.length + i)))
      : lines.map(parseLine);
    parsedCache.current = { source: lines, parsed: result };
    return result;
  }, [lines]);

  const query = filter.trim();
  const visible = useMemo(() => {
    const q = query.toLowerCase();
    return parsed.filter((l) => {
      if (levelFilter === "error" && l.level !== "error") return false;
      if (levelFilter === "warn" && l.level !== "error" && l.level !== "warn") return false;
      return (
        !q ||
        l.text.toLowerCase().includes(q) ||
        (l.timestamp?.includes(q) ?? false) ||
        (lineSources?.[l.number - 1]?.toLowerCase().includes(q) ?? false) ||
        (lineSourceDetails?.[l.number - 1]?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [parsed, query, levelFilter, lineSources, lineSourceDetails]);

  // Wide enough for the longest source, within reason; longer ones are cut
  // at the start, since pod names differ at the end.
  const sourceWidth = useMemo(() => {
    if (!lineSources) return 0;
    let longest = 0;
    for (const s of new Set(lineSources)) longest = Math.max(longest, s.length);
    return Math.min(longest, 36);
  }, [lineSources]);

  const counts = useMemo(() => {
    let errors = 0;
    let warnings = 0;
    for (const l of parsed) {
      if (l.level === "error") errors++;
      else if (l.level === "warn") warnings++;
    }
    return { errors, warnings };
  }, [parsed]);

  const hasTimestamps = parsed.some((l) => l.timestamp);
  const gutterDigits = String(parsed.length || 1).length;

  const virtualizer = useVirtualizer({
    count: visible.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => 20,
    overscan: 30,
    getItemKey: (i) => visible[i].number,
  });

  // Re-measure wrapped rows when wrapping or the container width changes.
  useEffect(() => {
    virtualizer.measure();
  }, [wrap, structured, fullscreen, virtualizer]);

  useEffect(() => {
    if (stick && visible.length) virtualizer.scrollToIndex(visible.length - 1, { align: "end" });
  }, [visible.length, stick, wrap, structured, fullscreen, virtualizer]);

  // Esc leaves fullscreen.
  const tabActive = useTabActive();
  useEffect(() => {
    if (!fullscreen || !tabActive) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !(e.target instanceof HTMLInputElement)) setFullscreen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [fullscreen, tabActive]);

  function onScroll() {
    const el = scroller.current;
    if (!el) return;
    setStick(el.scrollHeight - el.scrollTop - el.clientHeight < 24);
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(
        visible
          .map((l) => {
            const source = lineSources?.[l.number - 1];
            return [l.timestamp, source && `[${source}]`, l.text].filter(Boolean).join(" ");
          })
          .join("\n"),
      );
      toast.success(`Copied ${visible.length} lines`);
    } catch (err) {
      toast.error("Could not copy logs", { description: String(err) });
    }
  }

  const view = (
    <div
      className={cn(
        "flex min-h-0 flex-col overflow-hidden",
        fullscreen ? "fixed inset-0 z-50 bg-background p-3" : "flex-1 rounded-lg border",
      )}
    >
      <div className={cn("flex min-h-0 flex-1 flex-col overflow-hidden", fullscreen && "rounded-lg border")}>
        {/* Toolbar */}
        <div className="flex flex-wrap items-center gap-2 border-b bg-muted/30 p-2">
          {fullscreen && title && <span className="mr-2 truncate font-mono text-sm font-medium">{title}</span>}
          {toolbar}
          <div className="ml-auto flex items-center gap-2">
            <Select value={levelFilter} onValueChange={(v) => v && setLevelFilter(v as LevelFilter)}>
              <SelectTrigger size="sm" className="w-44">
                <SelectValue>{(v: LevelFilter) => LEVEL_FILTERS[v]}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {(Object.keys(LEVEL_FILTERS) as LevelFilter[]).map((k) => (
                  <SelectItem key={k} value={k}>
                    {LEVEL_FILTERS[k]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <div className="relative w-56">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                onKeyDown={(e) => e.key === "Escape" && setFilter("")}
                placeholder="Filter lines…"
                className="h-7 pl-8"
              />
            </div>
            <Button
              variant={structured ? "secondary" : "ghost"}
              size="icon-sm"
              title={structured ? "Show JSON as one line (raw)" : "Show JSON as structured key-value lines"}
              aria-pressed={structured}
              onClick={() => setStructured((v) => !v)}
            >
              <Braces />
            </Button>
            <Button
              variant={wrap ? "secondary" : "ghost"}
              size="icon-sm"
              title={wrap ? "Disable line wrap" : "Wrap long lines"}
              onClick={() => setWrap((w) => !w)}
            >
              <WrapText />
            </Button>
            <Button variant="ghost" size="icon-sm" title="Copy visible lines" onClick={copy} disabled={!visible.length}>
              <Copy />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              title={fullscreen ? "Exit fullscreen (Esc)" : "Fullscreen"}
              aria-label={fullscreen ? "Exit fullscreen" : "Fullscreen"}
              onClick={() => setFullscreen((f) => !f)}
            >
              {fullscreen ? <Minimize2 /> : <Maximize2 />}
            </Button>
          </div>
        </div>

        {/* Lines */}
        <div
          ref={scroller}
          onScroll={onScroll}
          className="dark relative min-h-0 flex-1 overflow-auto bg-[#0c0c0e] font-mono text-xs leading-5 text-foreground"
        >
          {visible.length === 0 ? (
            <p className="p-4 font-sans text-sm text-muted-foreground">
              {lines.length ? "No lines match the filter." : emptyText}
            </p>
          ) : (
            <div className={cn("relative", !wrap && "min-w-max")} style={{ height: virtualizer.getTotalSize() }}>
              {virtualizer.getVirtualItems().map((row) => {
                const line = visible[row.index];
                const style = line.level ? LEVEL_STYLE[line.level] : null;
                return (
                  <div
                    key={row.key}
                    data-index={row.index}
                    ref={virtualizer.measureElement}
                    className={cn("absolute top-0 left-0 flex w-full hover:bg-white/[0.04]", style?.row)}
                    style={{ transform: `translateY(${row.start}px)` }}
                  >
                    {/* Level bar */}
                    <span
                      className="w-[3px] shrink-0"
                      style={{ background: line.level === "error" || line.level === "warn" ? style!.color : "transparent" }}
                      aria-hidden
                    />
                    {/* Line number */}
                    <span
                      className="shrink-0 pr-3 pl-2 text-right text-muted-foreground/50 select-none tabular-nums"
                      style={{ width: `${gutterDigits + 2}ch` }}
                    >
                      {line.number}
                    </span>
                    {hasTimestamps && (
                      <span
                        className="w-[20ch] shrink-0 pr-3 text-right text-muted-foreground/70 tabular-nums"
                        title={line.timestamp ?? undefined}
                      >
                        {line.timestamp ? formatTime(line.timestamp) : ""}
                      </span>
                    )}
                    {lineSources && (
                      <span
                        className="shrink-0 truncate pr-3 text-left [direction:rtl]"
                        style={{ width: `${sourceWidth + 3}ch`, color: sourceColor((lineSourceDetails ?? lineSources)[line.number - 1] ?? "") }}
                        title={(lineSourceDetails ?? lineSources)[line.number - 1]}
                      >
                        {/* Right-to-left clipping keeps the end of the name; the mark keeps the text itself left-to-right. */}
                        {"\u200e"}
                        {lineSources[line.number - 1]}
                      </span>
                    )}
                    <span
                      className="w-[3.5ch] shrink-0 font-semibold select-none"
                      style={{ color: style?.color }}
                    >
                      {style?.label ?? ""}
                    </span>
                    <span
                      className={cn(
                        "min-w-0 flex-1 pr-4",
                        wrap ? "break-all whitespace-pre-wrap" : "whitespace-pre",
                        style?.text ?? "text-foreground/90",
                      )}
                    >
                      {structured && line.json ? (
                        <>
                          {line.json.prefix.trim() && <div>{highlight(line.json.prefix.trimEnd(), query)}</div>}
                          <div className="whitespace-normal">
                            <JsonEntries value={line.json.value} depth={0} query={query} />
                          </div>
                        </>
                      ) : (
                        highlight(line.text, query)
                      )}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-3 border-t bg-muted/30 px-3 py-1.5 text-xs text-muted-foreground">
          <span className="flex min-w-0 items-center gap-3">
            {status && <span className="truncate">{status}</span>}
            <span className="shrink-0 tabular-nums">
              {visible.length !== parsed.length ? `${visible.length} of ${parsed.length} lines` : `${parsed.length} lines`}
            </span>
            {counts.errors > 0 && (
              <button
                type="button"
                className="inline-flex shrink-0 items-center gap-1 hover:text-foreground"
                onClick={() => setLevelFilter("error")}
                title="Show errors only"
              >
                <span className="size-2 rounded-full" style={{ background: STATUS_COLORS.critical }} />
                {counts.errors} errors
              </button>
            )}
            {counts.warnings > 0 && (
              <button
                type="button"
                className="inline-flex shrink-0 items-center gap-1 hover:text-foreground"
                onClick={() => setLevelFilter("warn")}
                title="Show warnings and errors"
              >
                <span className="size-2 rounded-full" style={{ background: STATUS_COLORS.warning }} />
                {counts.warnings} warnings
              </button>
            )}
          </span>
          {!stick && (
            <Button variant="ghost" size="xs" onClick={() => setStick(true)}>
              <ArrowDownToLine /> Jump to latest
            </Button>
          )}
        </div>
      </div>
    </div>
  );

  // Fullscreen renders into <body> so no ancestor can clip or offset it.
  return fullscreen ? (
    <>
      <div className="flex-1 rounded-lg border border-dashed p-4 text-sm text-muted-foreground">
        Logs are open in fullscreen.
      </div>
      {createPortal(view, document.body)}
    </>
  ) : (
    view
  );
}

