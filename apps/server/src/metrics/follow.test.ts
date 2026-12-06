import { appendFileSync, mkdtempSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { readNext, type Position } from "./follow.ts";

const dirs: string[] = [];
const dir = (): string => { const d = mkdtempSync(join(tmpdir(), "nd-follow-")); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const texts = (c: { lines: { text: string }[] }) => c.lines.map((l) => l.text);

describe("following a log file that Caddy rotates", () => {
  it("reads what was added since the last position, and leaves a half-written line until its end arrives", async () => {
    const file = join(dir(), "access.log");
    writeFileSync(file, "one\ntwo\nthr");
    let c = await readNext(file, null, 1024);
    expect(texts(c)).toEqual(["one", "two"]);
    expect(c.lines.map((l) => l.offset)).toEqual([0, 4]);
    appendFileSync(file, "ee\nfour\n");
    c = await readNext(file, c.position, 1024);
    expect(texts(c)).toEqual(["three", "four"]);
    c = await readNext(file, c.position, 1024);
    expect(c.lines).toEqual([]);
  });

  it("is quiet while the file is not there yet, and starts at the top of it when it appears", async () => {
    const file = join(dir(), "access.log");
    const c = await readNext(file, null, 1024);
    expect(c.lines).toEqual([]);
    writeFileSync(file, "a\n");
    expect(texts(await readNext(file, c.position, 1024))).toEqual(["a"]);
  });

  it("reads the end of a rotated file before the new one, and says when it moved on", async () => {
    const d = dir();
    const file = join(d, "access.log");
    writeFileSync(file, "a\nb\n");
    let c = await readNext(file, null, 1024);
    appendFileSync(file, "c\n"); // written just before the rotation
    renameSync(file, join(d, "access-2026-12-04T10-00-00.000.log"));
    writeFileSync(file, "d\ne\n");
    const seen: string[] = [];
    const switches: boolean[] = [];
    for (let i = 0; i < 4; i++) { c = await readNext(file, c.position, 1024); seen.push(...texts(c)); switches.push(c.switched); }
    expect(seen).toEqual(["c", "d", "e"]);
    expect(switches).toEqual([false, true, false, false]);
  });

  it("starts the new file from its top when the old one is already gone, and when the file was truncated", async () => {
    const d = dir();
    const file = join(d, "access.log");
    writeFileSync(file, "a\nb\n");
    const first = await readNext(file, null, 1024);
    rmSync(file);
    writeFileSync(file, "xxxx\n");
    const moved = await readNext(file, first.position, 1024);
    expect(texts(moved)).toEqual(["xxxx"]);
    expect(moved.switched).toBe(true);
    truncateSync(file, 0);
    appendFileSync(file, "y\n");
    expect(texts(await readNext(file, moved.position, 1024))).toEqual(["y"]);
  });

  it("tells a new file from a deleted one that had its inode (Linux reuses them) by the birth time, and reads on from a position stored as the inode alone", async () => {
    const file = join(dir(), "access.log");
    writeFileSync(file, "aa\nbbbb\n");
    const ino = String(statSync(file, { bigint: true }).ino);
    const reused = await readNext(file, { inode: `${ino}:1`, offset: 3 }, 1024); // the same inode, born at another time
    expect(texts(reused)).toEqual(["aa", "bbbb"]);
    expect(reused.switched).toBe(true);
    const before = await readNext(file, { inode: ino, offset: 3 }, 1024); // what the server stored before the birth time was part of it
    expect(texts(before)).toEqual(["bbbb"]);
    expect(before.switched).toBe(false);
    expect(before.position.inode).toBe(reused.position.inode);
  });

  it("works through a file in chunks, and moves on past a line that is longer than a chunk", async () => {
    const file = join(dir(), "access.log");
    writeFileSync(file, `${"a".repeat(30)}\nb\nc\n`);
    let pos: Position | null = null;
    const seen: string[] = [];
    for (let i = 0; i < 6; i++) { const c = await readNext(file, pos, 8); pos = c.position; seen.push(...texts(c)); }
    expect(seen.slice(-2)).toEqual(["b", "c"]); // the rest of the long line may show up as a line of its own: it is not JSON, so it is dropped
  });
});
