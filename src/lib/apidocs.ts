import { invoke } from "@tauri-apps/api/core";

/** A saved OpenAPI / Swagger document. */
export interface ApiDoc {
  id: number;
  credentialId: number;
  name: string;
  /** Where the document was fetched from; null when it was pasted. */
  sourceUrl: string | null;
  updatedAt: string;
}

export interface NameValue {
  name: string;
  value: string;
}

/** One place to send requests to, e.g. "dev" or "staging". */
export interface ApiEnvironment {
  name: string;
  baseUrl: string;
  /** Sent with every request, e.g. Authorization. */
  headers: NameValue[];
}

export interface ApiDocContent extends ApiDoc {
  /** The document as text (JSON or YAML). */
  spec: string;
  environments: ApiEnvironment[];
}

export interface ApiDocInput {
  id: number | null;
  credentialId: number;
  name: string;
  sourceUrl: string | null;
  spec: string;
}

export interface ApiRequest {
  method: string;
  url: string;
  headers: NameValue[];
  body: string | null;
}

export interface ApiResponse {
  status: number;
  statusText: string;
  headers: NameValue[];
  /** The body as text; empty when it is binary. */
  body: string;
  binary: boolean;
  /** The body was longer than the limit and is cut off. */
  truncated: boolean;
  sizeBytes: number;
  durationMs: number;
  /** The address that answered, after redirects. */
  url: string;
}

export const listApiDocs = (credentialId: number) => invoke<ApiDoc[]>("list_api_docs", { credentialId });

export const getApiDoc = (id: number) => invoke<ApiDocContent>("get_api_doc", { id });

export const saveApiDoc = (input: ApiDocInput) => invoke<ApiDoc>("save_api_doc", { input });

export const deleteApiDoc = (id: number) => invoke<void>("delete_api_doc", { id });

/** Environments hold tokens, so the backend keeps them in the Keychain. */
export const saveApiEnvironments = (id: number, environments: ApiEnvironment[]) =>
  invoke<void>("save_api_environments", { id, environments });

/** Downloads a document. The webview can't; the backend does, from this Mac. */
export const fetchApiSpec = (url: string) => invoke<string>("fetch_api_spec", { url });

/** Sends a request from this Mac. Resolves for any HTTP status; rejects only when nothing answered. */
export const sendApiRequest = (request: ApiRequest) => invoke<ApiResponse>("send_api_request", { request });
