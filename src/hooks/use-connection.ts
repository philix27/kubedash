import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { triggerReload } from "@/hooks/use-reload";
import { connectCluster, connectionStatus, withHostKeyTrust } from "@/lib/cluster";
import { errorMessage } from "@/lib/credentials";

/** connected: the cluster answers · connecting: reconnect in progress · lost: it stopped answering */
export type ConnectionState = "connected" | "connecting" | "lost";

const CHECK_MS = 10_000;
/** Failed checks in a row before the connection counts as lost (one slow answer is not an outage). */
const FAILURES_BEFORE_LOST = 2;

/**
 * Watches the cluster connection and reconnects on request, with the same
 * saved credential (SSH login, tunnel, API check).
 */
export function useConnection(credentialId: number) {
  const [state, setState] = useState<ConnectionState>("connected");
  const [error, setError] = useState<string | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;
  const failures = useRef(0);

  useEffect(() => {
    let stopped = false;
    let checking = false;
    // Read through a function: the state can change while a check is awaited.
    const current = (): ConnectionState => stateRef.current;
    async function check() {
      if (checking || current() === "connecting") return;
      checking = true;
      let problem: string | null;
      try {
        const status = await connectionStatus();
        problem = status.connected ? null : (status.error ?? "The cluster did not answer.");
      } catch (err) {
        problem = errorMessage(err);
      }
      checking = false;
      // A reconnect started meanwhile decides the state itself.
      if (stopped || current() === "connecting") return;
      if (problem === null) {
        failures.current = 0;
        setError(null);
        // The link came back on its own: show fresh data.
        if (current() === "lost") triggerReload();
        setState("connected");
      } else if (++failures.current >= FAILURES_BEFORE_LOST) {
        setError(problem);
        setState("lost");
      }
    }
    const timer = window.setInterval(check, CHECK_MS);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, []);

  const reconnect = useCallback(async () => {
    if (stateRef.current === "connecting") return;
    stateRef.current = "connecting";
    setState("connecting");
    try {
      await withHostKeyTrust((trust) => connectCluster(credentialId, trust));
      failures.current = 0;
      setError(null);
      setState("connected");
      toast.success("Reconnected");
      triggerReload();
    } catch (err) {
      const message = errorMessage(err);
      setError(message);
      setState("lost");
      toast.error("Could not reconnect", { description: message });
    }
  }, [credentialId]);

  return { state, error, reconnect };
}
