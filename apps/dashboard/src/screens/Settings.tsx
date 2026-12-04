import { useSession } from "../session.tsx";
import { Shell } from "../shell.tsx";
import { BackupsCard } from "./BackupsCard.tsx";
import { GitHubCard } from "./github.tsx";
import { UsersCard } from "./Users.tsx";
import { HostUsageCard } from "./UsageCharts.tsx";

// The server's own settings: the GitHub connection and, for the owner, the users and backups. More arrive with their phases.

export function Settings() {
  const { user } = useSession();
  return (
    <Shell nav="Settings" title="Settings" narrow>
      <div className="page-head"><div><h1 className="h1">Settings</h1><p className="lede">Connections, people and backups for the whole server.</p></div></div>
      <div className="stack-6"><GitHubCard />{user.isOwner && <UsersCard />}{user.isOwner && <HostUsageCard />}{user.isOwner && <BackupsCard />}</div>
    </Shell>
  );
}
