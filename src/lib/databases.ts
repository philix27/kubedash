import { invoke } from "@tauri-apps/api/core";

export type DbEngine = "postgres" | "mysql";

export const ENGINE_LABEL: Record<DbEngine, string> = {
  postgres: "PostgreSQL",
  mysql: "MySQL / MariaDB",
};

/** Encryption of the hop from the SSH host to the database server. */
export type TlsMode = "prefer" | "require" | "verify";

export const TLS_LABEL: Record<TlsMode, string> = {
  prefer: "Prefer (not verified)",
  require: "Require (not verified)",
  verify: "Require & verify certificate",
};

export const DEFAULT_PORT: Record<DbEngine, number> = { postgres: 5432, mysql: 3306 };

/** A saved database connection. The password stays in the Keychain. */
export interface DbConnection {
  id: number;
  credentialId: number;
  name: string;
  engine: DbEngine;
  /** As seen from the SSH host; null when a socket is used. */
  host: string | null;
  port: number;
  socketPath: string | null;
  username: string;
  database: string | null;
  hasPassword: boolean;
  lastUsedAt: string | null;
  tlsMode: TlsMode;
  caCertPath: string | null;
}

export interface DbConnectionInput {
  id?: number;
  credentialId: number;
  name: string;
  engine: DbEngine;
  host?: string | null;
  port?: number | null;
  socketPath?: string | null;
  username: string;
  /** Blank on edit keeps the saved password. */
  password?: string;
  clearPassword?: boolean;
  database?: string | null;
  tlsMode?: TlsMode;
  caCertPath?: string | null;
}

export interface DbSessionInfo {
  connectionId: number;
  engine: DbEngine;
  serverVersion: string;
  database: string | null;
  user: string;
}

export interface TableInfo {
  schema: string;
  name: string;
  kind: string;
  rows: number | null;
  sizeBytes: number | null;
}

export interface ColumnInfo {
  name: string;
  dataType: string;
  nullable: boolean;
  default: string | null;
  primaryKey: boolean;
}

export interface TablePreview {
  columns: ColumnInfo[];
  rows: Record<string, unknown>[];
  truncated: boolean;
}

export const listDbConnections = (credentialId: number) =>
  invoke<DbConnection[]>("list_db_connections", { credentialId });

export const saveDbConnection = (input: DbConnectionInput) =>
  invoke<DbConnection>("save_db_connection", { input });

export const deleteDbConnection = (id: number) => invoke<void>("delete_db_connection", { id });

export const testDbConnection = (input: DbConnectionInput) =>
  invoke<DbSessionInfo>("test_db_connection", { input });

export const openDatabase = (id: number) => invoke<DbSessionInfo>("open_database", { id });

export const closeDatabase = (id: number) => invoke<void>("close_database", { id });

export const listDbTables = (id: number) => invoke<TableInfo[]>("list_db_tables", { id });

export const dbTablePreview = (id: number, schema: string, table: string, limit = 100) =>
  invoke<TablePreview>("db_table_preview", { id, schema, table, limit });

/** Hosts that are the SSH host itself, where the tunnel already covers the whole path. */
export const isLocalHost = (host: string) => ["localhost", "127.0.0.1", "::1", ""].includes(host.trim().toLowerCase());

/** Where the database is, for display: "host:port" or the socket path. */
export function dbLocation(c: Pick<DbConnection, "host" | "port" | "socketPath">): string {
  return c.socketPath ?? `${c.host}:${c.port}`;
}
