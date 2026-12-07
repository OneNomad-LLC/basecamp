import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { seedOrganisation, seedProject, seedServer, withTestDb } from "../../test/db.ts";
import { app } from "../db/schema.ts";
import { docker } from "../docker/client.ts";
import { removeContainer, runContainer } from "../docker/containers.ts";
import { buildImage, ensureImagePulled, removeImage } from "../docker/images.ts";
import { ensureNetwork, removeNetwork } from "../docker/networks.ts";
import { ensureVolume, listVolumes, NEXT_CACHE_KIND, nextCacheVolume, removeVolume, runVolumeHelper } from "../docker/volumes.ts";
import {
  cachePathOf, chownScript, enforceNextCacheCap, nextCacheUpkeep, ownerPlan, parseMeasure, planPrune, prepareNextCache, throttledNextCacheUpkeep, type CacheEntry,
} from "./next-cache.ts";

const BASE = "busybox:1.36";
const sfx = randomBytes(4).toString("hex");
const net = `nd-test-nextcache-${sfx}`;

describe("where the cache goes and who may write it", () => {
  it("puts it under the image's working directory, and nowhere when there is none", () => {
    expect(cachePathOf("/app")).toBe("/app/.next/cache");
    expect(cachePathOf("/srv/web/")).toBe("/srv/web/.next/cache");
    expect(cachePathOf("")).toBeUndefined();
    expect(cachePathOf("/")).toBeUndefined();
  });

  it("chowns for a numeric or named user, never for root, and refuses anything a shell could read as more", () => {
    for (const root of ["", "0", "root", "0:0", "root:root", "0:1000"]) expect(ownerPlan(root)).toEqual({ kind: "root" });
    expect(ownerPlan("1000")).toEqual({ kind: "numeric", user: "1000" });
    expect(ownerPlan("1000:1000")).toEqual({ kind: "numeric", user: "1000:1000" });
    expect(ownerPlan("node")).toEqual({ kind: "named", user: "node" });
    expect(ownerPlan("node:node")).toEqual({ kind: "named", user: "node:node" });
    expect(ownerPlan("1000:staff")).toEqual({ kind: "named", user: "1000:staff" });
    expect(ownerPlan("a'; rm -rf /; '")).toEqual({ kind: "unsafe" });
    expect(chownScript("1000:1000")).toContain("chown -R \"$U\" /v");
  });
});

describe("the size cap: what goes first", () => {
  const e = (kind: CacheEntry["kind"], name: string, mtime: number, kb: number): CacheEntry => ({ kind, path: `${kind}/${name}`, mtime, kb });

  it("reads the measuring script's output and ignores lines that are not entries", () => {
    const out = ["1500", "---", "100 40 images/abc_-1", "90 60 fetch-cache/ff00", "80 10 images/../../etc", "junk"].join("\n");
    expect(parseMeasure(out)).toEqual({ totalKb: 1500, entries: [e("images", "abc_-1", 100, 40), e("fetch-cache", "ff00", 90, 60)] });
    expect(parseMeasure("")).toEqual({ totalKb: 0, entries: [] });
  });

  it("removes nothing under the cap, the oldest image entries first when over, and fetch-cache only when images are not enough", () => {
    const entries = [e("images", "new", 300, 400), e("images", "old", 100, 400), e("fetch-cache", "a", 50, 100), e("fetch-cache", "b", 60, 100)];
    expect(planPrune(1000, entries, 2 * 1024 * 1024).remove).toEqual([]);
    expect(planPrune(1000, entries, 700 * 1024)).toEqual({ remove: [entries[1]], afterKb: 600 });
    expect(planPrune(1000, entries, 150 * 1024)).toEqual({ remove: [entries[1], entries[0], entries[2]], afterKb: 100 });
    // Not enough to clear: it clears every entry it may and reports what is left.
    expect(planPrune(2000, entries, 100 * 1024)).toEqual({ remove: [entries[1], entries[0], entries[2], entries[3]], afterKb: 1000 });
  });
});

