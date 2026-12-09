import { useEffect, useMemo, useState } from "react";
import { Check, Copy, Eye, EyeOff, KeyRound, Loader2, Pencil, Search, TriangleAlert, X } from "lucide-react";
import { toast } from "sonner";

import { STATUS_COLORS } from "@/components/status";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatBytes } from "@/lib/cluster";
import { errorMessage } from "@/lib/credentials";
import { revealSecretKey, secretDetail, updateSecretKey, type SecretDetail, type SecretValue } from "@/lib/pods";
import { cn } from "@/lib/utils";
import { ResourceView, type Find } from "@/views/ResourceView";

const mono = "font-mono text-xs";

interface SecretRef {
  namespace: string;
  name: string;
}

/** The Secrets list; clicking a row opens that Secret's keys in a sheet. */
export function SecretsView({ namespace, find }: { namespace?: string; find?: Find }) {
  const [open, setOpen] = useState<SecretRef | null>(null);
  return (
    <>
      <ResourceView
        kind="secrets"
        namespace={namespace}
        find={find}
        onSelect={(s) =>
          s.metadata?.name && setOpen({ namespace: s.metadata.namespace ?? "default", name: s.metadata.name })
        }
      />
      {open && <SecretSheet secret={open} onClose={() => setOpen(null)} />}
    </>
  );
}

/**
 * The keys of one Secret. Values stay hidden until shown one row at a time,
 * and are forgotten when the sheet closes. It closes only with its × button:
 * not by clicking outside or pressing Esc, so an edit in progress isn't lost
 * to a stray click.
 */
