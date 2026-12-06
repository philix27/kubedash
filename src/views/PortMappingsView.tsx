import { useMemo, useState } from "react";
import type { Pod, Service } from "kubernetes-types/core/v1";
import type { EndpointSlice } from "kubernetes-types/discovery/v1";
import { Search } from "lucide-react";

import { StatusLabel } from "@/components/status";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { serviceExternal } from "@/features/resource-defs";
import { usePolling } from "@/hooks/use-polling";
import { listResourcesCached } from "@/lib/cluster";
import { ErrorCard } from "@/views/OverviewView";

interface Mapping {
  key: string;
  namespace: string;
  service: string;
  type: string;
  /** Address:port reachable from outside the cluster, if any. */
  external: string[];
  clusterIp: string;
  port: number;
  protocol: string;
  nodePort?: number;
  targetPort: string;
  /** Resolved container port(s) on the backing pods. */
  containerPorts: string[];
  readyEndpoints: number;
  totalEndpoints: number;
}

/**
 * How traffic flows for every service port:
 * external / node port → service port → target port → container port.
 */
export function PortMappingsView({ namespace }: { namespace?: string }) {
  const { data, error } = usePolling(
    (force) => {
      // Shared with the Services and Pods lists when they are open too.
      const maxAge = force ? 0 : 5_000;
      return Promise.all([
        listResourcesCached<Service>("services", namespace, maxAge),
        listResourcesCached<EndpointSlice>("endpointslices", namespace, maxAge),
        listResourcesCached<Pod>("pods", namespace, maxAge),
      ]);
    },
    [namespace],
  );
  const [query, setQuery] = useState("");

  const mappings = useMemo<Mapping[]>(() => {
    if (!data) return [];
    const [services, slices, pods] = data;

    // Named container ports per namespace, to resolve named target ports.
    const containerPortsByName = new Map<string, Set<string>>();
    for (const pod of pods) {
      for (const c of pod.spec?.containers ?? []) {
        for (const p of c.ports ?? []) {
          if (!p.name) continue;
          const k = `${pod.metadata?.namespace}/${p.name}`;
          if (!containerPortsByName.has(k)) containerPortsByName.set(k, new Set());
          containerPortsByName.get(k)!.add(`${c.name}:${p.containerPort}`);
        }
      }
    }

    return services.flatMap((svc) => {
      const ns = svc.metadata?.namespace ?? "";
      const name = svc.metadata?.name ?? "";
      const svcSlices = slices.filter(
        (s) => s.metadata?.namespace === ns && s.metadata?.labels?.["kubernetes.io/service-name"] === name,
      );
      const endpoints = svcSlices.flatMap((s) => s.endpoints ?? []);
      const ready = endpoints.filter((e) => e.conditions?.ready !== false).length;
      const type = svc.spec?.type ?? "ClusterIP";
      const external = serviceExternal(svc);

      return (svc.spec?.ports ?? []).map((p, i) => {
        const target = p.targetPort ?? p.port;
        const containerPorts =
          typeof target === "string"
            ? [...(containerPortsByName.get(`${ns}/${target}`) ?? [])]
            : [String(target)];
        return {
          key: `${ns}/${name}/${i}`,
          namespace: ns,
          service: name,
          type,
          external: external.map((a) => `${a}:${p.port}`),
          clusterIp: svc.spec?.clusterIP ?? "",
          port: p.port,
          protocol: p.protocol ?? "TCP",
          nodePort: p.nodePort,
          targetPort: String(target),
          containerPorts,
          readyEndpoints: ready,
          totalEndpoints: endpoints.length,
        };
      });
    });
  }, [data]);

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return mappings
      .filter(
        (m) =>
          !q ||
          m.service.toLowerCase().includes(q) ||
          m.namespace.toLowerCase().includes(q) ||
          String(m.port).includes(q) ||
          String(m.nodePort ?? "").includes(q) ||
          m.targetPort.toLowerCase().includes(q),
      )
      .sort((a, b) => a.namespace.localeCompare(b.namespace) || a.service.localeCompare(b.service) || a.port - b.port);
  }, [mappings, query]);

  const mono = "font-mono text-xs";

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-4">
        <div className="space-y-1">
          <CardTitle>Port mappings</CardTitle>
          <CardDescription>
            How each service port reaches its pods: external / node port → service port → target port.
            {data && ` · ${rows.length} mappings`}
          </CardDescription>
        </div>
        <div className="relative w-64">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter by service or port…"
            className="pl-8"
          />
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        {error && <ErrorCard message={data ? `Showing last data. Refresh failed: ${error}` : error} />}
        {!data && !error ? (
          <div className="space-y-2">
            {Array.from({ length: 6 }).map((_, i) => (
              <Skeleton key={i} className="h-9" />
            ))}
          </div>
        ) : data && rows.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted-foreground">No service ports found.</p>
        ) : data ? (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Service</TableHead>
                {!namespace && <TableHead>Namespace</TableHead>}
                <TableHead>Type</TableHead>
                <TableHead>External</TableHead>
                <TableHead>Node port</TableHead>
                <TableHead>Service port</TableHead>
                <TableHead>Target port</TableHead>
                <TableHead>Backends</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((m) => (
                <TableRow key={m.key}>
                  <TableCell className="font-medium">{m.service}</TableCell>
                  {!namespace && <TableCell className="text-muted-foreground">{m.namespace}</TableCell>}
                  <TableCell>{m.type}</TableCell>
                  <TableCell className={mono}>{m.external.join(", ") || <span className="text-muted-foreground">—</span>}</TableCell>
                  <TableCell className={mono}>{m.nodePort ?? <span className="text-muted-foreground">—</span>}</TableCell>
                  <TableCell className={mono}>
                    {m.clusterIp && m.clusterIp !== "None" ? `${m.clusterIp}:` : ""}
                    {m.port}/{m.protocol}
                  </TableCell>
                  <TableCell className={mono}>
                    {m.targetPort}
                    {m.containerPorts.length > 0 && m.containerPorts[0] !== m.targetPort && (
                      <span className="text-muted-foreground"> → {m.containerPorts.join(", ")}</span>
                    )}
                  </TableCell>
                  <TableCell>
                    <StatusLabel
                      tone={m.totalEndpoints === 0 ? "warning" : m.readyEndpoints === m.totalEndpoints ? "good" : "warning"}
                      label={m.totalEndpoints === 0 ? "No endpoints" : `${m.readyEndpoints}/${m.totalEndpoints} ready`}
                    />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ) : null}
      </CardContent>
    </Card>
  );
}
