// Lightweight YAML tokenizer for syntax colouring. It covers the YAML that
// the `yaml` package emits for Kubernetes objects (block mappings, sequences,
// scalars, block strings, comments) rather than the full YAML grammar.

export type YamlTokenType = "key" | "string" | "number" | "literal" | "punct" | "comment" | "plain";

export interface YamlToken {
  /** Offsets into the full text, end exclusive. */
  start: number;
  end: number;
  type: YamlTokenType;
}

const NUMBER = /^[-+]?(?:\d[\d_]*(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$|^0x[0-9a-fA-F]+$|^0o[0-7]+$/;
const LITERAL = /^(?:true|false|null|~|True|False|Null|NULL|TRUE|FALSE)$/;
const BLOCK_INDICATOR = /^[|>][-+]?\d*$/;
// key: (plain or quoted), followed by a space or end of line.
const KEY = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s#'"][^:#]*?)(:)(?=\s|$)/;

function scalarType(text: string): YamlTokenType {
  if (text.startsWith('"') || text.startsWith("'")) return "string";
  if (NUMBER.test(text)) return "number";
  if (LITERAL.test(text)) return "literal";
  return "string";
}

export function tokenizeYaml(text: string): YamlToken[] {
  const tokens: YamlToken[] = [];
  const push = (start: number, end: number, type: YamlTokenType) => {
    if (end > start) tokens.push({ start, end, type });
  };

  let offset = 0;
  // Inside a block scalar (`key: |`): lines indented deeper than this are text.
  let blockIndent: number | null = null;

  for (const line of text.split("\n")) {
    const lineStart = offset;
    offset += line.length + 1;
    const indent = line.length - line.trimStart().length;

    if (blockIndent !== null) {
      if (line.trim() === "" || indent > blockIndent) {
        push(lineStart + indent, lineStart + line.length, "string");
        continue;
      }
      blockIndent = null;
    }

    let pos = indent;
    // Sequence markers, possibly nested: "- - value"
    while (line.startsWith("- ", pos) || (line[pos] === "-" && pos === line.length - 1)) {
      push(lineStart + pos, lineStart + pos + 1, "punct");
      pos += 2;
    }
    if (pos >= line.length) continue;

    if (line[pos] === "#") {
      push(lineStart + pos, lineStart + line.length, "comment");
      continue;
    }

    const rest = line.slice(pos);
    const key = KEY.exec(rest);
    let valueFrom = pos;
    if (key) {
      push(lineStart + pos, lineStart + pos + key[1].length, "key");
      push(lineStart + pos + key[1].length, lineStart + pos + key[0].length, "punct");
      valueFrom = pos + key[0].length;
    }

    // Value (with an optional trailing comment).
    const valueText = line.slice(valueFrom);
    const lead = valueText.length - valueText.trimStart().length;
    let value = valueText.trim();
    let commentAt = -1;
    if (!value.startsWith('"') && !value.startsWith("'")) {
      const m = / #/.exec(value);
      if (m) {
        commentAt = m.index;
        value = value.slice(0, m.index).trimEnd();
      }
    }
    if (!value) continue;
    const vStart = lineStart + valueFrom + lead;

    if (BLOCK_INDICATOR.test(value)) {
      push(vStart, vStart + value.length, "punct");
      // The block's text lines are indented deeper than this line.
      blockIndent = indent;
    } else if (value === "{}" || value === "[]") {
      push(vStart, vStart + value.length, "punct");
    } else {
      push(vStart, vStart + value.length, key || pos > indent ? scalarType(value) : "plain");
    }
    if (commentAt >= 0) push(vStart + commentAt + 1, lineStart + line.length, "comment");
  }
  return tokens;
}
