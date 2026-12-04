import { useState } from "react";

import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { ResourceKind } from "@/lib/cluster";
import { ResourceView } from "@/views/ResourceView";

export interface ResourceTab {
  kind: ResourceKind;
  label: string;
}

/**
 * A page of related resource lists, one per tab. Only the open tab's list is
 * mounted, so only it is polled.
 */
export function ResourceTabsView({ tabs, namespace }: { tabs: ResourceTab[]; namespace?: string }) {
  const [kind, setKind] = useState<ResourceKind>(tabs[0].kind);
  return (
    <Tabs value={kind} onValueChange={(v) => setKind(v as ResourceKind)}>
      <TabsList variant="line" className="h-auto w-full justify-start gap-1 rounded-none border-b p-0">
        {tabs.map((t) => (
          <TabsTrigger
            key={t.kind}
            value={t.kind}
            className="flex-none rounded-none px-3 py-2 group-data-horizontal/tabs:after:bottom-[-1px] hover:bg-muted/40"
          >
            {t.label}
          </TabsTrigger>
        ))}
      </TabsList>
      {tabs.map((t) => (
        <TabsContent key={t.kind} value={t.kind} className="pt-2">
          <ResourceView kind={t.kind} namespace={namespace} />
        </TabsContent>
      ))}
    </Tabs>
  );
}
