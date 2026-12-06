import { useEffect, useState, type FormEvent } from "react";
import { open as openFile } from "@tauri-apps/plugin-dialog";
import { Cable, FolderOpen, Loader2, Network, PlugZap, ShieldAlert } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { errorMessage } from "@/lib/credentials";
import {
  DEFAULT_PORT,
  ENGINE_LABEL,
  isLocalHost,
  TLS_LABEL,
  type TlsMode,
  saveDbConnection,
  testDbConnection,
  type DbConnection,
  type DbConnectionInput,
  type DbEngine,
} from "@/lib/databases";

interface FormState {
  name: string;
  engine: DbEngine;
  via: "tcp" | "socket";
  host: string;
  port: string;
  socketPath: string;
  username: string;
  password: string;
  clearPassword: boolean;
  database: string;
  tlsMode: TlsMode;
  /** The user picked a TLS mode, so stop choosing one from the host. */
  tlsTouched: boolean;
  caCertPath: string;
}

function initial(existing?: DbConnection | null): FormState {
  if (!existing) {
    return {
      name: "",
      engine: "postgres",
      via: "tcp",
      host: "127.0.0.1",
      port: String(DEFAULT_PORT.postgres),
      socketPath: "",
      username: "",
      password: "",
      clearPassword: false,
      database: "",
      tlsMode: "prefer",
      tlsTouched: false,
      caCertPath: "",
    };
  }
  return {
    name: existing.name,
    engine: existing.engine,
    via: existing.socketPath ? "socket" : "tcp",
    host: existing.host ?? "127.0.0.1",
    port: String(existing.port),
    socketPath: existing.socketPath ?? "",
    username: existing.username,
    password: "",
    clearPassword: false,
    database: existing.database ?? "",
    tlsMode: existing.tlsMode,
    tlsTouched: true,
    caCertPath: existing.caCertPath ?? "",
  };
}

const SOCKET_HINT: Record<DbEngine, string> = {
  postgres: "/var/run/postgresql",
  mysql: "/var/run/mysqld/mysqld.sock",
};

