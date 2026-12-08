import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { deleteUpload } from "../build/upload.ts";
import type { StoredStep } from "@onenomad/schema/entities/deployment";
import type { Db, DbOrTx } from "../db/client.ts";
import { app, deployment, environment } from "../db/schema.ts";
import { expireLog } from "../logs/store.ts";
import { BUILDING, isInProgress, KEEP_PREVIOUS_LIVE_DEPLOYMENTS, RETIRED } from "./statuses.ts";
import { containerImages } from "../docker/containers.ts";
import { removeImage } from "../docker/images.ts";
import { reasonOf, silentLogger, type Logger } from "../logger.ts";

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
//  - The environment's row lock (the one the traffic switch and a rollback take) is held only to read the rows and,
//    at the end, to clear `image` on the rows whose image went: never while Docker is asked anything. The one thing
//    that leaves open: a rollback to a deployment beyond the kept ten that starts in the moments between the two
//    locks finds its image gone and fails cleanly (image_missing); the live version is not touched.
//  - A deployment's log and source archive go with it: they are removed for every ended deployment that is not
//    kept (the live one, one in progress, the kept ten that can be rolled back to) and is not among the newest
//    ten ended ones that never went live (so the log of a recent failure is still there to read). The deployment's
//    row, its status and its failure diagnosis stay; a note marks the log as removed (see `expireLog`).
//    An archive that a deployment still queued or building will unpack is kept.
//  - It never throws: a failure is passed to `warn` and the sweep carries on, so it cannot fail a deployment
//    that is already live.

export { KEEP_PREVIOUS_LIVE_DEPLOYMENTS }; // defined in statuses.ts, which the app mapper reads without pulling in Docker

export interface RetentionOptions {
  keep?: number;
  /** The server's data directory. Without it, logs and source archives are not touched. */
  dataDir?: string;
  /** Test seam; defaults to the Docker module's `removeImage` (never forced). */
  removeImage?: (ref: string) => Promise<void>;
  /** The server's logger: where a retention failure goes unless `warn` is given. Without either, failures are not written anywhere. */
  log?: Logger;
  /** Test seam: receives each retention failure instead of `log`. */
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

const warnOf = (o: RetentionOptions): NonNullable<RetentionOptions["warn"]> =>
  o.warn ?? ((message, detail) => (o.log ?? silentLogger).warn({ component: "retention", ...detail }, message));

type Row = { id: string; status: string; image: string | null; steps: StoredStep[]; createdAt: Date; finishedAt: Date | null };

/** True for the live deployment and for one that was live and has been replaced. A superseded row whose switch step never succeeded was beaten by a newer deployment and never served. */
export const wasLive = (d: Pick<Row, "status" | "steps">): boolean =>
  d.status === "live" || (d.status === "superseded" && d.steps.some((s) => s.name === "switch_traffic" && s.status === "succeeded"));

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

type ArtifactRow = Pick<Row, "id" | "status" | "steps" | "createdAt" | "finishedAt"> & { sourceUploadId: string | null };

/** Pure: the deployments whose log and source archive can go. Exported for the tests. */
export function planArtifacts(rows: ArtifactRow[], keep = KEEP_PREVIOUS_LIVE_DEPLOYMENTS): ArtifactRow[] {
  const ended = rows.filter((r) => !isInProgress(r.status));
  const rollbackable = ended.filter((r) => r.status === "superseded" && wasLive(r)).sort(byWentLive).slice(0, keep);
  const others = ended.filter((r) => r.status !== "live" && !(r.status === "superseded" && wasLive(r)))
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1)).slice(0, keep);
  const kept = new Set([...ended.filter((r) => r.status === "live"), ...rollbackable, ...others].map((r) => r.id));
  return ended.filter((r) => !kept.has(r.id));
}

/** Removes the log and source archive of what `planArtifacts` names. Never throws. */
async function removeArtifacts(db: Db, scope: { environmentId: string }, dataDir: string, options: RetentionOptions, warn: NonNullable<RetentionOptions["warn"]>): Promise<void> {
  try {
    const rows = await db.select({
      id: deployment.id, status: deployment.status, steps: deployment.steps, createdAt: deployment.createdAt,
      finishedAt: deployment.finishedAt, sourceUploadId: deployment.sourceUploadId,
    }).from(deployment).where(eq(deployment.environmentId, scope.environmentId));
    const expired = planArtifacts(rows, options.keep);
    // A redeploy shares its source with the deployment it was made from: the archive stays while any deployment that is not expiring uses it.
    const gone = new Set(expired.map((r) => r.id));
    const stillUsed = new Set(rows.filter((r) => !gone.has(r.id) && r.sourceUploadId).map((r) => r.sourceUploadId));
    for (const r of expired) {
      try {
        await expireLog({ dataDir, deploymentId: r.id });
        if (r.sourceUploadId && !stillUsed.has(r.sourceUploadId)) {
          // The same archive can be deployed again while it is still queued or being built.
          const [wanted] = await db.select({ id: deployment.id }).from(deployment)
            .where(and(eq(deployment.sourceUploadId, r.sourceUploadId), inArray(deployment.status, BUILDING))).limit(1);
          if (!wanted) await deleteUpload(db, dataDir, r.sourceUploadId);
        }
      } catch (e) {
        warn("The log or source of an old deployment could not be removed; it will be tried again after the next deploy or server start.", { deploymentId: r.id, reason: reasonOf(e) });
      }
    }
  } catch (e) {
    warn("Retention of logs and sources could not run.", { environmentId: scope.environmentId, reason: reasonOf(e) });
  }
}

