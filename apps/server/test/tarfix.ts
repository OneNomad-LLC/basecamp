import { gzipSync } from "node:zlib";

// Hand-built tar archives, so tests can make entries the `tar` package would refuse to write.
export interface RawEntry {
  path: string;
  /** "0" file, "5" dir, "2" symlink, "1" hard link, "3" char device, "6" FIFO. */
  type?: string;
  body?: string;
  linkpath?: string;
  mode?: number;
}

const field = (s: string, n: number) => { const b = Buffer.alloc(n); b.write(s, "utf8"); return b; };
const octal = (v: number, n: number) => field(v.toString(8).padStart(n - 1, "0"), n);

export function rawTar(items: RawEntry[], opts: { gzip?: boolean } = {}): Buffer {
  const blocks: Buffer[] = [];
  for (const it of items) {
    const body = Buffer.from(it.body ?? "");
    const h = Buffer.alloc(512);
    field(it.path, 100).copy(h, 0);
    octal(it.mode ?? 0o644, 8).copy(h, 100);
    octal(0, 8).copy(h, 108);
    octal(0, 8).copy(h, 116);
    octal(body.length, 12).copy(h, 124);
    octal(0, 12).copy(h, 136);
    h.fill(" ", 148, 156);
    h.write(it.type ?? "0", 156);
    field(it.linkpath ?? "", 100).copy(h, 157);
    h.write("ustar\u000000", 257, "latin1");
    const sum = h.reduce((a, b) => a + b, 0);
    h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "latin1");
    blocks.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  const tar = Buffer.concat(blocks);
  return opts.gzip === false ? tar : gzipSync(tar);
}
