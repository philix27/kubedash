import { useMemo, useState } from "react";
import { Check, ChevronDown, Layers, Search } from "lucide-react";

import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";

/**
 * Shows the current namespace; clicking it opens a sheet on the right listing
 * every namespace to switch to. `value` is null for "all namespaces".
 */
export function NamespaceSwitcher({
  value,
  namespaces,
  loading,
  onSelect,
}: {
  value: string | null;
  /** Undefined until the first load finishes. */
  namespaces: string[] | undefined;
  loading: boolean;
  onSelect: (namespace: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  const q = query.trim().toLowerCase();
  const matches = useMemo(
    () => (namespaces ?? []).filter((n) => n.toLowerCase().includes(q)),
    [namespaces, q],
  );

  function pick(namespace: string | null) {
    onSelect(namespace);
    setOpen(false);
  }

  const option = (namespace: string | null, label: string) => {
    const selected = namespace === value;
    return (
      <li key={namespace ?? "__all__"}>
        <button
          type="button"
          onClick={() => pick(namespace)}
          aria-current={selected}
          className={cn(
            "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted",
            selected && "bg-muted font-medium",
          )}
        >
          <Check className={cn("size-3.5 shrink-0", !selected && "invisible")} />
          <span className={cn("min-w-0 flex-1 truncate", namespace !== null && "font-mono text-xs")}>{label}</span>
        </button>
      </li>
    );
  };

  return (
    <>
      <button
        type="button"
        onClick={() => {
          setQuery("");
          setOpen(true);
        }}
        title="Switch namespace"
        aria-label={`Namespace: ${value ?? "all namespaces"}. Switch namespace`}
        className="mb-1 flex h-7 max-w-56 shrink-0 items-center gap-1.5 rounded-md border bg-background px-2 text-xs hover:bg-muted"
      >
        <Layers className="size-3.5 shrink-0 text-muted-foreground" />
        <span className={cn("truncate", value !== null && "font-mono")}>{value ?? "All namespaces"}</span>
        <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
      </button>

      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent side="right" className="gap-0">
          <SheetHeader>
            <SheetTitle>Namespace</SheetTitle>
            <SheetDescription>Resource lists show the namespace you pick here.</SheetDescription>
          </SheetHeader>
          <div className="relative px-4 pb-3">
            <Search className="pointer-events-none absolute top-2.5 left-6.5 size-3.5 text-muted-foreground" />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                // Enter picks the only match.
                if (e.key === "Enter" && q && matches.length === 1) pick(matches[0]);
              }}
              placeholder="Filter namespaces…"
              className="h-8 pl-8 text-xs"
              spellCheck={false}
              autoComplete="off"
              autoFocus
            />
          </div>
          <ul className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2 pb-4">
            {!q && option(null, "All namespaces")}
            {matches.map((n) => option(n, n))}
            {namespaces === undefined ? (
              <li className="px-2 py-1.5 text-xs text-muted-foreground">
                {loading ? "Loading namespaces…" : "Could not load the namespaces."}
              </li>
            ) : (
              matches.length === 0 && <li className="px-2 py-1.5 text-xs text-muted-foreground">No namespace matches.</li>
            )}
          </ul>
        </SheetContent>
      </Sheet>
    </>
  );
}
