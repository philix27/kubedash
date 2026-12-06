import { useEffect, useState } from "react";
import { toast } from "sonner";

import { TooltipProvider } from "@/components/ui/tooltip";
import { disconnectCluster, type ClusterInfo } from "@/lib/cluster";
import { errorMessage, listSshCredentials, type SshCredential } from "@/lib/credentials";
import { closeThisWindow, isMainWindow, windowContext } from "@/lib/windows";
import { DashboardPage, type WindowStart } from "@/pages/DashboardPage";
import { LoginPage } from "@/pages/LoginPage";
import { useUpdateCheck } from "@/lib/updater";

interface Session {
  credential: SshCredential;
  cluster: ClusterInfo;
  /** Set in a window opened from a tab of the main window. */
  opened?: WindowStart;
}

function App() {
  const [session, setSession] = useState<Session | null>(null);
  // Until it is known whether this is a window opened from a tab, show nothing
  // (not the login page, which would flash by).
  const [starting, setStarting] = useState(true);
  useUpdateCheck();

  useEffect(() => {
    (async () => {
      try {
        const context = await windowContext<WindowStart>();
        if (!context) {
          // A window opened from a tab whose connection is gone has nothing to show.
          if (!isMainWindow()) closeThisWindow();
          return;
        }
        const credential = (await listSshCredentials()).find((c) => c.id === context.cluster.credentialId);
        if (credential) setSession({ credential, cluster: context.cluster, opened: context.content });
      } catch (err) {
        toast.error("Could not open the tab in this window", { description: errorMessage(err) });
      } finally {
        setStarting(false);
      }
    })();
  }, []);

  async function disconnect() {
    // A window opened from a tab only closes itself; the connection is the main window's.
    if (session?.opened) {
      closeThisWindow();
      return;
    }
    try {
      await disconnectCluster();
    } catch (err) {
      toast.error("Disconnect failed", { description: errorMessage(err) });
    }
    setSession(null);
  }

  if (starting) return null;
  return (
    <TooltipProvider>
      {session ? (
        <DashboardPage
          credential={session.credential}
          cluster={session.cluster}
          opened={session.opened}
          onDisconnect={disconnect}
        />
      ) : (
        <LoginPage onConnect={(credential, cluster) => setSession({ credential, cluster })} />
      )}
    </TooltipProvider>
  );
}

export default App;
