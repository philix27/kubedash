// Reads an OpenAPI 3.x or Swagger 2.0 document into the flat shape the API
// docs view works with: a list of operations with their parameters, request
// body and responses, with `$ref`s resolved and example values filled in.

import { parse as parseYaml } from "yaml";

export type ParamLocation = "path" | "query" | "header" | "cookie";

export interface ApiParam {
  name: string;
  in: ParamLocation;
  required: boolean;
  description: string;
  /** e.g. "string", "integer (int64)", "array of string". */
  type: string;
  /** A value to start from; empty when the document suggests none. */
  example: string;
  enum: string[];
}

export interface ApiBody {
  contentType: string;
  required: boolean;
  /** An example request body as text. */
  example: string;
}

export interface ApiResponseDoc {
  /** "200", "404", "default". */
  status: string;
  description: string;
  /** An example response body as text, when the document describes one. */
  example: string | null;
}

export interface ApiOperation {
  /** Unique within the document: "GET /pets/{id}". */
  id: string;
  method: string;
  path: string;
  tag: string;
  summary: string;
  description: string;
  deprecated: boolean;
  parameters: ApiParam[];
  body: ApiBody | null;
  responses: ApiResponseDoc[];
}

export interface ApiSpec {
  title: string;
  version: string;
  description: string;
  /** "OpenAPI 3.0.3", "Swagger 2.0". */
  format: string;
  /** Base URLs the document names. May be relative ("/api/v1"). */
  servers: string[];
  /** Tags in display order. */
  tags: string[];
  operations: ApiOperation[];
}

type Json = Record<string, unknown>;

const METHODS = ["get", "post", "put", "patch", "delete", "head", "options"] as const;
const MAX_DEPTH = 8;

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === "string" ? v : "");

/** Follows local `$ref`s ("#/components/schemas/Pet"). Unknown refs resolve to {}. */
function deref(root: Json, value: unknown, seen: Set<string> = new Set()): Json {
  let current = value;
  for (let i = 0; i < 20 && isObject(current) && typeof current.$ref === "string"; i++) {
    const ref = current.$ref;
    if (!ref.startsWith("#/") || seen.has(ref)) return {};
    seen.add(ref);
    current = ref
      .slice(2)
      .split("/")
      .map((part) => decodeURIComponent(part.replace(/~1/g, "/").replace(/~0/g, "~")))
      .reduce<unknown>((node, key) => (isObject(node) || Array.isArray(node) ? (node as Json)[key] : undefined), root);
  }
  return isObject(current) ? current : {};
}

/** A plausible value for a schema, for example bodies. */
function sample(root: Json, schema: unknown, depth = 0, path: Set<string> = new Set()): unknown {
  if (depth > MAX_DEPTH || !isObject(schema)) return null;
  // A schema that refers back to one being built ends the recursion.
  const ref = typeof schema.$ref === "string" ? schema.$ref : null;
  if (ref && path.has(ref)) return null;
  const inner = ref ? new Set(path).add(ref) : path;
  const s = deref(root, schema);

  if (s.example !== undefined) return s.example;
  if (s.default !== undefined) return s.default;
  if (Array.isArray(s.enum) && s.enum.length) return s.enum[0];
  if (Array.isArray(s.allOf)) {
    const merged: Json = {};
    for (const part of s.allOf) {
      const value = sample(root, part, depth + 1, inner);
      if (isObject(value)) Object.assign(merged, value);
    }
    return merged;
  }
  const choice = (Array.isArray(s.oneOf) && s.oneOf[0]) || (Array.isArray(s.anyOf) && s.anyOf[0]);
  if (choice) return sample(root, choice, depth + 1, inner);

  const type = Array.isArray(s.type) ? s.type.find((t) => t !== "null") : s.type;
  if (type === "object" || isObject(s.properties) || isObject(s.additionalProperties)) {
    const out: Json = {};
    for (const [key, prop] of Object.entries(isObject(s.properties) ? s.properties : {})) {
      if (isObject(prop) && deref(root, prop).readOnly === true) continue;
      out[key] = sample(root, prop, depth + 1, inner);
    }
    if (isObject(s.additionalProperties)) out.key = sample(root, s.additionalProperties, depth + 1, inner);
    return out;
  }
  if (type === "array") return [sample(root, s.items, depth + 1, inner)];
  if (type === "integer" || type === "number") return 0;
  if (type === "boolean") return false;
  if (type === "string") {
    switch (s.format) {
      case "date-time":
        return "2026-01-01T00:00:00Z";
      case "date":
        return "2026-01-01";
      case "uuid":
        return "00000000-0000-0000-0000-000000000000";
      case "email":
        return "user@example.com";
      case "uri":
      case "url":
        return "https://example.com";
      default:
        return "string";
    }
  }
  return null;
}

