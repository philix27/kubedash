import { useCallback, useEffect, useState } from "react";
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
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import {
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

  return (
    <main className="flex h-screen bg-background text-foreground">
      {/* Saved connections */}
      <aside className="flex w-80 shrink-0 flex-col border-r bg-muted/20">
        <div className="flex items-center justify-between p-4">
          <div>
            <h1 className="text-lg font-semibold tracking-tight">kubedaash</h1>
            <p className="text-xs text-muted-foreground">Saved connections</p>
          </div>
          <Button
            variant="ghost"
            size="icon"
            title="New connection"
            onClick={() => setForm(EMPTY_FORM)}
          >
            <Plus />
          </Button>
        </div>
        <Separator />
        <div className="flex-1 space-y-1 overflow-y-auto p-2">
          {loading ? (
            <div className="flex justify-center p-6 text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
            </div>
          ) : credentials.length === 0 ? (
            <p className="p-4 text-sm text-muted-foreground">
              No saved connections yet. Add one to get started.
            </p>
          ) : (
            credentials.map((c) => (
              <div
                key={c.id}
                className={cn(
                  "group flex items-center gap-3 rounded-lg p-3 transition-colors hover:bg-muted",
                  form.id === c.id && "bg-muted",
                )}
              >
                {connectingId === c.id ? (
                  <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" />
                ) : (
                  <Server className="size-4 shrink-0 text-muted-foreground" />
                )}
                <button
                  type="button"
                  className="min-w-0 flex-1 text-left"
                  onClick={() => connect(c)}
                  disabled={connectingId !== null}
                  title={`Connect to ${c.name}`}
                >
                  <div className="truncate text-sm font-medium">{c.name}</div>
                  <div className="truncate text-xs text-muted-foreground">
                    {c.username}@{c.host}:{c.port}
                  </div>
                </button>
                <div className="flex opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    title="Edit"
                    onClick={() => setForm(toForm(c))}
                  >
                    <Pencil />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    title="Delete"
                    onClick={() => handleDelete(c)}
                  >
                    <Trash2 />
                  </Button>
                </div>
              </div>
            ))
          )}
        </div>
      </aside>

      {/* Connection form */}
      <section className="flex flex-1 flex-col items-center justify-center-safe gap-4 overflow-y-auto p-8">
        {!isTauri() && (
          <p className="w-full max-w-lg rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
            You're viewing this in a browser. Saving credentials and the file
            picker only work in the desktop app — run{" "}
            <code className="font-mono">npm run tauri dev</code>.
          </p>
        )}
        <Card className="w-full max-w-lg">
          <form onSubmit={handleSubmit} className="contents">
            <CardHeader>
              <CardTitle>
                {editing ? `Edit ${editing.name}` : "New SSH connection"}
              </CardTitle>
              <CardDescription>
                SSH credentials used to reach the machine running your
                cluster's API server.
              </CardDescription>
            </CardHeader>

            <CardContent className="space-y-5">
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
            </CardContent>

            <CardFooter className="flex-wrap justify-between gap-2">
              <Badge variant="outline" className="text-muted-foreground">
                Secrets stored in macOS Keychain
              </Badge>
              <div className="flex gap-2">
                {form.id !== undefined && (
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() => setForm(EMPTY_FORM)}
                  >
                    Cancel
                  </Button>
                )}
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
                  Save & connect
                </Button>
              </div>
            </CardFooter>
          </form>
        </Card>
      </section>
    </main>
  );
}
