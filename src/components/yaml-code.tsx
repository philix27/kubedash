import type { ReactNode } from "react";

import { tokenizeYaml, type YamlTokenType } from "@/lib/yaml-tokens";

/** Syntax colours, shared with the structured JSON log view. */
const TOKEN_CLASS: Record<YamlTokenType, string | undefined> = {
  key: "text-[#79b8ff]",
  string: "text-[#a5d6a7]",
  number: "text-[#f2a65a]",
  literal: "text-[#c49cff]",
  punct: "text-muted-foreground",
  comment: "text-muted-foreground italic",
  plain: undefined,
};

/**
 * Colourised YAML. Search matches (start offsets, all `matchLength` long) are
 * wrapped in `<mark data-match={i}>`; colour runs are split at match edges so
 * both layers coexist.
 */
export function renderYaml(
  text: string,
  matches: number[] = [],
  matchLength = 0,
  active = -1,
): ReactNode[] {
  // Colour runs covering the whole text, gaps filled with uncoloured text.
  const runs: { start: number; end: number; cls?: string }[] = [];
  let pos = 0;
  for (const t of tokenizeYaml(text)) {
    if (t.start > pos) runs.push({ start: pos, end: t.start });
    runs.push({ start: t.start, end: t.end, cls: TOKEN_CLASS[t.type] });
    pos = t.end;
  }
  if (pos < text.length) runs.push({ start: pos, end: text.length });

  const spans = (from: number, to: number, keyPrefix: string): ReactNode[] => {
    const out: ReactNode[] = [];
    for (const r of runs) {
      if (r.end <= from) continue;
      if (r.start >= to) break;
      const s = text.slice(Math.max(r.start, from), Math.min(r.end, to));
      out.push(
        r.cls ? (
          <span key={`${keyPrefix}${r.start}`} className={r.cls}>
            {s}
          </span>
        ) : (
          s
        ),
      );
    }
    return out;
  };

  if (!matches.length || !matchLength) return spans(0, text.length, "t");

  const nodes: ReactNode[] = [];
  let at = 0;
  matches.forEach((start, i) => {
    nodes.push(...spans(at, start, `g${i}-`));
    nodes.push(
      <mark
        key={`m${i}`}
        data-match={i}
        className={
          i === active
            ? "rounded-[2px] bg-[#fbb315] text-black [&>span]:text-black"
            : "rounded-[2px] bg-[#fbb315]/30 text-inherit"
        }
      >
        {spans(start, start + matchLength, `m${i}-`)}
      </mark>,
    );
    at = start + matchLength;
  });
  nodes.push(...spans(at, text.length, "end-"));
  return nodes;
}
