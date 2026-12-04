import { useCallback, useEffect, useState } from "react";

import { useReload } from "@/hooks/use-reload";
import { ask, open } from "@tauri-apps/plugin-dialog";
import { isTauri } from "@tauri-apps/api/core";
import { homeDir, join } from "@tauri-apps/api/path";
import {
  FileKey2,
  FolderOpen,
  KeyRound,
  Loader2,
  Pencil,
  Plus,
  PlugZap,
  Server,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import {
  age,
  type ClusterInfo,
  connectCluster,
  testConnection,
  withHostKeyTrust,
} from "@/lib/cluster";
import {
  type AuthMethod,
  type SshCredential,
  type SshCredentialInput,
  deleteSshCredential,
  errorMessage,
  listSshCredentials,
  saveSshCredential,
  touchSshCredential,
} from "@/lib/credentials";

interface FormState {
  id?: number;
  name: string;
  host: string;
  port: string;
  username: string;
  authMethod: AuthMethod;
  password: string;
  keyPath: string;
  passphrase: string;
}

const EMPTY_FORM: FormState = {
  name: "",
  host: "",
  port: "22",
  username: "",
  authMethod: "key",
  password: "",
  keyPath: "",
  passphrase: "",
};

function toForm(c: SshCredential): FormState {
  return {
    id: c.id,
    name: c.name,
    host: c.host,
    port: String(c.port),
    username: c.username,
    authMethod: c.authMethod,
    password: "",
    keyPath: c.keyPath ?? "",
    passphrase: "",
  };
}

interface LoginPageProps {
  onConnect: (credential: SshCredential, cluster: ClusterInfo) => void;
}

export function LoginPage({ onConnect }: LoginPageProps) {
  const [credentials, setCredentials] = useState<SshCredential[]>([]);
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  /** Credential currently being connected to (SSH + API server). */
  const [connectingId, setConnectingId] = useState<number | null>(null);

  const editing = credentials.find((c) => c.id === form.id);

  const refresh = useCallback(async () => {
    try {
      setCredentials(await listSshCredentials());
    } catch (err) {
      toast.error("Could not load saved connections", {
        description: errorMessage(err),
      });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);
  useReload(refresh);

  const update = <K extends keyof FormState>(key: K, value: FormState[K]) =>
    setForm((f) => ({ ...f, [key]: value }));

  async function browseKeyFile() {
    if (!isTauri()) {
      toast.error("File picker needs the desktop app", {
        description: "Run `npm run tauri dev` instead of opening the page in a browser.",
      });
      return;
    }
    let defaultPath: string | undefined;
    try {
      defaultPath = await join(await homeDir(), ".ssh");
    } catch {
      // fall back to the OS default location
    }
    try {
      const selected = await open({
        title: "Select private key",
        multiple: false,
        directory: false,
        defaultPath,
        filters: [{ name: "Private key", extensions: ["pem", "key"] }],
      });
      if (typeof selected === "string") update("keyPath", selected);
    } catch (err) {
      toast.error("Could not open file picker", {
        description: errorMessage(err),
      });
    }
  }

  async function connect(credential: SshCredential) {
    if (connectingId !== null) return;
    setConnectingId(credential.id);
    try {
      const cluster = await withHostKeyTrust((trust) => connectCluster(credential.id, trust));
      if (!cluster) return; // host key not trusted
      onConnect(await touchSshCredential(credential.id), cluster);
    } catch (err) {
      toast.error(`Could not connect to ${credential.name}`, {
        description: errorMessage(err),
      });
    } finally {
      setConnectingId(null);
    }
  }

  /** Builds the save/test payload from the form, or null if the port is invalid. */
  function formInput(): SshCredentialInput | null {
    const port = Number(form.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      toast.error("Port must be a number between 1 and 65535");
      return null;
    }
    return {
      id: form.id,
      name: form.name,
      host: form.host,
      port,
      username: form.username,
      authMethod: form.authMethod,
      password: form.authMethod === "password" ? form.password : undefined,
      keyPath: form.authMethod === "key" ? form.keyPath : undefined,
      passphrase: form.authMethod === "key" ? form.passphrase : undefined,
    };
  }

  async function handleTest() {
    const input = formInput();
    if (!input) return;
    setTesting(true);
    try {
      const result = await withHostKeyTrust((trust) => testConnection(input, trust));
      if (!result) return;
      if (result.version) {
        toast.success("Connection successful", {
          description: `SSH login worked and the API server answered (Kubernetes ${result.version}${
            result.context ? `, context ${result.context}` : ""
          }).`,
        });
      } else {
        toast.warning("SSH works, but Kubernetes is not reachable", {
          description: result.kubeError ?? undefined,
        });
      }
    } catch (err) {
      toast.error("Connection failed", { description: errorMessage(err) });
    } finally {
      setTesting(false);
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const input = formInput();
    if (!input) return;

    setSaving(true);
    try {
      const saved = await saveSshCredential(input);
      toast.success(form.id ? "Connection updated" : "Connection saved");
      setSheetOpen(false);
      setForm(EMPTY_FORM);
      await refresh();
      await connect(saved);
    } catch (err) {
      toast.error("Could not save connection", {
        description: errorMessage(err),
      });
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(credential: SshCredential) {
    const confirmed = await ask(
      `Delete "${credential.name}"? Its password or passphrase will also be removed from the Keychain.`,
      { title: "Delete connection", kind: "warning" },
    );
    if (!confirmed) return;
    try {
      await deleteSshCredential(credential.id);
      if (form.id === credential.id) setForm(EMPTY_FORM);
      toast.success("Connection deleted");
      await refresh();
    } catch (err) {
      toast.error("Could not delete connection", {
        description: errorMessage(err),
      });
    }
  }

  function openNew() {
    setForm(EMPTY_FORM);
    setSheetOpen(true);
  }

  function openEdit(c: SshCredential) {
    setForm(toForm(c));
    setSheetOpen(true);
  }

  return (
    <main className="h-screen overflow-y-auto bg-background text-foreground">
      <div className="mx-auto w-full max-w-5xl px-8 py-10">
        <header className="mb-8 flex items-end justify-between gap-4">
          <div className="flex items-center gap-3">
            <img src="/logo.svg" alt="" className="size-11 shrink-0 drop-shadow" draggable={false} />
            <div>
              <h1 className="text-2xl font-semibold tracking-tight">kubedash</h1>
              <p className="text-sm text-muted-foreground">Choose a connection to open its cluster.</p>
            </div>
          </div>
          <Badge variant="outline" className="text-muted-foreground">
            Secrets stored in macOS Keychain
          </Badge>
        </header>

        {!isTauri() && (
          <p className="mb-6 rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
            You're viewing this in a browser. Saving credentials and the file picker only work in the desktop app — run{" "}
            <code className="font-mono">npm run tauri dev</code>.
          </p>
        )}

        <div className="grid grid-cols-[repeat(auto-fill,minmax(15rem,1fr))] gap-4">
          {loading
            ? Array.from({ length: 3 }, (_, i) => <Skeleton key={i} className="h-36 rounded-xl" />)
            : credentials.map((c) => (
                <ConnectionCard
                  key={c.id}
                  credential={c}
                  connecting={connectingId === c.id}
                  disabled={connectingId !== null}
                  onConnect={() => connect(c)}
                  onEdit={() => openEdit(c)}
                  onDelete={() => handleDelete(c)}
                />
              ))}

          {!loading && (
            <button
              type="button"
              onClick={openNew}
              className="flex h-36 flex-col items-center justify-center gap-2 rounded-xl border border-dashed text-sm text-muted-foreground transition-colors hover:border-foreground/30 hover:bg-muted/40 hover:text-foreground"
            >
              <span className="flex size-9 items-center justify-center rounded-full border bg-background">
                <Plus className="size-4" />
              </span>
              New connection
            </button>
          )}
        </div>
      </div>

      <Sheet open={sheetOpen} onOpenChange={(o) => !saving && setSheetOpen(o)}>
        <SheetContent side="right" className="w-full gap-0 sm:max-w-md">
          <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
            <SheetHeader className="border-b p-5">
              <SheetTitle>{editing ? `Edit ${editing.name}` : "New SSH connection"}</SheetTitle>
              <SheetDescription>
                SSH credentials used to reach the machine running your cluster's API server.
              </SheetDescription>
            </SheetHeader>

            <div className="flex-1 space-y-5 overflow-y-auto p-5">
              <div className="space-y-2">
                <Label htmlFor="name">Connection name</Label>
                <Input
                  id="name"
                  value={form.name}
                  onChange={(e) => update("name", e.target.value)}
                  placeholder={
                    form.username && form.host
                      ? `${form.username}@${form.host}`
                      : "e.g. production-cluster"
                  }
                />
              </div>

              <div className="grid grid-cols-[1fr_6rem] gap-3">
                <div className="space-y-2">
                  <Label htmlFor="host">Host</Label>
                  <Input
                    id="host"
                    required
                    value={form.host}
                    onChange={(e) => update("host", e.target.value)}
                    placeholder="10.0.0.12 or bastion.example.com"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="port">Port</Label>
                  <Input
                    id="port"
                    required
                    inputMode="numeric"
                    value={form.port}
                    onChange={(e) =>
                      update("port", e.target.value.replace(/\D/g, ""))
                    }
                  />
                </div>
              </div>

              <div className="space-y-2">
                <Label htmlFor="username">Username</Label>
                <Input
                  id="username"
                  required
                  value={form.username}
                  onChange={(e) => update("username", e.target.value)}
                  placeholder="ubuntu"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                />
              </div>

              <div className="space-y-2">
                <Label>Authentication</Label>
                <Tabs
                  value={form.authMethod}
                  onValueChange={(v) => update("authMethod", v as AuthMethod)}
                >
                  <TabsList className="w-full">
                    <TabsTrigger value="key">
                      <FileKey2 /> Private key
                    </TabsTrigger>
                    <TabsTrigger value="password">
                      <KeyRound /> Password
                    </TabsTrigger>
                  </TabsList>

                  <TabsContent value="key" className="space-y-4 pt-2">
                    <div className="space-y-2">
                      <Label htmlFor="keyPath">Private key file (.pem)</Label>
                      <div className="flex gap-2">
                        <Input
                          id="keyPath"
                          value={form.keyPath}
                          onChange={(e) => update("keyPath", e.target.value)}
                          placeholder="~/.ssh/cluster.pem"
                          className="font-mono text-xs"
                          spellCheck={false}
                        />
                        <Button
                          type="button"
                          variant="outline"
                          onClick={browseKeyFile}
                        >
                          <FolderOpen /> Browse
                        </Button>
                      </div>
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="passphrase">
                        Key passphrase{" "}
                        <span className="font-normal text-muted-foreground">
                          (optional)
                        </span>
                      </Label>
                      <Input
                        id="passphrase"
                        type="password"
                        value={form.passphrase}
                        onChange={(e) => update("passphrase", e.target.value)}
                        placeholder={
                          editing?.hasPassphrase &&
                          editing.keyPath === form.keyPath
                            ? "•••••••• (saved, leave blank to keep)"
                            : ""
                        }
                        autoComplete="off"
                      />
                    </div>
                  </TabsContent>

                  <TabsContent value="password" className="space-y-2 pt-2">
                    <Label htmlFor="password">Password</Label>
                    <Input
                      id="password"
                      type="password"
                      value={form.password}
                      onChange={(e) => update("password", e.target.value)}
                      placeholder={
                        editing?.hasPassword
                          ? "•••••••• (saved, leave blank to keep)"
                          : ""
                      }
                      autoComplete="off"
                    />
                  </TabsContent>
                </Tabs>
              </div>
            </div>

            <SheetFooter className="flex-row justify-end gap-2 border-t p-4">
              <Button
                type="button"
                variant="outline"
                onClick={handleTest}
                disabled={testing || saving || connectingId !== null}
              >
                {testing ? <Loader2 className="animate-spin" /> : <PlugZap />}
                Test connection
              </Button>
              <Button type="submit" disabled={saving || testing || connectingId !== null}>
                {(saving || connectingId !== null) && <Loader2 className="animate-spin" />}
                Save &amp; connect
              </Button>
            </SheetFooter>
          </form>
        </SheetContent>
      </Sheet>
    </main>
  );
}

function lastUsed(at: string | null): string {
  if (!at) return "Never used";
  // SQLite CURRENT_TIMESTAMP is UTC without a zone: "YYYY-MM-DD HH:MM:SS".
  return `Used ${age(at.replace(" ", "T") + "Z")} ago`;
}

function ConnectionCard({
  credential: c,
  connecting,
  disabled,
  onConnect,
  onEdit,
  onDelete,
}: {
  credential: SshCredential;
  connecting: boolean;
  disabled: boolean;
  onConnect: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  return (
    <div className="group relative">
      <button
        type="button"
        onClick={onConnect}
        disabled={disabled}
        title={`Connect to ${c.name}`}
        className={cn(
          "flex h-36 w-full flex-col rounded-xl border bg-card p-4 text-left shadow-xs transition-colors hover:border-foreground/30 hover:bg-muted/40 disabled:cursor-default",
          connecting && "border-[#338ced]/60",
          disabled && !connecting && "opacity-60",
        )}
      >
        <span className="flex size-9 items-center justify-center rounded-lg border bg-muted/40">
          {connecting ? (
            <Loader2 className="size-4 animate-spin text-[#338ced]" />
          ) : (
            <Server className="size-4 text-muted-foreground" />
          )}
        </span>
        <span className="mt-3 w-full truncate pr-14 font-medium">{c.name}</span>
        <span className="w-full truncate font-mono text-xs text-muted-foreground">
          {c.username}@{c.host}:{c.port}
        </span>
        <span className="mt-auto flex w-full items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="flex items-center gap-1">
            {c.authMethod === "key" ? <FileKey2 className="size-3" /> : <KeyRound className="size-3" />}
            {c.authMethod === "key" ? "Private key" : "Password"}
          </span>
          <span>{connecting ? "Connecting…" : lastUsed(c.lastUsedAt)}</span>
        </span>
      </button>
      <div className="absolute top-3 right-3 flex opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
        <Button variant="ghost" size="icon-sm" title="Edit" aria-label={`Edit ${c.name}`} onClick={onEdit}>
          <Pencil />
        </Button>
        <Button variant="ghost" size="icon-sm" title="Delete" aria-label={`Delete ${c.name}`} onClick={onDelete}>
          <Trash2 />
        </Button>
      </div>
    </div>
  );
}
