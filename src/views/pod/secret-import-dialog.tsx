import { useMemo, useRef, useState } from "react";
import type { Container } from "kubernetes-types/core/v1";
import { FileUp, Loader2, TriangleAlert } from "lucide-react";
import { toast } from "sonner";

import { STATUS_COLORS } from "@/components/status";
import { Badge } from "@/components/ui/badge";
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
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { errorMessage } from "@/lib/credentials";
import {
  secretImportApply,
  secretImportPreview,
  type ImportKeyStatus,
  type PodRef,
  type SecretImportPreview,
} from "@/lib/pods";
import { cn } from "@/lib/utils";

const TEXT_FIELD =
  "w-full resize-y rounded-md border bg-transparent px-3 py-2 font-mono text-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50";

const STATUS_TEXT: Record<ImportKeyStatus, string> = {
  new: "new",
  changed: "changed",
  unchanged: "unchanged",
};

/** Secrets the container reads, those loaded whole (`envFrom`) first. */
export function containerSecrets(c: Container): string[] {
  const whole = (c.envFrom ?? []).flatMap((f) => (f.secretRef?.name ? [f.secretRef.name] : []));
  const byKey = (c.env ?? []).flatMap((e) => (e.valueFrom?.secretKeyRef?.name ? [e.valueFrom.secretKeyRef.name] : []));
  return [...new Set([...whole, ...byKey])];
}

