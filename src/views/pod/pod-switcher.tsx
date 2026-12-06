import type { Pod } from "kubernetes-types/core/v1";

import { STATUS_COLORS } from "@/components/status";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { podStatus } from "@/features/resource-defs";
import { usePolling } from "@/hooks/use-polling";
import { listResources, resourcesKey } from "@/lib/cluster";
import type { PodRef } from "@/lib/pods";

function controllerUid(pod?: Pod): string | undefined {
  return pod?.metadata?.ownerReferences?.find((o) => o.controller)?.uid;
}

function StatusDot({ pod }: { pod: Pod }) {
  const { tone, label } = podStatus(pod);
  const color = tone === "neutral" ? "var(--muted-foreground)" : STATUS_COLORS[tone];
  return <span className="size-2 shrink-0 rounded-full" style={{ background: color }} title={label} aria-label={label} />;
}

/**
 * Jump between pods of the same namespace. Pods of the same workload (same
 * controller, e.g. the other replicas) are listed first.
 */
export function PodSwitcher({
  podRef,
  current,
  onSwitch,
}: {
  podRef: PodRef;
  current?: Pod;
  onSwitch: (ref: PodRef) => void;
}) {
  const { data: pods } = usePolling(
    () => listResources<Pod>("pods", podRef.namespace),
    [podRef.namespace],
    15_000,
    resourcesKey("pods", podRef.namespace),
  );

  const owner = controllerUid(current);
  const all = [...(pods ?? [])].sort((a, b) => (a.metadata?.name ?? "").localeCompare(b.metadata?.name ?? ""));
  const siblings = owner ? all.filter((p) => controllerUid(p) === owner) : [];
  const others = all.filter((p) => !siblings.includes(p));
  const ownerName = current?.metadata?.ownerReferences?.find((o) => o.controller);

  const item = (p: Pod) => (
    <SelectItem key={p.metadata?.uid ?? p.metadata?.name} value={p.metadata?.name ?? ""}>
      <span className="flex min-w-0 items-center gap-2">
        <StatusDot pod={p} />
        <span className="truncate font-mono text-xs">{p.metadata?.name}</span>
      </span>
    </SelectItem>
  );

  return (
    <Select
      value={podRef.name}
      onValueChange={(v) => v && v !== podRef.name && onSwitch({ namespace: podRef.namespace, name: v as string })}
    >
      <SelectTrigger className="w-80" aria-label="Switch pod">
        <SelectValue>
          {(v: string) => (
            <span className="flex min-w-0 items-center gap-2">
              {current && <StatusDot pod={current} />}
              <span className="truncate font-mono text-xs">{v}</span>
            </span>
          )}
        </SelectValue>
      </SelectTrigger>
      <SelectContent className="max-h-96">
        {!pods ? (
          <SelectItem value={podRef.name}>{podRef.name}</SelectItem>
        ) : (
          <>
            {siblings.length > 0 && (
              <SelectGroup>
                <SelectLabel>
                  Same {ownerName?.kind ?? "workload"}
                  {ownerName ? ` · ${ownerName.name}` : ""}
                </SelectLabel>
                {siblings.map(item)}
              </SelectGroup>
            )}
            {siblings.length > 0 && others.length > 0 && <SelectSeparator />}
            {others.length > 0 && (
              <SelectGroup>
                <SelectLabel>{siblings.length ? "Other pods" : "Pods"} in {podRef.namespace}</SelectLabel>
                {others.map(item)}
              </SelectGroup>
            )}
          </>
        )}
      </SelectContent>
    </Select>
  );
}
