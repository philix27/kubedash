import { useState } from "react";
import type { Pod } from "kubernetes-types/core/v1";
import { EllipsisVertical, Loader2, RotateCw, Square, TriangleAlert } from "lucide-react";
import { toast } from "sonner";

import { STATUS_COLORS } from "@/components/status";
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Label } from "@/components/ui/label";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { errorMessage } from "@/lib/credentials";
import { isDevNamespace, podAction, type PodAction } from "@/lib/pods";

function controllerOf(pod: Pod): string | null {
  const o = pod.metadata?.ownerReferences?.find((r) => r.controller);
  return o ? `${o.kind} ${o.name}` : null;
}

/**
 * Restart / Stop for one pod, as a ⋯ menu (tables) or buttons (details page),
 * always behind a confirmation dialog.
 */
export function PodActions({
  pod,
  variant,
  onDone,
}: {
  pod: Pod;
  variant: "menu" | "buttons";
  /** Called after the pod was deleted. */
  onDone?: (action: PodAction) => void;
}) {
  const [action, setAction] = useState<PodAction | null>(null);
  const [force, setForce] = useState(false);
  const [busy, setBusy] = useState(false);

  const name = pod.metadata?.name ?? "";
  const namespace = pod.metadata?.namespace ?? "default";
  const controller = controllerOf(pod);
  const terminating = !!pod.metadata?.deletionTimestamp;
  const canRestart = !!controller && !terminating;

  function open(a: PodAction) {
    setForce(terminating);
    setAction(a);
  }

  async function run() {
    if (!action) return;
    setBusy(true);
    try {
      const { replacedBy } = await podAction({ namespace, name }, action, force);
      toast.success(action === "restart" ? `Restarting ${name}` : `Stopped ${name}`, {
        description: replacedBy
          ? `${replacedBy.replace("/", " ")} will create a replacement pod.`
          : "The pod was deleted and will not be recreated.",
      });
      setAction(null);
      onDone?.(action);
    } catch (err) {
      toast.error(`Could not ${action} ${name}`, { description: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  }

  const restartHint = terminating
    ? "Pod is already terminating"
    : controller
      ? undefined
      : "No controller: it would not come back. Use Stop.";

  const stopLabel = terminating ? "Force stop pod" : "Stop pod";

  return (
    // React events bubble through portals too: keep clicks in the menu and
    // dialog from reaching the table row (which would open the pod).
    <div className="contents" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
      {variant === "menu" ? (
        <div>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={<Button variant="ghost" size="icon-sm" aria-label={`Actions for ${name}`} title="Pod actions" />}
            >
              <EllipsisVertical />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-48">
              <DropdownMenuItem disabled={!canRestart} onClick={() => open("restart")} title={restartHint}>
                <RotateCw /> Restart pod
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onClick={() => open("stop")}>
                <Square /> {terminating ? "Force stop pod" : "Stop pod"}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      ) : (
        <div className="flex items-center gap-2">
          {/* The trigger is a span so the tooltip also shows on a disabled button. */}
          <Tooltip>
            <TooltipTrigger render={<span className="inline-flex" />}>
              <Button
                variant="outline"
                size="icon-sm"
                disabled={!canRestart}
                onClick={() => open("restart")}
                aria-label="Restart pod"
              >
                <RotateCw />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{restartHint ?? "Restart pod"}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger render={<span className="inline-flex" />}>
              <Button variant="destructive" size="icon-sm" onClick={() => open("stop")} aria-label={stopLabel}>
                <Square />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{stopLabel}</TooltipContent>
          </Tooltip>
        </div>
      )}

      <Dialog open={action !== null} onOpenChange={(o) => !busy && !o && setAction(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{action === "restart" ? "Restart pod?" : "Stop pod?"}</DialogTitle>
            <DialogDescription>
              <span className="font-mono">{name}</span> in <span className="font-mono">{namespace}</span>
            </DialogDescription>
          </DialogHeader>

          <ul className="list-disc space-y-1.5 pl-5 text-sm text-muted-foreground">
            {action === "restart" ? (
              <>
                <li>The pod is deleted and {controller} creates a fresh one, which may land on a different node.</li>
                <li>Its containers stop; in-flight requests on this pod may fail unless other replicas serve them.</li>
              </>
            ) : controller ? (
              <>
                <li>The pod is deleted.</li>
                <li style={{ color: STATUS_COLORS.warning }}>
                  {controller} will create a replacement, so it does not stay stopped. To stop it for good, scale the
                  workload to 0.
                </li>
              </>
            ) : (
              <>
                <li>The pod is deleted.</li>
                <li style={{ color: STATUS_COLORS.warning }}>It has no controller, so it will not be recreated.</li>
              </>
            )}
            {(action === "stop" || terminating) && (
              <li>Containers get their normal shutdown grace period unless you force it.</li>
            )}
          </ul>

          {!isDevNamespace(namespace) && (
            <p className="flex items-start gap-2 rounded-md border border-[#fbb315]/40 bg-[#fbb315]/10 px-3 py-2 text-xs">
              <TriangleAlert className="mt-0.5 size-3.5 shrink-0" style={{ color: STATUS_COLORS.warning }} />
              {namespace} is not a dev namespace. Make sure this is the pod you mean.
            </p>
          )}

          <Label className="flex items-center gap-2 text-sm font-normal">
            <Checkbox checked={force} onCheckedChange={(v) => setForce(v === true)} />
            Force (skip graceful shutdown)
            {terminating && <span className="text-xs text-muted-foreground">· pod is stuck terminating</span>}
          </Label>

          <DialogFooter>
            <Button variant="ghost" onClick={() => setAction(null)} disabled={busy}>
              Cancel
            </Button>
            <Button variant={action === "stop" ? "destructive" : "default"} onClick={run} disabled={busy}>
              {busy && <Loader2 className="animate-spin" />}
              {action === "restart" ? "Restart pod" : "Stop pod"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