function Warning({ children }: { children: React.ReactNode }) {
  return (
    <p className="flex items-start gap-2 rounded-md border border-[#fbb315]/40 bg-[#fbb315]/10 px-3 py-2 text-xs">
      <TriangleAlert className="mt-0.5 size-3.5 shrink-0" style={{ color: STATUS_COLORS.warning }} />
      <span>{children}</span>
    </p>
  );
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * Adds or updates keys of a Secret from pasted JSON / `.env` text: paste,
 * compare with the live Secret, tick what to write, apply as one merge patch.
 */
export function SecretImportDialog({
  container,
  podRef,
  onClose,
}: {
  container: Container;
  podRef: PodRef;
  /** `applied` is true when the Secret was changed. */
  onClose: (applied: boolean) => void;
}) {
  const secrets = useMemo(() => containerSecrets(container), [container]);
  const [secret, setSecret] = useState(secrets[0] ?? "");
  const [text, setText] = useState("");
  const [preview, setPreview] = useState<SecretImportPreview | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [restart, setRestart] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  async function loadFile(file: File | undefined) {
    if (!file) return;
    try {
      setText(await file.text());
      setError(null);
    } catch (err) {
      setError(`Could not read ${file.name}: ${String(err)}`);
    }
  }

  async function compare() {
    setBusy(true);
    setError(null);
    try {
      const p = await secretImportPreview(podRef, container.name, secret, text);
      setPreview(p);
      // New keys are ticked; overwriting a value that is in use is opt-in.
      setChosen(new Set(p.keys.filter((k) => k.status === "new").map((k) => k.key)));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function apply() {
    if (!preview) return;
    setBusy(true);
    setError(null);
    try {
      const result = await secretImportApply(podRef, container.name, {
        secret,
        text,
        keys: [...chosen],
        resourceVersion: preview.resourceVersion,
        restart,
      });
      const what = [
        result.added ? `${plural(result.added, "key")} added` : "",
        result.updated ? `${plural(result.updated, "key")} updated` : "",
      ]
        .filter(Boolean)
        .join(", ");
      const workload = `${result.workloadKind} ${result.workloadName}`;
      if (result.restartError) {
        toast.warning(`Secret ${result.secret}: ${what}, but the restart failed`, {
          description: `${result.restartError} Restart ${workload} yourself for pods to read the new values.`,
        });
      } else {
        toast.success(`Secret ${result.secret}: ${what}`, {
          description: result.restarted
            ? `${workload} is restarting; this pod will go away once its replacement is ready.`
            : `Not restarted. Pods read the new values the next time ${workload} restarts.`,
        });
      }
      onClose(true);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const count = (s: ImportKeyStatus) => preview?.keys.filter((k) => k.status === s).length ?? 0;
  const selectable = preview?.keys.filter((k) => k.status !== "unchanged") ?? [];
  const chosenChanged = preview?.keys.filter((k) => k.status === "changed" && chosen.has(k.key)).length ?? 0;
  const chosenEmpty = preview?.keys.filter((k) => k.empty && chosen.has(k.key)).length ?? 0;

  const toggle = (key: string, on: boolean) =>
    setChosen((prev) => {
      const next = new Set(prev);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose(false)}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Import keys into Secret</DialogTitle>
          <DialogDescription>
            Container <span className="font-mono">{container.name}</span> in{" "}
            <span className="font-mono">{podRef.namespace}</span>. Only the keys you tick are written; every other key
            of the Secret stays as it is.
          </DialogDescription>
        </DialogHeader>

        {!preview ? (
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label className="text-xs">Secret</Label>
              <Select value={secret} onValueChange={(v) => v && setSecret(v as string)} disabled={busy}>
                <SelectTrigger className="w-full" aria-label="Secret">
                  <SelectValue>{(v: string) => <span className="truncate font-mono text-xs">{v}</span>}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {secrets.map((s) => (
                    <SelectItem key={s} value={s}>
                      <span className="font-mono text-xs">{s}</span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <Label htmlFor="secret-import-text" className="text-xs">
                  Keys and values
                </Label>
                <Button variant="outline" size="xs" onClick={() => fileInput.current?.click()} disabled={busy}>
                  <FileUp /> Load file
                </Button>
                <input
                  ref={fileInput}
                  type="file"
                  accept=".json,.env,.txt,text/plain,application/json"
                  className="hidden"
                  onChange={(e) => {
                    loadFile(e.target.files?.[0]);
                    e.target.value = "";
                  }}
                />
              </div>
              <textarea
                id="secret-import-text"
                value={text}
                onChange={(e) => setText(e.target.value)}
                rows={10}
                spellCheck={false}
                autoComplete="off"
                autoFocus
                disabled={busy}
                placeholder={'{ "API_KEY": "…", "DB_URL": "…" }\n\nor\n\nAPI_KEY=…\nDB_URL=…'}
                className={cn(TEXT_FIELD, "whitespace-pre")}
              />
              <p className="text-xs text-muted-foreground">
                A JSON object or <span className="font-mono">KEY=value</span> lines. Paste the raw values, not base64;
                they are encoded once when written. In <span className="font-mono">.env</span> text, quote values that
                contain <span className="font-mono"> #</span>.
              </p>
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-mono">{preview.secret}</span>
              <Badge variant="secondary">{count("new")} new</Badge>
              <Badge variant="secondary">{count("changed")} changed</Badge>
              <Badge variant="outline">{count("unchanged")} unchanged</Badge>
              <Badge variant="outline">{preview.clusterOnly.length} only in cluster</Badge>
            </div>

            {preview.immutable && <Warning>This Secret is immutable and can't be changed.</Warning>}
            {preview.managedBy && (
              <Warning>
                This Secret looks managed by {preview.managedBy}. Imported values will be overwritten on its next sync
                or deploy; change them in its source to make them permanent.
              </Warning>
            )}
            {!preview.allKeysExposed && count("new") > 0 && (
              <Warning>
                The container reads this Secret key by key, not as a whole. New keys are stored in the Secret but the
                container won't see them until the workload references them.
              </Warning>
            )}

            <div className="max-h-64 overflow-auto rounded-md border">
              <div className="sticky top-0 flex items-center justify-between border-b bg-background px-3 py-1.5 text-xs text-muted-foreground">
                <span>
                  {chosen.size} of {selectable.length} selected
                </span>
                <span className="flex gap-1">
                  <Button variant="ghost" size="xs" onClick={() => setChosen(new Set(selectable.map((k) => k.key)))}>
                    All
                  </Button>
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => setChosen(new Set(selectable.filter((k) => k.status === "new").map((k) => k.key)))}
                  >
                    New only
                  </Button>
                  <Button variant="ghost" size="xs" onClick={() => setChosen(new Set())}>
                    None
                  </Button>
                </span>
              </div>
              <ul>
                {preview.keys.map((k) => {
                  const fixed = k.status === "unchanged";
                  return (
                    <li key={k.key}>
                      <label
                        className={cn(
                          "flex items-center gap-2.5 px-3 py-1.5 text-xs",
                          fixed ? "text-muted-foreground" : "cursor-pointer hover:bg-muted/40",
                        )}
                      >
                        <Checkbox
                          checked={chosen.has(k.key)}
                          disabled={fixed || busy}
                          onCheckedChange={(on) => toggle(k.key, on === true)}
                        />
                        <span className="min-w-0 flex-1 font-mono break-all">{k.key}</span>
                        {k.empty && (
                          <Badge variant="outline" className="text-[10px]">
                            empty value
                          </Badge>
                        )}
                        <Badge
                          variant={fixed ? "outline" : "secondary"}
                          className="w-20 shrink-0 justify-center text-[10px]"
                          style={k.status === "changed" ? { color: STATUS_COLORS.warning } : undefined}
                        >
                          {STATUS_TEXT[k.status]}
                        </Badge>
                      </label>
                    </li>
                  );
                })}
              </ul>
            </div>

            {preview.clusterOnly.length > 0 && (
              <details className="rounded-md border px-3 py-2 text-xs">
                <summary className="cursor-pointer text-muted-foreground">
                  {plural(preview.clusterOnly.length, "key")} in the Secret but not in your text. They are kept as
                  they are.
                </summary>
                <p className="mt-2 font-mono break-all">{preview.clusterOnly.join(", ")}</p>
              </details>
            )}

            <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
              {chosenChanged > 0 && (
                <li style={{ color: STATUS_COLORS.warning }}>
                  {plural(chosenChanged, "value")} currently in use will be overwritten. Export the environment first if
                  you want a copy of the old values.
                </li>
              )}
              {chosenEmpty > 0 && <li>{plural(chosenEmpty, "selected key")} will be written with an empty value.</li>}
              <li>The change also affects any other workload that uses this Secret (after it restarts).</li>
            </ul>

            <label className="flex items-center gap-2.5 text-xs">
              <Checkbox checked={restart} disabled={busy} onCheckedChange={(on) => setRestart(on === true)} />
              Restart {preview.workloadKind} <span className="font-mono">{preview.workloadName}</span> so its pods read
              the new values
            </label>
          </div>
        )}

        {error && (
          <p className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs break-words">
            {error}
          </p>
        )}

        <DialogFooter>
          {preview ? (
            <>
              <Button
                variant="ghost"
                onClick={() => {
                  setPreview(null);
                  setError(null);
                }}
                disabled={busy}
              >
                Back
              </Button>
              <Button onClick={apply} disabled={busy || chosen.size === 0 || preview.immutable}>
                {busy && <Loader2 className="animate-spin" />}
                Import {plural(chosen.size, "key")}
                {restart ? " and restart" : ""}
              </Button>
            </>
          ) : (
            <>
              <Button variant="ghost" onClick={() => onClose(false)} disabled={busy}>
                Cancel
              </Button>
              <Button onClick={compare} disabled={busy || !secret || !text.trim()}>
                {busy && <Loader2 className="animate-spin" />}
                Compare with Secret
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
