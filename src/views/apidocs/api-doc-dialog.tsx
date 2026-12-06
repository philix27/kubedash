import { useEffect, useRef, useState } from "react";
import { FileUp, Loader2 } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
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
import { fetchApiSpec, getApiDoc, saveApiDoc, type ApiDoc } from "@/lib/apidocs";
import { errorMessage } from "@/lib/credentials";
import { parseSpec } from "@/lib/openapi";
import { cn } from "@/lib/utils";

type Source = "url" | "paste";

const TEXT_FIELD =
  "w-full resize-y rounded-md border bg-transparent px-3 py-2 font-mono text-xs whitespace-pre outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50";

/**
 * Adds or edits a saved API doc. The document comes from a URL (fetched when
 * saving, and again whenever it is reloaded) or is pasted / loaded from a file.
 */
export function ApiDocDialog({
  open,
  onOpenChange,
  credentialId,
  existing,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  credentialId: number;
  existing: ApiDoc | null;
  onSaved: (saved: ApiDoc) => void;
}) {
  const [name, setName] = useState("");
  const [source, setSource] = useState<Source>("url");
  const [url, setUrl] = useState("");
  const [pasted, setPasted] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  // Start from the saved values each time the dialog opens.
  useEffect(() => {
    if (!open) return;
    setName(existing?.name ?? "");
    setSource(existing && !existing.sourceUrl ? "paste" : "url");
    setUrl(existing?.sourceUrl ?? "");
    setPasted("");
    setError(null);
    setBusy(false);
    // A pasted document is edited in place, so load it.
    if (existing && !existing.sourceUrl) {
      getApiDoc(existing.id)
        .then((doc) => setPasted(doc.spec))
        .catch((err) => setError(errorMessage(err)));
    }
  }, [open, existing]);

  async function loadFile(file: File | undefined) {
    if (!file) return;
    try {
      setPasted(await file.text());
      setError(null);
      if (!name.trim()) setName(file.name.replace(/\.(json|ya?ml)$/i, ""));
    } catch (err) {
      setError(`Could not read ${file.name}: ${String(err)}`);
    }
  }

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const spec = source === "url" ? await fetchApiSpec(url) : pasted;
      // Refuse anything that isn't an API document before storing it.
      const parsed = parseSpec(spec);
      const saved = await saveApiDoc({
        id: existing?.id ?? null,
        credentialId,
        name: name.trim() || parsed.title,
        sourceUrl: source === "url" ? url.trim() : null,
        spec,
      });
      toast.success(`${existing ? "Updated" : "Added"} ${saved.name}`, {
        description: `${parsed.format} · ${parsed.operations.length} operation${parsed.operations.length === 1 ? "" : "s"}`,
      });
      onSaved(saved);
      onOpenChange(false);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const ready = source === "url" ? url.trim() !== "" : pasted.trim() !== "";

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{existing ? "Edit API doc" : "Add API doc"}</DialogTitle>
          <DialogDescription>An OpenAPI 3 or Swagger 2 document, as JSON or YAML.</DialogDescription>
        </DialogHeader>

        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (ready && !busy) save();
          }}
        >
          <div className="space-y-1.5">
            <Label htmlFor="api-doc-name" className="text-xs">
              Name
            </Label>
            <Input
              id="api-doc-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Uses the document's title when left empty"
              autoComplete="off"
              disabled={busy}
            />
          </div>

          <div className="space-y-1.5">
            <Label className="text-xs">Document</Label>
            <div className="inline-flex rounded-md border p-0.5 text-xs" role="radiogroup" aria-label="Document source">
              {(
                [
                  ["url", "From a URL"],
                  ["paste", "Paste or file"],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  aria-checked={source === id}
                  disabled={busy}
                  onClick={() => setSource(id)}
                  className={cn(
                    "rounded px-2.5 py-1 text-muted-foreground hover:text-foreground",
                    source === id && "bg-muted font-medium text-foreground",
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {source === "url" ? (
            <div className="space-y-1.5">
              <Input
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://api.example.com/swagger/v1/swagger.json"
                className="font-mono text-xs"
                spellCheck={false}
                autoComplete="off"
                autoFocus
                disabled={busy}
                aria-label="Document URL"
              />
              <p className="text-xs text-muted-foreground">
                Fetched from this Mac when you save, and again whenever you reload the doc. The URL must be reachable
                from here.
              </p>
            </div>
          ) : (
            <div className="space-y-1.5">
              <div className="flex justify-end">
                <Button type="button" variant="outline" size="xs" onClick={() => fileInput.current?.click()} disabled={busy}>
                  <FileUp /> Load file
                </Button>
                <input
                  ref={fileInput}
                  type="file"
                  accept=".json,.yaml,.yml,application/json,text/yaml"
                  className="hidden"
                  onChange={(e) => {
                    loadFile(e.target.files?.[0]);
                    e.target.value = "";
                  }}
                />
              </div>
              <textarea
                value={pasted}
                onChange={(e) => setPasted(e.target.value)}
                rows={10}
                spellCheck={false}
                autoComplete="off"
                disabled={busy}
                placeholder={'{\n  "openapi": "3.0.0",\n  "info": { "title": "My API", "version": "1.0" },\n  "paths": { … }\n}'}
                aria-label="Document text"
                className={TEXT_FIELD}
              />
            </div>
          )}

          {error && (
            <p className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs break-words">
              {error}
            </p>
          )}
        </form>

        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={save} disabled={busy || !ready}>
            {busy && <Loader2 className="animate-spin" />}
            {existing ? "Save" : "Add"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
