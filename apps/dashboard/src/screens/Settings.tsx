import { useSession } from "../session.tsx";
import { Shell } from "../shell.tsx";
import { GitHubCard } from "./github.tsx";
import { ChannelsCard, SmtpCard } from "./notifications.tsx";

// The server's own settings: the GitHub connection and, for the owner, email (SMTP) and the server's notification channels. More arrive with their phases.

export function Settings() {
  const { user } = useSession();
  return (
    <Shell nav="Settings" title="Settings" narrow>
      <div className="page-head"><div><h1 className="h1">Settings</h1><p className="lede">Connections for the whole server.</p></div></div>
      <div className="stack-6">
        <GitHubCard />
        {user.isOwner && <SmtpCard />}
        {user.isOwner && <ChannelsCard project={null} title="Server Notifications" />}
      </div>
    </Shell>
  );
}