function typeText(root: Json, schema: unknown): string {
  const s = deref(root, schema);
  const type = Array.isArray(s.type) ? s.type.filter((t) => t !== "null").join(" | ") : text(s.type);
  if (type === "array") return `array of ${typeText(root, s.items) || "any"}`;
  const base = type || (isObject(s.properties) ? "object" : "");
  return s.format ? `${base} (${text(s.format)})` : base;
}

const asText = (value: unknown): string =>
  value === undefined || value === null ? "" : typeof value === "string" ? value : JSON.stringify(value);

const pretty = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value, null, 2));

/** Picks JSON when offered, otherwise the first content type. */
function pickContent(content: unknown): [string, Json] | null {
  if (!isObject(content)) return null;
  const types = Object.keys(content);
  const type = types.find((t) => /json/i.test(t)) ?? types[0];
  return type && isObject(content[type]) ? [type, content[type]] : null;
}

/** An example for an OpenAPI 3 media type: its own example(s), else one made from the schema. */
function mediaExample(root: Json, media: Json): string {
  if (media.example !== undefined) return pretty(media.example);
  if (isObject(media.examples)) {
    const first = deref(root, Object.values(media.examples)[0]);
    if (first.value !== undefined) return pretty(first.value);
  }
  return media.schema === undefined ? "" : pretty(sample(root, media.schema));
}

function formExample(fields: Json[]): string {
  return fields.map((f) => `${encodeURIComponent(text(f.name))}=${encodeURIComponent(asText(f.example ?? f.default))}`).join("&");
}

function parameters(root: Json, raw: unknown[]): { params: ApiParam[]; bodyParam: Json | null; formFields: Json[] } {
  const params: ApiParam[] = [];
  const formFields: Json[] = [];
  let bodyParam: Json | null = null;
  for (const item of raw) {
    const p = deref(root, item);
    const where = text(p.in);
    if (where === "body") {
      bodyParam = p;
      continue;
    }
    if (where === "formData") {
      formFields.push(p);
      continue;
    }
    if (!["path", "query", "header", "cookie"].includes(where) || !text(p.name)) continue;
    // OpenAPI 3 puts type information in `schema`; Swagger 2 on the parameter itself.
    const schema = isObject(p.schema) ? deref(root, p.schema) : p;
    const options = Array.isArray(schema.enum) ? schema.enum.map(asText) : [];
    params.push({
      name: text(p.name),
      in: where as ParamLocation,
      required: p.required === true || where === "path",
      description: text(p.description),
      type: typeText(root, schema),
      example: asText(p.example ?? schema.example ?? schema.default ?? options[0]),
      enum: options,
    });
  }
  return { params, bodyParam, formFields };
}

/** Base URLs of an OpenAPI 3 document, with `{variables}` set to their defaults. */
function servers3(doc: Json): string[] {
  if (!Array.isArray(doc.servers)) return [];
  return doc.servers
    .filter(isObject)
    .map((s) => {
      const variables = isObject(s.variables) ? s.variables : {};
      return text(s.url).replace(/\{([^}]+)\}/g, (whole, name: string) => {
        const v = variables[name];
        return isObject(v) && v.default !== undefined ? asText(v.default) : whole;
      });
    })
    .filter(Boolean);
}

/** Base URLs of a Swagger 2 document from `schemes`, `host` and `basePath`. */
function servers2(doc: Json): string[] {
  const base = text(doc.basePath).replace(/\/$/, "");
  const host = text(doc.host);
  if (!host) return base ? [base] : [];
  const schemes = Array.isArray(doc.schemes) && doc.schemes.length ? doc.schemes.map(text) : ["https"];
  return schemes.filter((s) => s === "http" || s === "https").map((s) => `${s}://${host}${base}`);
}

/**
 * Parses an OpenAPI / Swagger document given as JSON or YAML text. Throws an
 * Error with a message fit to show when the text isn't such a document.
 */
