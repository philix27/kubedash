import { useMemo, useState } from "react";
import { ArrowLeft, Boxes, CalendarClock, FileCode2, FileText, Info, Radio, Variable } from "lucide-react";

import { StatusLabel } from "@/components/status";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { podStatus } from "@/features/resource-defs";
import { usePolling } from "@/hooks/use-polling";
import { age } from "@/lib/cluster";
import { getPod, type PodRef } from "@/lib/pods";
import { ErrorCard } from "@/views/OverviewView";
import { ContainerLogsTab, LiveLogsTab } from "@/views/pod/pod-logs";
import { ContainersTab, EnvironmentTab } from "@/views/pod/containers-tab";
import { EventsTab, ManifestTab, PodOverviewTab } from "@/views/pod/pod-info";
import { PodSwitcher } from "@/views/pod/pod-switcher";
import { PodActions } from "@/views/pod/pod-actions";

type TabId = "overview" | "containers" | "env" | "live" | "logs" | "events" | "yaml";

export function PodDetailView({
  podRef,
  onBack,
  onSwitch,
}: {
  podRef: PodRef;
  onBack: () => void;
  /** Open another pod; the selected tab is kept. */
  onSwitch: (ref: PodRef) => void;
}) {
  // Stable identity so child effects don't restart on every render.
  const ref = useMemo(() => podRef, [podRef.namespace, podRef.name]);
  const { data: pod, error } = usePolling(() => getPod(ref), [ref], 5_000);
  const [tab, setTab] = useState<TabId>("overview");

  const containers = pod?.spec?.containers.length ?? 0;
  const statuses = pod?.status?.containerStatuses ?? [];
  const restarts = statuses.reduce((n, c) => n + c.restartCount, 0);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="ghost" size="sm" onClick={onBack}>
          <ArrowLeft /> Pods
        </Button>
        <div className="min-w-0">
          <h2 className="truncate text-lg font-semibold">{ref.name}</h2>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted-foreground">
            <span>namespace {ref.namespace}</span>
            {pod && (
              <>
                <StatusLabel {...podStatus(pod)} className="text-foreground" />
                <span>
                  {statuses.filter((c) => c.ready).length}/{containers} ready
                </span>
                <span>{restarts} restarts</span>
                <span title={pod.metadata?.creationTimestamp}>age {age(pod.metadata?.creationTimestamp)}</span>
              </>
            )}
          </div>
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {pod && (
            // The pod is gone after a restart/stop, so return to the list.
            <PodActions pod={pod} variant="buttons" onDone={onBack} />
          )}
          <PodSwitcher podRef={ref} current={pod} onSwitch={onSwitch} />
        </div>
      </div>

      {error && (
        <ErrorCard message={pod ? `Showing last data. Refresh failed: ${error}` : error} />
      )}

      {!pod ? (
        !error && <Skeleton className="h-96" />
      ) : (
        // Keyed by pod so per-pod state (selected container, logs) resets on switch.
        <Tabs key={`${ref.namespace}/${ref.name}`} value={tab} onValueChange={(v) => setTab(v as TabId)}>
          <TabsList variant="line" className="h-auto w-full justify-start gap-1 rounded-none border-b p-0">
            {(
              [
                ["overview", "Overview", Info],
                ["containers", `Containers (${containers + (pod.spec?.initContainers?.length ?? 0)})`, Boxes],
                ["env", "Environment", Variable],
                ["live", "Live logs", Radio],
                ["logs", "Container logs", FileText],
                ["events", "Events", CalendarClock],
                ["yaml", "YAML", FileCode2],
              ] as const
            ).map(([id, label, Icon]) => (
              <TabsTrigger
                key={id}
                value={id}
                className="flex-none rounded-none px-3 py-2 group-data-horizontal/tabs:after:bottom-[-1px] hover:bg-muted/40"
              >
                <Icon />
                {label}
              </TabsTrigger>
            ))}
          </TabsList>
          <TabsContent value="overview" className="pt-2">
            <PodOverviewTab pod={pod} />
          </TabsContent>
          <TabsContent value="containers" className="pt-2">
            <ContainersTab pod={pod} podRef={ref} />
          </TabsContent>
          <TabsContent value="env" className="pt-2">
            <EnvironmentTab pod={pod} podRef={ref} />
          </TabsContent>
          <TabsContent value="live" className="pt-2">
            <LiveLogsTab pod={pod} podRef={ref} />
          </TabsContent>
          <TabsContent value="logs" className="pt-2">
            <ContainerLogsTab pod={pod} podRef={ref} />
          </TabsContent>
          <TabsContent value="events" className="pt-2">
            <EventsTab podRef={ref} />
          </TabsContent>
          <TabsContent value="yaml" className="pt-2">
            <ManifestTab pod={pod} />
          </TabsContent>
        </Tabs>
      )}
    </div>
  );
}
