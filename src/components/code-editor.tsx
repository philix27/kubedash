import type { ReactNode } from "react";

import { cn } from "@/lib/utils";

/** Longer text is shown without colours, to keep typing and scrolling smooth. */
const HIGHLIGHT_LIMIT = 200_000;

const KEY = "text-[#0550ae] dark:text-[#79c0ff]";
const STRING = "text-[#0a7d3c] dark:text-[#7ee0a1]";
const NUMBER = "text-[#b35900] dark:text-[#f0b24a]";
const KEYWORD = "text-[#8250df] dark:text-[#c3a6ff]";
const PUNCTUATION = "text-muted-foreground";

// A string (with the colon after it when it is a key), a keyword, a number, or punctuation.
const JSON_TOKEN =
  /("(?:\\.|[^"\\\n])*"?)(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|([{}[\],:])/g;

/** Whether `text` is worth colouring as JSON. */
export function looksLikeJson(text: string, contentType?: string): boolean {
  if (contentType && /json/i.test(contentType)) return true;
  return /^\s*[{[]/.test(text);
}

/**
 * Colours JSON by token. Works on text that is not valid JSON (yet), so it
 * can follow what is being typed.
 */
export function highlightJson(text: string): ReactNode {
  if (text.length > HIGHLIGHT_LIMIT) return text;
  const out: ReactNode[] = [];
  let last = 0;
  let n = 0;
  for (const m of text.matchAll(JSON_TOKEN)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[1] !== undefined) {
      out.push(
        <span key={n++} className={m[2] ? KEY : STRING}>
          {m[1]}
        </span>,
      );
      if (m[2]) {
        out.push(
          <span key={n++} className={PUNCTUATION}>
            {m[2]}
          </span>,
        );
      }
    } else {
      out.push(
        <span key={n++} className={m[3] ? KEYWORD : m[4] ? NUMBER : PUNCTUATION}>
          {m[0]}
        </span>,
      );
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const TEXT = "font-mono text-xs leading-relaxed whitespace-pre [tab-size:2]";

/** Read-only text, coloured when it is JSON. */
export function CodeBlock({ text, contentType, className }: { text: string; contentType?: string; className?: string }) {
  return (
    <pre className={cn("overflow-auto rounded-md p-3 select-text", TEXT, className)}>
      {looksLikeJson(text, contentType) ? highlightJson(text) : text}
    </pre>
  );
}

/**
 * A plain text editor that colours JSON as it is typed: a transparent
 * textarea lies over a coloured copy of its own text.
 */
export function CodeEditor({
  value,
  onChange,
  contentType,
  className,
  "aria-label": ariaLabel,
}: {
  value: string;
  onChange: (value: string) => void;
  contentType?: string;
  className?: string;
  "aria-label"?: string;
}) {
  const coloured = looksLikeJson(value, contentType);
  return (
    <div
      className={cn(
        "max-h-[28rem] min-h-32 overflow-auto",
        className,
      )}
    >
      {/* As wide and tall as the text, so the two layers scroll as one. */}
      <div className="relative min-h-32 w-max min-w-full">
        <pre aria-hidden className={cn("pointer-events-none px-4 py-3", TEXT)}>
          {coloured ? highlightJson(value) : value}
          {/* Keeps the last, empty line as tall as the others. */}
          {"\n"}
        </pre>
        <textarea
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            // Tab indents instead of leaving the editor.
            if (e.key !== "Tab" || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
            e.preventDefault();
            const el = e.currentTarget;
            const { selectionStart: start, selectionEnd: end } = el;
            onChange(`${value.slice(0, start)}  ${value.slice(end)}`);
            requestAnimationFrame(() => el.setSelectionRange(start + 2, start + 2));
          }}
          spellCheck={false}
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          wrap="off"
          aria-label={ariaLabel}
          className={cn(
            "absolute inset-0 size-full resize-none overflow-hidden bg-transparent px-4 py-3 text-transparent caret-foreground outline-none selection:bg-[#338ced]/30",
            TEXT,
          )}
        />
      </div>
    </div>
  );
}
