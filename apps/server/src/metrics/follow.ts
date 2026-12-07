import { open, readdir, stat } from "node:fs/promises";
import type { BigIntStats } from "node:fs";
import { basename, dirname, extname, join } from "node:path";

// Following Caddy's access log, which Caddy rotates itself (roll_size_mb: when the file is full it is renamed `access-<time>.log` and a new access.log starts).
// A position is the file's inode and a byte offset. The inode tells a rotation from a file that merely grew: the file that was access.log keeps its inode under
// its new name, so its last lines can still be read before moving on to the new one. The "inode" is the inode and the birth time: Linux can give a new file the
// inode of one just deleted, and the birth time tells them apart (it is 0 where the filesystem keeps none, which leaves the inode alone).

export interface Position { inode: string; offset: number }

const fileId = (st: BigIntStats) => `${st.ino}:${st.birthtimeNs}`;
/** A position stored before the birth time was part of the id holds the inode alone, and still names its file. */
const sameFile = (stored: string, id: string) => stored === id || (!stored.includes(":") && stored === id.split(":")[0]);
export interface Chunk {
  lines: { text: string; offset: number }[];
  /** Where reading stands after these lines. */
  position: Position;
  /** True when this read moved from a rotated file to the current one: nothing of the old file is open any more. */
  switched: boolean;
}

/** One read of at most `maxBytes`. An absent file (Caddy has not written yet) gives no lines and the same position. */
export async function readNext(file: string, from: Position | null, maxBytes: number): Promise<Chunk> {
  let st;
  try { st = await stat(file, { bigint: true }); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { lines: [], position: from ?? { inode: "", offset: 0 }, switched: false };
    throw e;
  }
  const inode = fileId(st);
  let at = from ?? { inode, offset: 0 };
  let switched = false;
  if (!sameFile(at.inode, inode)) {
    // The file we were reading was rotated away: finish it, then start the new one.
    const old = await findByInode(file, at.inode);
    if (old) {
      const r = await readFrom(old, at.offset, maxBytes);
      if (r.lines.length > 0) return { lines: r.lines, position: { inode: at.inode, offset: r.end }, switched: false };
    }
    at = { inode, offset: 0 };
    switched = true;
  } else if (Number(st.size) < at.offset) {
    at = { inode, offset: 0 }; // truncated: start again
  }
  const r = await readFrom(file, at.offset, maxBytes);
  return { lines: r.lines, position: { inode, offset: r.end }, switched };
}

async function readFrom(path: string, offset: number, maxBytes: number): Promise<{ lines: { text: string; offset: number }[]; end: number }> {
  const f = await open(path, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await f.read(buf, 0, maxBytes, offset);
    const lines: { text: string; offset: number }[] = [];
    let start = 0;
    for (;;) {
      const nl = buf.indexOf(10, start);
      if (nl === -1 || nl >= bytesRead) break;
      if (nl > start) lines.push({ text: buf.toString("utf8", start, nl), offset: offset + start });
      start = nl + 1;
    }
    // A chunk with no line end at all that fills the buffer is one line longer than we read: skip it, or the file would never move on.
    if (start === 0 && bytesRead === maxBytes) start = bytesRead;
    return { lines, end: offset + start };
  } finally {
    await f.close();
  }
}

/** The rotated copy of `file` that has this inode, if it is still there (Caddy keeps a few). */
async function findByInode(file: string, inode: string): Promise<string | null> {
  const dir = dirname(file);
  const ext = extname(file);
  const stem = basename(file, ext);
  let names: string[];
  try { names = await readdir(dir); } catch { return null; }
  for (const n of names) {
    if (n === basename(file) || !n.startsWith(`${stem}-`) || !n.endsWith(ext)) continue;
    try { if (sameFile(inode, fileId(await stat(join(dir, n), { bigint: true })))) return join(dir, n); } catch { /* gone meanwhile */ }
  }
  return null;
}
