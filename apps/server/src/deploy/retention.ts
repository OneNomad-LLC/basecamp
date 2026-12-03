import { and, eq, inArray, isNotNull } from "drizzle-orm";
import type { DeploymentStep } from "@nomad-deploy/schema/entities/deployment";
import type { Db } from "../db/client.ts";
import { deployment, environment } from "../db/schema.ts";
import { listContainers } from "../docker/containers.ts";
import { DockerError } from "../docker/errors.ts";
import { removeImage } from "../docker/images.ts";

// Image retention (F10): after a deployment goes live, keep the images of the last ten deployments of that
// environment that were live at some point, the one live now, and any image an in-progress deployment is about
// to run. Every other image is removed, and the deployments that used it are marked by clearing `image`
// (null already means "no image yet" in the entity, so it validates, and the rollback rules read it as "gone").
//
// Rules, as built:
//  - Counted by image, not by row: a rollback row shares its target's image, so an image is removed only when
//    no kept row uses it.
//  - An image a container still uses (found by listing our containers) is never removed, and never forced: the
//    row's `image` stays as it is and the next sweep tries again. Docker's own refusal is the second line.
//  - Failed, cancelled and never-live deployments can never be rolled back to, so their images go at once.
//  - "Already gone" counts as removed. Running it twice is the same as running it once.
//  - It runs under the environment's row lock, the same lock the traffic switch and a rollback take, so a
//    rollback cannot pick an image while it is being removed.
//  - It never throws: a failure is passed to `warn` and the sweep carries on, so it cannot fail a deployment
//    that is already live.

/** How many earlier deployments that went live keep their image, on top of the one live now. */
export const KEEP_PREVIOUS_LIVE_DEPLOYMENTS = 10;

export interface RetentionOptions {
  keep?: number;
  /** Test seam; defaults to the Docker module's `removeImage` (never forced). */
  removeImage?: (ref: string) => Promise<void>;
  /**
   * Where a retention failure goes. The jobs have no logger, so the default is one JSON line on stderr, which
   * the server container's log already collects.
   */
  warn?: (message: string, detail: Record<string, unknown>) => void;
}

export interface RetentionResult {
  /** Images that are gone after this sweep (removed now, or already absent). */
  removedImages: string[];
  /** Deployments whose `image` was cleared. */
  clearedDeployments: string[];
  /** Images that could not be removed this time, with Docker's reason. They are tried again at the next sweep. */
  failures: { image: string; reason: string }[];
  /** Images left alone because a container (running or not, a retired one in its grace period for example) still uses them. Not an error. */
  inUse: string[];
}

const stderrWarn = (message: string, detail: Record<string, unknown>): void => {
  process.stderr.write(`${JSON.stringify({ level: "warn", time: new Date().toISOString(), component: "retention", msg: message, ...detail })}\n`);
};

type Row = { id: string; status: string; image: string | null; steps: DeploymentStep[]; createdAt: Date; finishedAt: Date | null };

/** True for the live deployment and for one that was live and has been replaced. A superseded row whose switch step never succeeded was beaten by a newer deployment and never served. */
export const wasLive = (d: Pick<Row, "status" | "steps">): boolean =>
  d.status === "live" || (d.status === "superseded" && d.steps.some((s) => s.name === "switch traffic" && s.status === "succeeded"));

/** When the deployment went live (its finish time is set by the switch), newest first. */
export const byWentLive = (a: Pick<Row, "createdAt" | "finishedAt">, b: Pick<Row, "createdAt" | "finishedAt">): number =>
  ((b.finishedAt ?? b.createdAt).getTime() - (a.finishedAt ?? a.createdAt).getTime()) || (b.createdAt.getTime() - a.createdAt.getTime());

