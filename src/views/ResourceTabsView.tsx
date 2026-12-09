import { useState, type ReactNode } from "react";

import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { ResourceKind } from "@/lib/cluster";
import { ResourceView, type Find } from "@/views/ResourceView";

/** One tab: a resource list, or any other view of the namespace. */
export type ResourceTab =
  | { kind: ResourceKind; label: string }
  | { id: string; label: string; render: (namespace?: string, find?: Find) => ReactNode };

/**
 * A request to show one of the tabs, optionally with its list filtered (as
 * the app-wide search does). A new `n` makes it apply again.
 */
export interface TabFocus {
  sub?: string;
  query?: string;
  n: number;
}

const idOf = (t: ResourceTab) => ("kind" in t ? t.kind : t.id);

/**
 * A page of related views, one per tab. Only the open tab is mounted, so only
 * it is polled.
 */
export function ResourceTabsView({
  tabs,
  namespace,
  focus,
}: {
  tabs: ResourceTab[];
  namespace?: string;
  focus?: TabFocus;
}) {
  const wanted = (f?: TabFocus) => (f?.sub && tabs.some((t) => idOf(t) === f.sub) ? f.sub : undefined);
  const [active, setActive] = useState(wanted(focus) ?? idOf(tabs[0]));
  const [applied, setApplied] = useState(focus?.n);
  if (focus && focus.n !== applied) {
    setApplied(focus.n);
    const sub = wanted(focus);
    if (sub) setActive(sub);
  }
  const findFor = (t: ResourceTab): Find | undefined =>
    focus && focus.sub === idOf(t) && focus.query !== undefined ? { query: focus.query, n: focus.n } : undefined;
  return (
    <Tabs value={active} onValueChange={(v) => setActive(v as string)}>
      <TabsList variant="line" className="h-auto w-full justify-start gap-1 rounded-none border-b p-0">
        {tabs.map((t) => (
          <TabsTrigger
            key={idOf(t)}
            value={idOf(t)}
            className="flex-none rounded-none px-3 py-2 group-data-horizontal/tabs:after:bottom-[-1px] hover:bg-muted/40"
          >
            {t.label}
          </TabsTrigger>
        ))}
      </TabsList>
      {tabs.map((t) => (
        <TabsContent key={idOf(t)} value={idOf(t)} className="pt-2">
          {"kind" in t ? (
            <ResourceView kind={t.kind} namespace={namespace} find={findFor(t)} />
          ) : (
            t.render(namespace, findFor(t))
          )}
        </TabsContent>
      ))}
    </Tabs>
  );
}