function SecretSheet({ secret, onClose }: { secret: SecretRef; onClose: () => void }) {
  const { namespace, name } = secret;
  const [detail, setDetail] = useState<SecretDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  /** Values currently shown, by key. */
  const [shown, setShown] = useState<Record<string, SecretValue>>({});
  /** Key whose value is being fetched. */
  const [revealing, setRevealing] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ key: string; value: string } | null>(null);
  const [saving, setSaving] = useState(false);

  async function load() {
    try {
      setDetail(await secretDetail(namespace, name));
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  }
  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [namespace, name]);

  const q = query.trim().toLowerCase();
  const rows = useMemo(
    () =>
      (detail?.keys ?? []).filter(
        (k) => !q || k.name.toLowerCase().includes(q) || (shown[k.name]?.value.toLowerCase().includes(q) ?? false),
      ),
    [detail, q, shown],
  );

  async function fetchValue(key: string): Promise<SecretValue | null> {
    setRevealing(key);
    try {
      return await revealSecretKey(namespace, name, key);
    } catch (err) {
      toast.error(`Could not read ${key}`, { description: errorMessage(err) });
      return null;
    } finally {
      setRevealing(null);
    }
  }

  async function toggle(key: string) {
    if (shown[key]) {
      setShown(({ [key]: _, ...rest }) => rest);
      return;
    }
    const value = await fetchValue(key);
    if (value) setShown((s) => ({ ...s, [key]: value }));
  }

  /** Editing starts from the current value. */
  async function startEdit(key: string) {
    const value = shown[key] ?? (await fetchValue(key));
    if (!value) return;
    if (value.binary) {
      toast.error(`${key} holds binary data and can't be edited as text`);
      return;
    }
    setEditing({ key, value: value.value });
  }

  async function save() {
    if (!editing) return;
    setSaving(true);
    try {
      // The backend asks for Touch ID or the Mac password before writing.
      const changed = await updateSecretKey(namespace, name, editing.key, editing.value);
      if (!changed) return; // prompt cancelled: keep editing
      toast.success(`Updated ${editing.key}`, {
        description: `Secret ${name}. Pods read the new value the next time they start.`,
      });
      // Keep the row's visibility as it was, with the new value if shown.
      if (shown[editing.key]) setShown((s) => ({ ...s, [editing.key]: { value: editing.value, binary: false } }));
      setEditing(null);
      load();
    } catch (err) {
      toast.error(`Could not update ${editing.key}`, { description: errorMessage(err) });
    } finally {
      setSaving(false);
    }
  }

  async function copy(key: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      toast.success(`Copied ${key}`);
    } catch (err) {
      toast.error("Could not copy", { description: String(err) });
    }
  }

  const canEdit = !!detail?.valuesAllowed && !detail.immutable;

  return (
    <Sheet
      open
      disablePointerDismissal
      onOpenChange={(next, details) => {
        // Only the × button closes it.
        if (!next && details.reason === "close-press") onClose();
      }}
    >
      <SheetContent side="right" className="gap-0 data-[side=right]:w-[min(56rem,92vw)] data-[side=right]:sm:max-w-none">
        <SheetHeader className="pr-12">
          <SheetTitle className="flex items-center gap-2">
            <KeyRound className="size-4 shrink-0 text-muted-foreground" />
            <span className="truncate font-mono text-sm">{name}</span>
          </SheetTitle>
          <SheetDescription className="flex flex-wrap items-center gap-2">
            <span>
              namespace <span className="font-mono">{namespace}</span>
            </span>
            {detail && (
              <>
                <Badge variant="outline" className="font-mono text-[10px]">
                  {detail.type ?? "Opaque"}
                </Badge>
                <span>
                  {detail.keys.length} {detail.keys.length === 1 ? "key" : "keys"}
                </span>
                {detail.immutable && <Badge variant="outline">immutable</Badge>}
              </>
            )}
          </SheetDescription>
        </SheetHeader>

        <div className="space-y-2 px-4 pb-3">
          {detail && !detail.valuesAllowed && (
            <p className="flex items-start gap-2 rounded-md border px-3 py-2 text-xs text-muted-foreground">
              <EyeOff className="mt-0.5 size-3.5 shrink-0" />
              Values can only be shown and changed in dev and staging namespaces (a name part that is “dev” or “staging”,
              e.g. payments-dev).
              This one lists the keys only.
            </p>
          )}
          {detail?.valuesAllowed && detail.managedBy && (
            <p className="flex items-start gap-2 rounded-md border border-[#fbb315]/40 bg-[#fbb315]/10 px-3 py-2 text-xs">
              <TriangleAlert className="mt-0.5 size-3.5 shrink-0" style={{ color: STATUS_COLORS.warning }} />
              This Secret looks managed by {detail.managedBy}. Values changed here will be overwritten on its next sync
              or deploy.
            </p>
          )}
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search keys and shown values…"
              className="h-8 pl-8 text-xs"
              spellCheck={false}
              autoComplete="off"
            />
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-4">
          {error ? (
            <p className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs break-words">
              {error}
            </p>
          ) : !detail ? (
            <div className="space-y-2">
              {Array.from({ length: 6 }, (_, i) => (
                <Skeleton key={i} className="h-8" />
              ))}
            </div>
          ) : rows.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">
              {detail.keys.length === 0 ? "This Secret has no keys." : "No key matches."}
            </p>
          ) : (
            <Table className="table-fixed">
              <TableHeader>
                <TableRow>
                  <TableHead className="w-[32%]">Key</TableHead>
                  <TableHead>Value</TableHead>
                  <TableHead className="w-20">Size</TableHead>
                  <TableHead className="w-24" aria-label="Actions" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((k) => {
                  const value = shown[k.name];
                  const isEditing = editing?.key === k.name;
                  const busy = revealing === k.name;
                  return (
                    <TableRow key={k.name}>
                      <TableCell className={cn(mono, "align-top break-all whitespace-normal")}>{k.name}</TableCell>
                      <TableCell className="align-top whitespace-normal">
                        {isEditing ? (
                          <div className="space-y-1.5">
                            <textarea
                              value={editing.value}
                              onChange={(e) => setEditing({ key: k.name, value: e.target.value })}
                              onKeyDown={(e) => {
                                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") save();
                              }}
                              rows={Math.min(8, Math.max(2, editing.value.split("\n").length))}
                              spellCheck={false}
                              autoComplete="off"
                              autoFocus
                              disabled={saving}
                              aria-label={`New value for ${k.name}`}
                              className="w-full resize-y rounded-md border bg-transparent px-2 py-1.5 font-mono text-xs break-all outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50"
                            />
                            <div className="flex items-center gap-1.5">
                              <Button size="xs" onClick={save} disabled={saving}>
                                {saving ? <Loader2 className="animate-spin" /> : <Check />} Save
                              </Button>
                              <Button variant="ghost" size="xs" onClick={() => setEditing(null)} disabled={saving}>
                                <X /> Cancel
                              </Button>
                              <span className="text-[11px] text-muted-foreground">
                                Asks for Touch ID or your Mac password.
                              </span>
                            </div>
                          </div>
                        ) : value ? (
                          <div className="flex items-start gap-1.5">
                            <span className={cn(mono, "max-h-32 min-w-0 flex-1 overflow-auto break-all whitespace-pre-wrap")}>
                              {value.value === "" ? <span className="text-muted-foreground italic">empty</span> : value.value}
                            </span>
                            {value.binary && (
                              <Badge variant="outline" className="shrink-0 text-[10px]">
                                base64
                              </Badge>
                            )}
                          </div>
                        ) : (
                          <span className="tracking-widest text-muted-foreground select-none">••••••••</span>
                        )}
                      </TableCell>
                      <TableCell className="align-top text-xs text-muted-foreground tabular-nums">
                        {formatBytes(k.bytes)}
                      </TableCell>
                      <TableCell className="py-1 align-top">
                        <div className="flex justify-end gap-0.5">
                          {value && !isEditing && value.value !== "" && (
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              title={`Copy ${k.name}`}
                              aria-label={`Copy ${k.name}`}
                              onClick={() => copy(k.name, value.value)}
                            >
                              <Copy />
                            </Button>
                          )}
                          {detail.valuesAllowed && (
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              title={value ? `Hide ${k.name}` : `Show ${k.name}`}
                              aria-label={value ? `Hide ${k.name}` : `Show ${k.name}`}
                              aria-pressed={!!value}
                              disabled={busy || isEditing}
                              onClick={() => toggle(k.name)}
                            >
                              {busy ? <Loader2 className="animate-spin" /> : value ? <EyeOff /> : <Eye />}
                            </Button>
                          )}
                          {canEdit && (
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              title={`Edit ${k.name}`}
                              aria-label={`Edit ${k.name}`}
                              disabled={busy || saving || (editing !== null && !isEditing)}
                              onClick={() => (isEditing ? setEditing(null) : startEdit(k.name))}
                            >
                              <Pencil />
                            </Button>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