export function parseSpec(source: string): ApiSpec {
  const trimmed = source.trim();
  let doc: unknown;
  try {
    doc = trimmed.startsWith("{") ? JSON.parse(trimmed) : parseYaml(trimmed);
  } catch (err) {
    throw new Error(`The document is not valid JSON or YAML: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isObject(doc)) throw new Error("The document is not an OpenAPI or Swagger document.");
  const version3 = text(doc.openapi);
  const version2 = text(doc.swagger);
  if (!version3 && !version2) {
    throw new Error('This is not an OpenAPI or Swagger document: it has no "openapi" or "swagger" field.');
  }
  if (!isObject(doc.paths)) throw new Error('The document has no "paths", so there is nothing to show.');

  const info = isObject(doc.info) ? doc.info : {};
  const consumes = Array.isArray(doc.consumes) ? doc.consumes.map(text) : [];
  const operations: ApiOperation[] = [];
  const tags: string[] = Array.isArray(doc.tags) ? doc.tags.filter(isObject).map((t) => text(t.name)).filter(Boolean) : [];

  for (const [path, rawItem] of Object.entries(doc.paths)) {
    const item = deref(doc, rawItem);
    const shared = Array.isArray(item.parameters) ? item.parameters : [];
    for (const method of METHODS) {
      if (!isObject(item[method])) continue;
      const op = item[method];
      // Operation parameters replace path-level ones with the same name and place.
      const own = Array.isArray(op.parameters) ? op.parameters : [];
      const key = (p: unknown) => {
        const d = deref(doc, p);
        return `${text(d.in)}:${text(d.name)}`;
      };
      const ownKeys = new Set(own.map(key));
      const { params, bodyParam, formFields } = parameters(doc, [...shared.filter((p) => !ownKeys.has(key(p))), ...own]);

      let body: ApiBody | null = null;
      if (isObject(op.requestBody)) {
        const requestBody = deref(doc, op.requestBody);
        const picked = pickContent(requestBody.content);
        if (picked) {
          body = { contentType: picked[0], required: requestBody.required === true, example: mediaExample(doc, picked[1]) };
        }
      } else if (bodyParam) {
        const types = Array.isArray(op.consumes) ? op.consumes.map(text) : consumes;
        body = {
          contentType: types.find((t) => /json/i.test(t)) ?? types[0] ?? "application/json",
          required: bodyParam.required === true,
          example: pretty(sample(doc, bodyParam.schema)),
        };
      } else if (formFields.length) {
        body = {
          contentType: "application/x-www-form-urlencoded",
          required: formFields.some((f) => f.required === true),
          example: formExample(formFields),
        };
      }

      const responses: ApiResponseDoc[] = Object.entries(isObject(op.responses) ? op.responses : {}).map(
        ([status, raw]) => {
          const r = deref(doc, raw);
          const picked = pickContent(r.content);
          const example = picked
            ? mediaExample(doc, picked[1])
            : r.schema !== undefined
              ? pretty(sample(doc, r.schema))
              : "";
          return { status, description: text(r.description), example: example || null };
        },
      );

      const tag = (Array.isArray(op.tags) && text(op.tags[0])) || "default";
      if (!tags.includes(tag)) tags.push(tag);
      operations.push({
        id: `${method.toUpperCase()} ${path}`,
        method: method.toUpperCase(),
        path,
        tag,
        summary: text(op.summary),
        description: text(op.description),
        deprecated: op.deprecated === true,
        parameters: params,
        body,
        responses,
      });
    }
  }

  return {
    title: text(info.title) || "Untitled API",
    version: text(info.version),
    description: text(info.description),
    format: version3 ? `OpenAPI ${version3}` : `Swagger ${version2}`,
    servers: version3 ? servers3(doc) : servers2(doc),
    tags: tags.filter((t) => operations.some((o) => o.tag === t)),
    operations,
  };
}

/** Makes a server URL from the document absolute, using where the document came from. */
export function resolveServer(server: string, sourceUrl: string | null): string | null {
  try {
    const url = sourceUrl ? new URL(server, sourceUrl) : new URL(server);
    return /^https?:$/.test(url.protocol) ? url.toString().replace(/\/$/, "") : null;
  } catch {
    return null;
  }
}

/** The full URL of a request: base, path with `{params}` filled in, and query string. */
export function buildUrl(
  baseUrl: string,
  path: string,
  pathValues: Record<string, string>,
  query: [string, string][],
): string {
  const filled = path.replace(/\{([^}]+)\}/g, (whole, name: string) =>
    pathValues[name] ? encodeURIComponent(pathValues[name]) : whole,
  );
  const search = query.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
  return `${baseUrl.replace(/\/+$/, "")}${filled.startsWith("/") ? "" : "/"}${filled}${search ? `?${search}` : ""}`;
}
