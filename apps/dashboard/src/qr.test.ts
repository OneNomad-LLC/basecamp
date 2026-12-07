import { describe, expect, it } from "vitest";
import { dataCells, dataCodewords, formatBits, functionPatterns, maskAt, MAX_VERSION, qrMatrix, qrSvg, rsRemainder, totalCodewords, versionBits } from "./qr.ts";

// There is no scanner here, so the encoder is checked against values from the QR standard and tutorials (error correction,
// format and version bits, capacities) and then read back by a decoder written in this file from the standard's rules: the reader
// finds the mask in the format bits, undoes it, walks the cells, un-interleaves the blocks, checks each block's error correction
// codewords and parses byte mode. A wrong layout, mask or interleave fails that read.

describe("tables", () => {
  it("has the standard codeword counts and level M data capacities", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(totalCodewords)).toEqual([26, 44, 70, 100, 134, 172, 196, 242, 292, 346]);
    expect([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(dataCodewords)).toEqual([16, 28, 44, 64, 86, 108, 124, 154, 182, 216]);
  });

  it("makes the format bits of the standard's table for level M, masks 0 to 7", () => {
    const table = ["101010000010010", "101000100100101", "101111001111100", "101101101001011", "100010111111001", "100000011001110", "100111110010111", "100101010100000"];
    table.forEach((bits, mask) => expect(formatBits(mask).toString(2).padStart(15, "0"), `mask ${mask}`).toBe(bits));
  });

  it("makes the version bits of the standard's table for versions 7 to 10", () => {
    const table: Record<number, string> = { 7: "000111110010010100", 8: "001000010110111100", 9: "001001101010011001", 10: "001010010011010011" };
    for (const [v, bits] of Object.entries(table)) expect(versionBits(Number(v)).toString(2).padStart(18, "0")).toBe(bits);
  });

  it("makes the error correction codewords of the well-known HELLO WORLD 1-M example", () => {
    const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
    expect(rsRemainder(data, 10)).toEqual([196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
  });
});

/** Reads a symbol back to text, or throws what is wrong with it. */
function decode(m: boolean[][]): string {
  const size = m.length;
  const v = (size - 17) / 4;
  expect(Number.isInteger(v) && v >= 1 && v <= MAX_VERSION, `size ${size}`).toBe(true);
  const at = (x: number, y: number) => m[y]![x]!;
  // Format bits, from the copy around the top-left finder.
  const read: [number, number][] = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]];
  const bits = read.reduce((acc, [x, y], i) => acc | ((at(x, y) ? 1 : 0) << i), 0);
  const mask = [0, 1, 2, 3, 4, 5, 6, 7].find((k) => formatBits(k) === bits);
  expect(mask, "format bits name a mask").toBeDefined();
  // The second copy says the same.
  const second = Array.from({ length: 15 }, (_, i) => (i < 8 ? at(size - 1 - i, 8) : at(8, size - 15 + i))).reduce((acc, d, i) => acc | ((d ? 1 : 0) << i), 0);
  expect(second).toBe(bits);

  const { fixed } = functionPatterns(v);
  const stream: number[] = [];
  for (const [x, y] of dataCells(size, fixed)) stream.push(at(x, y) !== maskAt(mask!, x, y) ? 1 : 0);
  const raw = totalCodewords(v);
  const codewords = Array.from({ length: raw }, (_, i) => parseInt(stream.slice(i * 8, i * 8 + 8).join(""), 2));

  const nBlocks = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5][v]!, eccLen = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26][v]!;
  const nShort = nBlocks - (raw % nBlocks), shortLen = Math.floor(raw / nBlocks);
  const blocks: number[][] = Array.from({ length: nBlocks }, () => new Array<number>(shortLen + 1).fill(-1));
  let k = 0;
  for (let i = 0; i <= shortLen; i++) {
    for (let j = 0; j < nBlocks; j++) {
      if (i !== shortLen - eccLen || j >= nShort) blocks[j]![i] = codewords[k++]!; // short blocks have no data byte at that position
    }
  }
  expect(k).toBe(raw);
  blocks.forEach((b, j) => { if (j < nShort) b.splice(shortLen - eccLen, 1); });
  const data: number[] = [];
  for (const b of blocks) {
    const d = b.slice(0, b.length - eccLen), e = b.slice(b.length - eccLen);
    expect(rsRemainder(d, eccLen), "block error correction").toEqual(e);
    data.push(...d);
  }
  const text = data.map((c) => c.toString(2).padStart(8, "0")).join("");
  expect(text.slice(0, 4)).toBe("0100");
  const countBits = v < 10 ? 8 : 16;
  const n = parseInt(text.slice(4, 4 + countBits), 2);
  const body = Array.from({ length: n }, (_, i) => parseInt(text.slice(4 + countBits + i * 8, 4 + countBits + i * 8 + 8), 2));
  return new TextDecoder().decode(Uint8Array.from(body));
}

describe("qrMatrix", () => {
  const uri = "otpauth://totp/Nomad%20Basecamp:person%40example.test?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=Nomad%20Basecamp";

  it("reads back as the text it was made from, from version 1 to 10", () => {
    const samples = ["a", "HELLO WORLD", uri, "x".repeat(60), "é€ unicode", "y".repeat(130), "z".repeat(180), "w".repeat(213)];
    const versions = new Set<number>();
    for (const s of samples) {
      const m = qrMatrix(s)!;
      expect(m, s.slice(0, 12)).not.toBeNull();
      versions.add((m.length - 17) / 4);
      expect(decode(m)).toBe(s);
    }
    expect([...versions].sort((a, b) => a - b).slice(-1)[0]).toBe(10); // the largest sample needs the largest version
    expect(versions.size).toBeGreaterThan(5);
  });

  it("has the three finder patterns, the timing lines and the dark module", () => {
    const m = qrMatrix(uri)!;
    const n = m.length;
    for (const [ox, oy] of [[0, 0], [n - 7, 0], [0, n - 7]] as const) {
      for (let y = 0; y < 7; y++) for (let x = 0; x < 7; x++) {
        const ring = Math.max(Math.abs(x - 3), Math.abs(y - 3));
        expect(m[oy + y]![ox + x], `${ox},${oy} ${x},${y}`).toBe(ring !== 2);
      }
    }
    for (let i = 8; i < n - 8; i++) { expect(m[6]![i]).toBe(i % 2 === 0); expect(m[i]![6]).toBe(i % 2 === 0); }
    expect(m[n - 8]![8]).toBe(true);
  });

  it("gives null for text that does not fit, and the same symbol every time", () => {
    expect(qrMatrix("q".repeat(214))).toBeNull();
    expect(qrMatrix(uri)).toEqual(qrMatrix(uri));
  });

  it("draws an SVG path with a quiet zone of 4", () => {
    const svg = qrSvg("hi")!;
    expect(svg.size).toBe(21 + 8);
    expect(svg.path.startsWith("M4,4h1v1h-1z")).toBe(true); // the top-left finder's first module
    expect(qrSvg("q".repeat(214))).toBeNull();
  });
});
