import { z } from "zod";
import type { GithubClient } from "./client.ts";
import { repoPath } from "./source.ts";

// One comment per app on a pull request, made on the first preview and edited after that. Found again by a hidden marker in its body, so
// nothing about it is stored here, and a comment someone deleted is simply made again.

const MAX_PAGES = 5; // 500 comments: a marker further back than that is not found, and a new comment is made (shortcut: upgrade by keeping the id)
const PAGE_SIZE = 100;

export const markerOf = (appId: string): string => `<!-- basecamp-preview:${appId} -->`;

const page = z.array(z.object({ id: z.number().int(), body: z.string().nullish() }));

/** Creates the app's comment on the pull request, or edits it when it is not already saying `body`. */
export async function upsertPullRequestComment(gh: GithubClient, installationId: number, repo: string, pullRequest: number, marker: string, body: string): Promise<void> {
  const base = `${repoPath(repo)}/issues`;
  for (let n = 1; n <= MAX_PAGES; n++) {
    const found = page.safeParse(await gh.installation(installationId, "GET", `${base}/${pullRequest}/comments`, { query: { per_page: PAGE_SIZE, page: n } }));
    if (!found.success) break;
    const mine = found.data.find((c) => c.body?.includes(marker));
    if (mine) {
      if (mine.body !== body) await gh.installation(installationId, "PATCH", `${base}/comments/${mine.id}`, { body: { body } });
      return;
    }
    if (found.data.length < PAGE_SIZE) break;
  }
  await gh.installation(installationId, "POST", `${base}/${pullRequest}/comments`, { body: { body } });
}
