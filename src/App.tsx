import { useState } from "react";
import { toast } from "sonner";

import { TooltipProvider } from "@/components/ui/tooltip";
import { disconnectCluster, type ClusterInfo } from "@/lib/cluster";
import { errorMessage, type SshCredential } from "@/lib/credentials";
import { DashboardPage } from "@/pages/DashboardPage";
import { LoginPage } from "@/pages/LoginPage";
import { useUpdateCheck } from "@/lib/updater";

interface Session {
  credential: SshCredential;
  cluster: ClusterInfo;
}

function App() {
  const [session, setSession] = useState<Session | null>(null);
  useUpdateCheck();

  async function disconnect() {
    try {
      await disconnectCluster();
    } catch (err) {
      toast.error("Disconnect failed", { description: errorMessage(err) });
    }
    setSession(null);
  }

  return (
    <TooltipProvider>
      {session ? (
        <DashboardPage credential={session.credential} cluster={session.cluster} onDisconnect={disconnect} />
      ) : (
        <LoginPage onConnect={(credential, cluster) => setSession({ credential, cluster })} />
      )}
    </TooltipProvider>
  );
}

export default App;