/** Pure: which rows keep their image and which are over. Exported for the tests. */
export function planRetention(rows: Row[], keep = KEEP_PREVIOUS_LIVE_DEPLOYMENTS): { keepIds: Set<string>; keepImages: Set<string>; removable: Row[] } {
  const withImage = rows.filter((r) => r.image);
  const earlier = withImage.filter((r) => r.status === "superseded" && wasLive(r)).sort(byWentLive).slice(0, keep);
  const keepIds = new Set([
    ...withImage.filter((r) => r.status === "live" || r.status === "starting" || r.status === "checking").map((r) => r.id),
    ...earlier.map((r) => r.id),
  ]);
  const keepImages = new Set(withImage.filter((r) => keepIds.has(r.id)).map((r) => r.image!));
  return { keepIds, keepImages, removable: withImage.filter((r) => !keepIds.has(r.id)) };
}

/** Applies the rules to one environment. Never throws. */
export async function applyRetention(db: Db, scope: { environmentId: string }, options: RetentionOptions = {}): Promise<RetentionResult> {
  const warn = options.warn ?? stderrWarn;
  const remove = options.removeImage ?? ((ref: string) => removeImage(ref));
  const result: RetentionResult = { removedImages: [], clearedDeployments: [], failures: [], inUse: [] };
  try {
    await db.transaction(async (tx) => {
      await tx.select({ id: environment.id }).from(environment).where(eq(environment.id, scope.environmentId)).for("update");
      const rows = await tx.select({
        id: deployment.id, status: deployment.status, image: deployment.image, steps: deployment.steps,
        createdAt: deployment.createdAt, finishedAt: deployment.finishedAt,
      }).from(deployment).where(and(eq(deployment.environmentId, scope.environmentId), isNotNull(deployment.image)));
      const { keepImages, removable } = planRetention(rows, options.keep);
      const images = [...new Set(removable.map((r) => r.image!))].filter((i) => !keepImages.has(i));
      // Checked here as well as by Docker (which only refuses when the image has a single tag).
      const used = images.length ? new Set((await listContainers()).map((c) => c.image)) : new Set<string>();
      for (const image of images) {
        if (used.has(image)) { result.inUse.push(image); continue; }
        try {
          await remove(image);
        } catch (e) {
          const reason = e instanceof DockerError ? e.message : "unexpected error";
          result.failures.push({ image, reason });
          warn("An old image could not be removed; it will be tried again after the next deploy or server start.", { image, environmentId: scope.environmentId, reason });
          continue;
        }
        const ids = removable.filter((r) => r.image === image).map((r) => r.id);
        // A deployment that started in the meantime keeps its image: its status is checked again here.
        const cleared = await tx.update(deployment).set({ image: null })
          .where(and(inArray(deployment.id, ids), eq(deployment.image, image), inArray(deployment.status, ["failed", "cancelled", "superseded"])))
          .returning({ id: deployment.id });
        result.removedImages.push(image);
        result.clearedDeployments.push(...cleared.map((r) => r.id));
      }
    });
  } catch (e) {
    warn("Image retention could not run; the deployments are unaffected.", { environmentId: scope.environmentId, reason: e instanceof DockerError ? e.message : "unexpected error" });
  }
  return result;
}

/** The start-up sweep: every environment that still has an image on a deployment. Never throws. */
export async function applyRetentionEverywhere(db: Db, options: RetentionOptions = {}): Promise<RetentionResult> {
  const total: RetentionResult = { removedImages: [], clearedDeployments: [], failures: [], inUse: [] };
  try {
    const envs = await db.selectDistinct({ id: deployment.environmentId }).from(deployment).where(isNotNull(deployment.image));
    for (const { id } of envs) {
      const r = await applyRetention(db, { environmentId: id }, options);
      total.removedImages.push(...r.removedImages);
      total.clearedDeployments.push(...r.clearedDeployments);
      total.failures.push(...r.failures);
      total.inUse.push(...r.inUse);
    }
  } catch (e) {
    (options.warn ?? stderrWarn)("Image retention could not list environments; the deployments are unaffected.", { reason: e instanceof DockerError ? e.message : "unexpected error" });
  }
  return total;
}
