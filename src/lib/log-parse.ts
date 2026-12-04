// Parsing of Kubernetes container log lines for the log viewer.

export type LogLevel = "error" | "warn" | "info" | "debug" | null;

/** Kubernetes' `timestamps=true` prefix: RFC 3339 with nanoseconds, then a space. */
const TIMESTAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})) /;

// Level detection covers plain tokens (ERROR, [WARN]), logfmt (level=warn),
// JSON ("level":"error"), and klog prefixes (E1203 12:00:00.000000 ...).
const LEVEL_PATTERNS: [Exclude<LogLevel, null>, RegExp][] = [
  ["error", /\b(?:ERROR|ERR|FATAL|CRIT(?:ICAL)?|PANIC|SEVERE|EMERG|ALERT)\b|\blevel[=:]\s*"?(?:error|err|fatal|panic|critical|crit)\b|"(?:level|severity|lvl)"\s*:\s*"(?:error|err|fatal|panic|critical|crit)"|^E\d{4} /i],
  ["warn", /\b(?:WARN|WARNING)\b|\blevel[=:]\s*"?(?:warn|warning)\b|"(?:level|severity|lvl)"\s*:\s*"(?:warn|warning)"|^W\d{4} /i],
  ["info", /\b(?:INFO|NOTICE)\b|\blevel[=:]\s*"?info\b|"(?:level|severity|lvl)"\s*:\s*"info"|^I\d{4} /i],
  ["debug", /\b(?:DEBUG|TRACE)\b|\blevel[=:]\s*"?(?:debug|trace)\b|"(?:level|severity|lvl)"\s*:\s*"(?:debug|trace)"|^D\d{4} /i],
];

export interface ParsedLine {
  /** 1-based position in the full log. */
  number: number;
  timestamp: string | null;
  text: string;
  level: LogLevel;
  /**
   * When the line holds a JSON object or array: any text before it (e.g.
   * "2024-01-01 INFO ") and the parsed value. Null for non-JSON lines.
   */
  json: { prefix: string; value: object } | null;
}

/**
 * Finds a JSON object/array that runs to the end of the line, optionally after
 * a short prefix such as a logger name or level. Cheap checks first, so plain
 * lines never reach JSON.parse.
 */
export function extractJson(text: string): ParsedLine["json"] {
  const trimmed = text.trimEnd();
  const last = trimmed[trimmed.length - 1];
  if (last !== "}" && last !== "]") return null;
  const open = last === "}" ? "{" : "[";
  // Try each opening brace from the left, so the outermost value wins.
  for (let i = trimmed.indexOf(open); i !== -1 && i < 200; i = trimmed.indexOf(open, i + 1)) {
    try {
      const value = JSON.parse(trimmed.slice(i));
      if (value && typeof value === "object" && (Array.isArray(value) ? value.length > 0 : Object.keys(value).length > 0)) {
        return { prefix: trimmed.slice(0, i), value };
      }
    } catch {
      // not JSON from here; try the next brace
    }
  }
  return null;
}

export function detectLevel(text: string): LogLevel {
  // Plain uppercase tokens only count when uppercase, so prose like "no error"
  // in an INFO line is not flagged; structured fields are matched as written.
  for (const [level, re] of LEVEL_PATTERNS) {
    const m = re.exec(text);
    if (!m) continue;
    const token = m[0];
    const structured = /level|severity|lvl|^[EWID]\d{4}/i.test(token);
    if (structured || token === token.toUpperCase()) return level;
  }
  return null;
}

export function parseLine(raw: string, index: number): ParsedLine {
  const ts = TIMESTAMP.exec(raw);
  const text = ts ? raw.slice(ts[0].length) : raw;
  return { number: index + 1, timestamp: ts ? ts[1] : null, text, level: detectLevel(text), json: extractJson(text) };
}