/** Add or edit a database reached from the SSH host. */
export function DbConnectionDialog({
  open,
  onOpenChange,
  credentialId,
  sshHost,
  existing,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  credentialId: number;
  sshHost: string;
  existing?: DbConnection | null;
  /** Called with the saved connection; `connect` is true for "Save & connect". */
  onSaved: (saved: DbConnection, connect: boolean) => void;
}) {
  const [form, setForm] = useState<FormState>(() => initial(existing));
  const [busy, setBusy] = useState<"test" | "save" | null>(null);

  useEffect(() => {
    if (open) setForm(initial(existing));
  }, [open, existing]);

  function update<K extends keyof FormState>(key: K, value: FormState[K]) {
    setForm((f) => ({ ...f, [key]: value }));
  }

  function setHost(host: string) {
    // A database on another machine is reached in the clear from the SSH
    // host unless TLS is on: default to requiring it there.
    setForm((f) => ({
      ...f,
      host,
      tlsMode: f.tlsTouched ? f.tlsMode : isLocalHost(host) ? "prefer" : "require",
    }));
  }

  async function browseCa() {
    try {
      const picked = await openFile({
        title: "Select CA certificate",
        multiple: false,
        directory: false,
        filters: [{ name: "Certificate", extensions: ["pem", "crt", "cer"] }],
      });
      if (typeof picked === "string") update("caCertPath", picked);
    } catch (err) {
      toast.error("Could not open file picker", { description: errorMessage(err) });
    }
  }

  function setEngine(engine: DbEngine) {
    setForm((f) => ({
      ...f,
      engine,
      // Swap the port only if it was still the other engine's default.
      port: f.port === String(DEFAULT_PORT[f.engine]) || !f.port ? String(DEFAULT_PORT[engine]) : f.port,
    }));
  }

  function toInput(): DbConnectionInput {
    return {
      id: existing?.id,
      credentialId,
      name: form.name,
      engine: form.engine,
      host: form.via === "tcp" ? form.host : null,
      port: form.port ? Number(form.port) : null,
      socketPath: form.via === "socket" ? form.socketPath : null,
      username: form.username,
      password: form.password || undefined,
      clearPassword: !form.password && form.clearPassword,
      database: form.database || null,
      tlsMode: form.tlsMode,
      caCertPath: form.tlsMode === "verify" ? form.caCertPath || null : null,
    };
  }

  async function test() {
    setBusy("test");
    try {
      const info = await testDbConnection(toInput());
      toast.success("Database connection works", {
        description: `${info.serverVersion}${info.database ? ` · database ${info.database}` : ""} · user ${info.user}`,
      });
    } catch (err) {
      toast.error("Could not connect to the database", { description: errorMessage(err) });
    } finally {
      setBusy(null);
    }
  }

  async function save(e: FormEvent, connect = true) {
    e.preventDefault();
    setBusy("save");
    try {
      const saved = await saveDbConnection(toInput());
      toast.success(existing ? "Database connection updated" : "Database connection saved");
      onOpenChange(false);
      onSaved(saved, connect);
    } catch (err) {
      toast.error("Could not save", { description: errorMessage(err) });
    } finally {
      setBusy(null);
    }
  }

  const savedPassword = existing?.hasPassword && !form.clearPassword;

  return (
    <Dialog open={open} onOpenChange={(o) => !busy && onOpenChange(o)}>
      <DialogContent className="sm:max-w-lg">
        <form onSubmit={(e) => save(e)} className="space-y-4">
          <DialogHeader>
            <DialogTitle>{existing ? "Edit database" : "Add database"}</DialogTitle>
            <DialogDescription>
              Reached through the SSH connection. Host and socket are as seen from{" "}
              <span className="font-mono">{sshHost}</span>. The session is read-only.
            </DialogDescription>
          </DialogHeader>

          <div className="grid grid-cols-[1fr_auto] gap-3">
            <div className="space-y-2">
              <Label htmlFor="db-name">
                Name <span className="font-normal text-muted-foreground">(optional)</span>
              </Label>
              <Input id="db-name" value={form.name} onChange={(e) => update("name", e.target.value)} placeholder="orders-db" />
            </div>
            <div className="space-y-2">
              <Label>Engine</Label>
              <Select value={form.engine} onValueChange={(v) => v && setEngine(v as DbEngine)}>
                <SelectTrigger className="w-44">
                  <SelectValue>{(v: DbEngine) => ENGINE_LABEL[v]}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {(Object.keys(ENGINE_LABEL) as DbEngine[]).map((e) => (
                    <SelectItem key={e} value={e}>
                      {ENGINE_LABEL[e]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="space-y-2">
            <Label>Connect via</Label>
            <Tabs value={form.via} onValueChange={(v) => update("via", v as FormState["via"])}>
              <TabsList className="w-full">
                <TabsTrigger value="tcp">
                  <Network /> Host &amp; port
                </TabsTrigger>
                <TabsTrigger value="socket">
                  <Cable /> Unix socket
                </TabsTrigger>
              </TabsList>
            </Tabs>
          </div>

          {form.via === "tcp" ? (
            <div className="grid grid-cols-[1fr_7rem] gap-3">
              <div className="space-y-2">
                <Label htmlFor="db-host">Host</Label>
                <Input
                  id="db-host"
                  required
                  value={form.host}
                  onChange={(e) => setHost(e.target.value)}
                  placeholder="127.0.0.1 or mydb.xxxx.rds.amazonaws.com"
                  className="font-mono text-xs"
                  spellCheck={false}
                  autoCapitalize="off"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="db-port">Port</Label>
                <Input
                  id="db-port"
                  inputMode="numeric"
                  value={form.port}
                  onChange={(e) => update("port", e.target.value.replace(/\D/g, ""))}
                />
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-[1fr_7rem] gap-3">
              <div className="space-y-2">
                <Label htmlFor="db-socket">Socket path</Label>
                <Input
                  id="db-socket"
                  required
                  value={form.socketPath}
                  onChange={(e) => update("socketPath", e.target.value)}
                  placeholder={SOCKET_HINT[form.engine]}
                  className="font-mono text-xs"
                  spellCheck={false}
                  autoCapitalize="off"
                />
              </div>
              {form.engine === "postgres" && (
                <div className="space-y-2">
                  <Label htmlFor="db-port" title="Postgres socket files are named .s.PGSQL.<port>">
                    Port
                  </Label>
                  <Input
                    id="db-port"
                    inputMode="numeric"
                    value={form.port}
                    onChange={(e) => update("port", e.target.value.replace(/\D/g, ""))}
                  />
                </div>
              )}
            </div>
          )}

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-2">
              <Label htmlFor="db-user">User</Label>
              <Input
                id="db-user"
                required
                value={form.username}
                onChange={(e) => update("username", e.target.value)}
                placeholder={form.engine === "postgres" ? "postgres" : "root"}
                spellCheck={false}
                autoCapitalize="off"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="db-password">Password</Label>
              <Input
                id="db-password"
                type="password"
                value={form.password}
                onChange={(e) => update("password", e.target.value)}
                placeholder={savedPassword ? "•••••••• (saved)" : ""}
                autoComplete="off"
              />
            </div>
          </div>
          {existing?.hasPassword && !form.password && (
            <Label className="-mt-2 flex items-center gap-2 text-xs font-normal text-muted-foreground">
              <Checkbox checked={form.clearPassword} onCheckedChange={(v) => update("clearPassword", v === true)} />
              Remove the saved password
            </Label>
          )}

          <div className="space-y-2">
            <Label htmlFor="db-database">
              Database{" "}
              <span className="font-normal text-muted-foreground">
                ({form.engine === "postgres" ? "opened first; defaults to the user name" : "optional: opened first"})
              </span>
            </Label>
            <Input
              id="db-database"
              value={form.database}
              onChange={(e) => update("database", e.target.value)}
              spellCheck={false}
              autoCapitalize="off"
            />
          </div>

          <div className="space-y-2">
            <Label>TLS to the database</Label>
            <Select
              value={form.tlsMode}
              onValueChange={(v) => v && setForm((f) => ({ ...f, tlsMode: v as TlsMode, tlsTouched: true }))}
            >
              <SelectTrigger className="w-full">
                <SelectValue>{(v: TlsMode) => TLS_LABEL[v]}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {(Object.keys(TLS_LABEL) as TlsMode[]).map((m) => (
                  <SelectItem key={m} value={m}>
                    {TLS_LABEL[m]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {form.tlsMode === "verify" ? (
              <div className="space-y-1.5">
                <div className="flex gap-2">
                  <Input
                    value={form.caCertPath}
                    onChange={(e) => update("caCertPath", e.target.value)}
                    placeholder="CA file (optional if the system trusts it)"
                    className="font-mono text-xs"
                    spellCheck={false}
                    aria-label="CA certificate file"
                  />
                  <Button type="button" variant="outline" onClick={browseCa}>
                    <FolderOpen /> Browse
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">
                  The certificate must match {form.via === "tcp" && form.host ? <span className="font-mono">{form.host}</span> : "the host"}.
                  For RDS, use Amazon's <span className="font-mono">global-bundle.pem</span>.
                </p>
              </div>
            ) : (
              form.via === "tcp" &&
              !isLocalHost(form.host) && (
                <p className="flex items-start gap-1.5 text-xs text-[#fbb315]">
                  <ShieldAlert className="mt-px size-3.5 shrink-0" />
                  The database is on another machine. Without verification, someone on the network between the SSH
                  host and it could intercept the connection.
                </p>
              )
            )}
          </div>

          <p className="text-xs text-muted-foreground">Passwords are stored in the macOS Keychain.</p>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={test} disabled={!!busy}>
              {busy === "test" ? <Loader2 className="animate-spin" /> : <PlugZap />}
              Test connection
            </Button>
            {existing && (
              <Button type="button" variant="ghost" onClick={(e) => save(e, false)} disabled={!!busy}>
                Save
              </Button>
            )}
            <Button type="submit" disabled={!!busy}>
              {busy === "save" && <Loader2 className="animate-spin" />}
              Save &amp; connect
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
