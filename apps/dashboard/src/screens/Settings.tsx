import { useSession } from "../session.tsx";
import { Shell } from "../shell.tsx";
import { BackupsCard } from "./BackupsCard.tsx";
import { DnsCard } from "./DnsSettings.tsx";
import { GitHubCard } from "./github.tsx";
import { ChannelsCard, PrivateTargetsCard, SmtpCard } from "./notifications.tsx";
import { UsersCard } from "./Users.tsx";
import { HostUsageCard } from "./UsageCharts.tsx";
import { UpdateCard } from "./UpdateCard.tsx";

// The server's own settings: the GitHub connection and, for the owner, the users, the server's own updates, backups, DNS providers, email (SMTP) and the server's notification channels.

export function Settings() {
  const { user } = useSession();
  return (
    <Shell nav="Settings" title="Settings" narrow>
      <div className="page-head"><div><h1 className="h1">Settings</h1><p className="lede">Connections, people, backups and notifications for the whole server.</p></div></div>
      <div className="stack-6">
        <GitHubCard />
        {user.isOwner && <UsersCard />}
        {user.isOwner && <HostUsageCard />}
        {user.isOwner && <UpdateCard />}
        {user.isOwner && <BackupsCard />}
        {user.isOwner && <DnsCard />}
        {user.isOwner && <SmtpCard />}
        {user.isOwner && <ChannelsCard project={null} title="Server Notifications" />}
        {user.isOwner && <PrivateTargetsCard />}
      </div>
    </Shell>
  );
}
