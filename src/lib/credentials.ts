import { invoke } from "@tauri-apps/api/core";

export type AuthMethod = "password" | "key";

/** A stored SSH credential. Secrets live in the macOS Keychain and never reach the webview. */
export interface SshCredential {
  id: number;
  name: string;
  host: string;
  port: number;
  username: string;
  authMethod: AuthMethod;
  keyPath: string | null;
  hasPassword: boolean;
  hasPassphrase: boolean;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
  /** Namespace last selected on the dashboard; null = all namespaces. */
  lastNamespace: string | null;
}

export interface SshCredentialInput {
  /** Omit to create; set to update an existing credential. */
  id?: number;
  name: string;
  host: string;
  port: number;
  username: string;
  authMethod: AuthMethod;
  /** On update, leave empty to keep the stored password. */
  password?: string;
  keyPath?: string;
  /** On update, leave empty to keep the stored passphrase (same key file). */
  passphrase?: string;
}

export const listSshCredentials = () =>
  invoke<SshCredential[]>("list_ssh_credentials");

export const saveSshCredential = (input: SshCredentialInput) =>
  invoke<SshCredential>("save_ssh_credential", { input });

export const deleteSshCredential = (id: number) =>
  invoke<void>("delete_ssh_credential", { id });

/** Remembers the dashboard namespace for a connection (null = all). */
export const setLastNamespace = (id: number, namespace: string | null) =>
  invoke<void>("set_last_namespace", { id, namespace });

export const touchSshCredential = (id: number) =>
  invoke<SshCredential>("touch_ssh_credential", { id });

/** Tauri command errors arrive as `{ code, message }` objects (or strings). */
export function errorMessage(err: unknown): string {
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message;
  if (typeof err === "object" && err !== null && "message" in err) {
    return String((err as { message: unknown }).message);
  }
  return String(err);
}
