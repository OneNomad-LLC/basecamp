import { useSession } from "../session.tsx";
import { Shell } from "../shell.tsx";
import { BackupsCard } from "./BackupsCard.tsx";
import { GitHubCard } from "./github.tsx";

// The server's own settings: the GitHub connection and, for the owner, backups. More arrive with their phases.

export function Settings() {
  const { user } = useSession();
  return (
    <Shell nav="Settings" title="Settings" narrow>
      <div className="page-head"><div><h1 className="h1">Settings</h1><p className="lede">Connections and backups for the whole server.</p></div></div>
      <div className="stack-6"><GitHubCard />{user.isOwner && <BackupsCard />}</div>
    </Shell>
  );
}