describe("on Docker", () => {
  const t = withTestDb();
  const volumes: string[] = [];
  const containers: string[] = [];
  const tags: string[] = [];
  const dirs: string[] = [];
  const images = {} as Record<"root" | "uid" | "named" | "noWorkdir", string>;

  beforeAll(async () => {
    await ensureImagePulled(BASE);
    await ensureNetwork(net);
    const ctx = await mkdtemp(join(tmpdir(), `nd-nextcache-${sfx}-`));
    dirs.push(ctx);
    const dockerfiles = {
      root: `FROM ${BASE}\nWORKDIR /app\nCMD ["sleep","120"]\n`,
      uid: `FROM ${BASE}\nWORKDIR /app\nUSER 1000:1000\nCMD ["sleep","120"]\n`,
      named: `FROM ${BASE}\nRUN adduser -D -u 1234 webapp\nWORKDIR /srv/web\nUSER webapp\nCMD ["sleep","120"]\n`,
      noWorkdir: `FROM ${BASE}\nCMD ["sleep","120"]\n`,
    };
    for (const [key, text] of Object.entries(dockerfiles)) {
      const dir = join(ctx, key);
      await mkdir(dir);
      await writeFile(join(dir, "Dockerfile"), text);
      const tag = `nd-test/nextcache-${sfx}-${key.toLowerCase()}:1`;
      await buildImage({ contextDir: dir, tag, owner: { appId: `app_nc${sfx}` } });
      tags.push(tag);
      images[key as keyof typeof images] = tag;
    }
  }, 180_000);

  afterAll(async () => {
    for (const id of containers) await removeContainer(id, { force: true }).catch(() => undefined);
    for (const v of volumes) await removeVolume(v).catch(() => undefined);
    for (const tag of tags) await removeImage(tag, { force: true }).catch(() => undefined);
    await removeNetwork(net).catch(() => undefined);
    for (const d of dirs) await rm(d, { recursive: true, force: true });
  });

  const newApp = () => {
    const appId = `app_${randomBytes(5).toString("hex")}`;
    volumes.push(nextCacheVolume(appId));
    return appId;
  };
  const start = async (appId: string, image: string, mount: { name: string; path: string }) => {
    const id = await runContainer({ image, name: `nd-test-nc-${randomBytes(4).toString("hex")}`, owner: { appId }, network: net, volumes: [mount] });
    containers.push(id);
    return id;
  };
  /** The exit code of a shell command run in the container, as the container's own user. */
  const exec = async (id: string, cmd: string): Promise<number> => {
    const x = await docker().getContainer(id).exec({ Cmd: ["sh", "-c", cmd], AttachStdout: true, AttachStderr: true });
    const stream = await x.start({});
    await new Promise<void>((resolve) => { stream.on("end", () => resolve()); stream.resume(); });
    return (await x.inspect()).ExitCode ?? -1;
  };
  const notesOf = () => { const notes: string[] = []; return { notes, note: (s: string) => { notes.push(s); } }; };
  const ls = (appId: string, dir: string) => runVolumeHelper({ volume: nextCacheVolume(appId), owner: { appId }, script: `ls -1 /v/${dir} 2>/dev/null | sort; true` }).then((s) => s.split("\n").filter(Boolean));

  it("a root image gets a labelled volume at its working directory, writable, with no chown", async () => {
    const appId = newApp();
    const { notes, note } = notesOf();
    const mount = await prepareNextCache({ appId, image: images.root, note });
    expect(mount).toEqual({ name: nextCacheVolume(appId), path: "/app/.next/cache" });
    expect(notes.join("\n")).not.toMatch(/writable for the app's user/);
    const vol = await docker().getVolume(nextCacheVolume(appId)).inspect();
    expect(vol.Labels).toMatchObject({ "dev.nomad-deploy.managed": "true", "dev.nomad-deploy.app": appId, "dev.nomad-deploy.volume": NEXT_CACHE_KIND });
    expect(await listVolumes(NEXT_CACHE_KIND)).toContainEqual({ name: nextCacheVolume(appId), appId });
    const c = await start(appId, images.root, mount!);
    expect(await exec(c, "mkdir -p /app/.next/cache/fetch-cache && echo one > /app/.next/cache/fetch-cache/a")).toBe(0);
  }, 90_000);

  it("a non-root image gets a volume it can write (the spike's EACCES), made writable once", async () => {
    // Without it: a fresh named volume is root's, and the app's user cannot write there.
    const bare = newApp();
    await ensureVolume(nextCacheVolume(bare), { appId: bare }, NEXT_CACHE_KIND);
    expect(await exec(await start(bare, images.uid, { name: nextCacheVolume(bare), path: "/app/.next/cache" }), "mkdir /app/.next/cache/images")).not.toBe(0);

    const appId = newApp();
    const first = notesOf();
    const mount = await prepareNextCache({ appId, image: images.uid, note: first.note });
    expect(mount?.path).toBe("/app/.next/cache");
    expect(first.notes.join("\n")).toMatch(/made writable for the app's user \(1000:1000\)/);
    const c = await start(appId, images.uid, mount!);
    expect(await exec(c, "mkdir -p /app/.next/cache/images/x && echo one > /app/.next/cache/images/x/y")).toBe(0);

    // The next deploy: the marker in the volume says it was done, so nothing is chowned again.
    const second = notesOf();
    await prepareNextCache({ appId, image: images.uid, note: second.note });
    expect(second.notes.join("\n")).not.toMatch(/made writable/);
    // Another version of the app mounts the same volume and reads what the first wrote.
    const c2 = await start(appId, images.uid, mount!);
    expect(await exec(c2, "grep -q one /app/.next/cache/images/x/y")).toBe(0);
  }, 120_000);

  it("a user known by name is resolved by the image itself, and the working directory is the image's own", async () => {
    const appId = newApp();
    const { notes, note } = notesOf();
    const mount = await prepareNextCache({ appId, image: images.named, note });
    expect(mount).toEqual({ name: nextCacheVolume(appId), path: "/srv/web/.next/cache" });
    expect(await exec(await start(appId, images.named, mount!), "echo hi > /srv/web/.next/cache/f")).toBe(0);
    expect(notes.join("\n")).toMatch(/\(webapp\)/);
  }, 90_000);

  it("an image with no working directory starts without a volume, and says why; so does one that is missing", async () => {
    const appId = newApp();
    const a = notesOf();
    expect(await prepareNextCache({ appId, image: images.noWorkdir, note: a.note })).toBeUndefined();
    expect(a.notes.join("\n")).toMatch(/no working directory/);
    const b = notesOf();
    expect(await prepareNextCache({ appId, image: "nd-test/does-not-exist:1", note: b.note })).toBeUndefined();
    expect(b.notes.join("\n")).toMatch(/starts without it/);
  }, 60_000);

  const fill = (appId: string) => runVolumeHelper({
    volume: nextCacheVolume(appId), owner: { appId },
    script: [
      "mkdir -p /v/images/old /v/images/new /v/fetch-cache",
      "dd if=/dev/zero of=/v/images/old/a bs=1k count=300 2>/dev/null",
      "dd if=/dev/zero of=/v/images/new/a bs=1k count=300 2>/dev/null",
      "dd if=/dev/zero of=/v/fetch-cache/f1 bs=1k count=100 2>/dev/null",
      "touch -d '2020-01-01 00:00:00' /v/images/old /v/fetch-cache/f1",
      "touch -d '2024-01-01 00:00:00' /v/images/new",
    ].join(" && "),
  });

  describe("the cap on a real volume", () => {
    it("does nothing under the cap; over it, clears the oldest image entry first and says so", async () => {
      const appId = newApp();
      await ensureVolume(nextCacheVolume(appId), { appId }, NEXT_CACHE_KIND);
      await fill(appId);
      const quiet = notesOf();
      expect(await enforceNextCacheCap(appId, { capBytes: 10 * 1024 * 1024, note: quiet.note })).toEqual({ overBy: 0, removed: 0 });
      expect(quiet.notes).toEqual([]);
      expect(await ls(appId, "images")).toEqual(["new", "old"]);

      const { notes, note } = notesOf();
      const r = await enforceNextCacheCap(appId, { capBytes: 600 * 1024, note });
      expect(r?.removed).toBe(1);
      expect(await ls(appId, "images")).toEqual(["new"]);
      expect(await ls(appId, "fetch-cache")).toEqual(["f1"]);
      expect(notes).toHaveLength(1);
      expect(notes[0]).toMatch(/over its .* cap\. Cleared the oldest 1 image-cache entry/);

      // Still over: the remaining image entry goes, then the data cache, and the note says what was left.
      const again = notesOf();
      await enforceNextCacheCap(appId, { capBytes: 1024, note: again.note });
      expect(await ls(appId, "images")).toEqual([]);
      expect(await ls(appId, "fetch-cache")).toEqual([]);
      expect(again.notes[0]).toMatch(/1 image-cache entry .* and 1 data-cache entry/);
    }, 120_000);
  });

  describe("the upkeep", () => {
    async function seedAppRow(): Promise<string> {
      const org = await seedOrganisation(t.db);
      const server = await seedServer(t.db, org.id);
      const proj = await seedProject(t.db, org.id);
      const id = newId(idPrefixes.app);
      await t.db.insert(app).values({
        id, organisationId: org.id, projectId: proj.id, serverId: server.id, name: "Web", slug: `web${randomBytes(3).toString("hex")}`, source: { type: "upload" },
        buildSettings: { builder: "auto", rootDirectory: ".", installCommand: null, buildCommand: null, startCommand: null },
      });
      volumes.push(nextCacheVolume(id));
      return id;
    }
    const exists = (appId: string) => docker().getVolume(nextCacheVolume(appId)).inspect().then(() => true, () => false);

    it("removes the volume of an app that no longer exists, keeps and checks the volume of one that does", async () => {
      const alive = await seedAppRow();
      const gone = newApp();
      await ensureVolume(nextCacheVolume(alive), { appId: alive }, NEXT_CACHE_KIND);
      await ensureVolume(nextCacheVolume(gone), { appId: gone }, NEXT_CACHE_KIND);
      await fill(alive);
      const logged: string[] = [];
      const log = { warn: (_o: Record<string, unknown>, msg: string) => { logged.push(msg); }, error: () => undefined };
      const r = await nextCacheUpkeep(t.db, { log, capBytes: 600 * 1024 });
      expect(r.removed).toContain(nextCacheVolume(gone));
      expect(await exists(gone)).toBe(false);
      expect(await exists(alive)).toBe(true);
      expect(await ls(alive, "images")).toEqual(["new"]); // trimmed to the cap
      expect(logged.join("\n")).toMatch(/over its/);
    }, 120_000);

    it("is throttled: the first tick runs, the next ones wait until the interval has passed", async () => {
      let now = 1_000;
      const tick = throttledNextCacheUpkeep(t.db, { everyMs: 1000, now: () => now });
      const orphan = newApp();
      await ensureVolume(nextCacheVolume(orphan), { appId: orphan }, NEXT_CACHE_KIND);
      await tick();
      expect(await exists(orphan)).toBe(false);
      await ensureVolume(nextCacheVolume(orphan), { appId: orphan }, NEXT_CACHE_KIND);
      now += 500;
      await tick();
      expect(await exists(orphan)).toBe(true);
      now += 600;
      await tick();
      expect(await exists(orphan)).toBe(false);
    }, 120_000);
  });
});
