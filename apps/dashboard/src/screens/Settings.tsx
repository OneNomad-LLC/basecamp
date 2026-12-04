import { Shell } from "../shell.tsx";
import { GitHubCard } from "./github.tsx";

// The server's own settings: today the GitHub connection. More arrive with their phases.

export function Settings() {
  return (
    <Shell nav="Settings" title="Settings" narrow>
      <div className="page-head"><div><h1 className="h1">Settings</h1><p className="lede">Connections for the whole server.</p></div></div>
      <div className="stack-6"><GitHubCard /></div>
    </Shell>
  );
}
