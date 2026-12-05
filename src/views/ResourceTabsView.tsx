import { useState, type ReactNode } from "react";

import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { ResourceKind } from "@/lib/cluster";
import { ResourceView } from "@/views/ResourceView";

/** One tab: a resource list, or any other view of the namespace. */
export type ResourceTab =
  | { kind: ResourceKind; label: string }
  | { id: string; label: string; render: (namespace?: string) => ReactNode };

const idOf = (t: ResourceTab) => ("kind" in t ? t.kind : t.id);

/**
 * A page of related views, one per tab. Only the open tab is mounted, so only
 * it is polled.
 */
export function ResourceTabsView({ tabs, namespace }: { tabs: ResourceTab[]; namespace?: string }) {
  const [active, setActive] = useState(idOf(tabs[0]));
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
          {"kind" in t ? <ResourceView kind={t.kind} namespace={namespace} /> : t.render(namespace)}
        </TabsContent>
      ))}
    </Tabs>
  );
}