const readRows = (db: DbOrTx, environmentId: string) =>
  db.select({
    id: deployment.id, status: deployment.status, image: deployment.image, steps: deployment.steps,
    createdAt: deployment.createdAt, finishedAt: deployment.finishedAt,
  }).from(deployment).where(and(eq(deployment.environmentId, environmentId), isNotNull(deployment.image)));

const lock = (tx: DbOrTx, environmentId: string) => tx.select({ id: environment.id }).from(environment).where(eq(environment.id, environmentId)).for("update");

/** Applies the rules to one environment, keeping as many earlier versions as its app says. Never throws. */
export async function applyRetention(db: Db, scope: { environmentId: string }, opts: RetentionOptions = {}): Promise<RetentionResult> {
  const warn = warnOf(opts);
  const options = opts.keep !== undefined ? opts : { ...opts, keep: await db.select({ keep: app.rollbackVersionsKept }).from(environment).innerJoin(app, eq(app.id, environment.appId)).where(eq(environment.id, scope.environmentId)).then((r) => r[0]?.keep, () => undefined) };
  const remove = options.removeImage ?? ((ref: string) => removeImage(ref));
  const result: RetentionResult = { removedImages: [], clearedDeployments: [], failures: [], inUse: [] };
  try {
    // 1. Under the lock: what is over. No Docker call.
    const { images } = await db.transaction(async (tx) => {
      await lock(tx, scope.environmentId);
      const { keepImages, removable } = planRetention(await readRows(tx, scope.environmentId), options.keep);
      return { images: [...new Set(removable.map((r) => r.image!))].filter((i) => !keepImages.has(i)) };
    });
    // 2. Without the lock: ask Docker, remove. Checked here as well as by Docker (which only refuses when the image has a single tag).
    const used = images.length ? await containerImages() : new Set<string>();
    const gone: string[] = [];
    for (const image of images) {
      if (used.has(image)) { result.inUse.push(image); continue; }
      try {
        await remove(image);
        gone.push(image);
      } catch (e) {
        const reason = reasonOf(e);
        result.failures.push({ image, reason });
        warn("An old image could not be removed; it will be tried again after the next deploy or server start.", { image, environmentId: scope.environmentId, reason });
      }
    }
    // 3. Under the lock again: clear `image` on what is still removable. A deployment that started in the meantime keeps it.
    if (gone.length) {
      await db.transaction(async (tx) => {
        await lock(tx, scope.environmentId);
        const { keepImages: keepNow, removable } = planRetention(await readRows(tx, scope.environmentId), options.keep);
        for (const image of gone) {
          if (keepNow.has(image)) {
            warn("An image was removed just as a deployment began to use it; that deployment will fail cleanly and the version serving is untouched.", { image, environmentId: scope.environmentId });
          }
          const ids = removable.filter((r) => r.image === image).map((r) => r.id);
          const cleared = ids.length
            ? await tx.update(deployment).set({ image: null, envSnapshot: null }) // no image, no rollback: the encrypted variables go too
              .where(and(inArray(deployment.id, ids), eq(deployment.image, image), inArray(deployment.status, RETIRED)))
              .returning({ id: deployment.id })
            : [];
          result.removedImages.push(image);
          result.clearedDeployments.push(...cleared.map((r) => r.id));
        }
      });
    }
  } catch (e) {
    warn("Image retention could not run; the deployments are unaffected.", { environmentId: scope.environmentId, reason: reasonOf(e) });
  }
  if (options.dataDir) await removeArtifacts(db, scope, options.dataDir, options, warn);
  return result;
}

/** The start-up sweep: every environment that has a deployment (images, logs and sources are all looked at). Never throws. */
export async function applyRetentionEverywhere(db: Db, options: RetentionOptions = {}): Promise<RetentionResult> {
  const total: RetentionResult = { removedImages: [], clearedDeployments: [], failures: [], inUse: [] };
  try {
    const envs = await db.selectDistinct({ id: deployment.environmentId }).from(deployment);
    for (const { id } of envs) {
      const r = await applyRetention(db, { environmentId: id }, options);
      total.removedImages.push(...r.removedImages);
      total.clearedDeployments.push(...r.clearedDeployments);
      total.failures.push(...r.failures);
      total.inUse.push(...r.inUse);
    }
  } catch (e) {
    warnOf(options)("Image retention could not list environments; the deployments are unaffected.", { reason: reasonOf(e) });
  }
  return total;
}
