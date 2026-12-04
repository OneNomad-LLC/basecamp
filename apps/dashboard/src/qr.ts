// A small QR code encoder, so the two-factor secret can be drawn in the browser with nothing sent anywhere and no dependency.
// Byte mode, error correction level M, versions 1 to 10 (up to 213 bytes: an otpauth address is about 100). Longer text returns null
// and the screen shows the secret as text instead. Written from ISO/IEC 18004; the structure follows the layout described there.

const EC_PER_BLOCK = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26]; // level M, by version
const BLOCKS = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5];
export const MAX_VERSION = 10;

const sizeOf = (v: number) => v * 4 + 17;

/** All codewords (data and error correction) a version holds. */
export function totalCodewords(v: number): number {
  let modules = (16 * v + 128) * v + 64;
  if (v >= 2) {
    const n = Math.floor(v / 7) + 2;
    modules -= (25 * n - 10) * n - 55;
    if (v >= 7) modules -= 36;
  }
  return Math.floor(modules / 8);
}
export const dataCodewords = (v: number): number => totalCodewords(v) - EC_PER_BLOCK[v]! * BLOCKS[v]!;

// Reed-Solomon over GF(256) with the QR polynomial 0x11D.
function gfMul(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) { z = (z << 1) ^ ((z >>> 7) * 0x11d); z ^= ((y >>> i) & 1) * x; }
  return z;
}
function divisorOf(degree: number): number[] {
  const result = new Array<number>(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      result[j] = gfMul(result[j]!, root);
      if (j + 1 < degree) result[j]! ^= result[j + 1]!;
    }
    root = gfMul(root, 2);
  }
  return result;
}
/** The error correction codewords of `data`. */
export function rsRemainder(data: readonly number[], degree: number): number[] {
  const divisor = divisorOf(degree);
  const result = new Array<number>(degree).fill(0);
  for (const b of data) {
    const factor = b ^ result.shift()!;
    result.push(0);
    divisor.forEach((coef, i) => { result[i]! ^= gfMul(coef, factor); });
  }
  return result;
}

const bitAt = (x: number, i: number) => ((x >>> i) & 1) !== 0;

/** The 15 format bits for level M and a mask (BCH code, then XOR 0x5412). */
export function formatBits(mask: number): number {
  const data = (0 << 3) | mask; // level M is 00
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}
/** The 18 version bits (BCH code), for versions 7 and up. */
export function versionBits(v: number): number {
  let rem = v;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  return (v << 12) | rem;
}

function alignmentPositions(v: number): number[] {
  if (v === 1) return [];
  const n = Math.floor(v / 7) + 2;
  const step = Math.ceil((v * 4 + 4) / (n * 2 - 2)) * 2;
  const result = [6];
  for (let pos = sizeOf(v) - 7; result.length < n; pos -= step) result.splice(1, 0, pos);
  return result;
}

export interface Grid { size: number; dark: boolean[][]; fixed: boolean[][] }

/** The fixed parts of a symbol (finders, timing, alignment, version, and format with mask 0 as a placeholder). */
export function functionPatterns(v: number): Grid {
  const size = sizeOf(v);
  const dark = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const fixed = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const set = (x: number, y: number, d: boolean) => { dark[y]![x] = d; fixed[y]![x] = true; };
  for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]] as const) {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const x = cx + dx, y = cy + dy;
      const dist = Math.max(Math.abs(dx), Math.abs(dy));
      if (x >= 0 && x < size && y >= 0 && y < size) set(x, y, dist !== 2 && dist !== 4);
    }
  }
  const pos = alignmentPositions(v);
  pos.forEach((cy, i) => pos.forEach((cx, j) => {
    if ((i === 0 && j === 0) || (i === 0 && j === pos.length - 1) || (i === pos.length - 1 && j === 0)) return; // under a finder
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }));
  drawFormat(set, size, 0);
  if (v >= 7) {
    const bits = versionBits(v);
    for (let i = 0; i < 18; i++) {
      const a = size - 11 + (i % 3), b = Math.floor(i / 3);
      set(a, b, bitAt(bits, i));
      set(b, a, bitAt(bits, i));
    }
  }
  return { size, dark, fixed };
}

function drawFormat(set: (x: number, y: number, d: boolean) => void, size: number, mask: number) {
  const bits = formatBits(mask);
  for (let i = 0; i <= 5; i++) set(8, i, bitAt(bits, i));
  set(8, 7, bitAt(bits, 6));
  set(8, 8, bitAt(bits, 7));
  set(7, 8, bitAt(bits, 8));
  for (let i = 9; i < 15; i++) set(14 - i, 8, bitAt(bits, i));
  for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bitAt(bits, i));
  for (let i = 8; i < 15; i++) set(8, size - 15 + i, bitAt(bits, i));
  set(8, size - 8, true); // the one dark module
}

const maskFns: ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];
export const maskAt = (mask: number, x: number, y: number): boolean => maskFns[mask]!(x, y);

/** The codewords in the order they are laid out: the blocks' data interleaved, then their error correction interleaved. */
export function interleave(data: readonly number[], v: number): number[] {
  const nBlocks = BLOCKS[v]!, eccLen = EC_PER_BLOCK[v]!, raw = totalCodewords(v);
  const nShort = nBlocks - (raw % nBlocks), shortLen = Math.floor(raw / nBlocks);
  const blocks: number[][] = [];
  let k = 0;
  for (let i = 0; i < nBlocks; i++) {
    const dat = data.slice(k, k + shortLen - eccLen + (i < nShort ? 0 : 1));
    k += dat.length;
    const ecc = rsRemainder(dat, eccLen);
    if (i < nShort) dat.push(0); // a short block has no byte in the last data position
    blocks.push(dat.concat(ecc));
  }
  const out: number[] = [];
  for (let i = 0; i < blocks[0]!.length; i++) blocks.forEach((b, j) => { if (i !== shortLen - eccLen || j >= nShort) out.push(b[i]!); });
  return out;
}

/** The cells of a symbol in the order codewords fill them: two columns at a time, from the right, up then down. */
export function* dataCells(size: number, fixed: boolean[][]): Generator<[number, number]> {
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const y = ((right + 1) & 2) === 0 ? size - 1 - vert : vert;
        if (!fixed[y]![x]) yield [x, y];
      }
    }
  }
}

function penalty(dark: boolean[][]): number {
  const n = dark.length;
  let score = 0;
  const line = (get: (i: number) => boolean) => {
    let run = 1;
    for (let i = 1; i < n; i++) {
      if (get(i) === get(i - 1)) { run++; if (run === 5) score += 3; else if (run > 5) score++; } else run = 1;
    }
    let bits = 0;
    for (let i = 0; i < n; i++) { // dark-light-dark-dark-dark-light-dark with 4 light modules on a side, as a finder looks
      bits = ((bits << 1) | (get(i) ? 1 : 0)) & 0x7ff;
      if (i >= 10 && (bits === 0b10111010000 || bits === 0b00001011101)) score += 40;
    }
  };
  for (let i = 0; i < n; i++) { line((j) => dark[i]![j]!); line((j) => dark[j]![i]!); }
  for (let y = 0; y < n - 1; y++) for (let x = 0; x < n - 1; x++) {
    const c = dark[y]![x];
    if (c === dark[y]![x + 1] && c === dark[y + 1]![x] && c === dark[y + 1]![x + 1]) score += 3;
  }
  const total = n * n;
  const count = dark.reduce((a, row) => a + row.filter(Boolean).length, 0);
  score += (Math.ceil(Math.abs(count * 20 - total * 10) / total) - 1) * 10;
  return score;
}

/** The QR code for `text` as rows of dark (true) and light (false) modules, without the quiet zone, or null when it does not fit. */
export function qrMatrix(text: string): boolean[][] | null {
  const bytes = [...new TextEncoder().encode(text)];
  let v = 1;
  while (v <= MAX_VERSION && 4 + (v < 10 ? 8 : 16) + bytes.length * 8 > dataCodewords(v) * 8) v++;
  if (v > MAX_VERSION) return null;

  const bits: number[] = [];
  const put = (value: number, n: number) => { for (let i = n - 1; i >= 0; i--) bits.push((value >>> i) & 1); };
  put(0b0100, 4); // byte mode
  put(bytes.length, v < 10 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  const capacity = dataCodewords(v) * 8;
  put(0, Math.min(4, capacity - bits.length));
  while (bits.length % 8) bits.push(0);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(""), 2));
  for (let pad = 0xec; data.length < dataCodewords(v); pad ^= 0xec ^ 0x11) data.push(pad);

  const codewords = interleave(data, v);
  const { size, dark, fixed } = functionPatterns(v);
  let i = 0;
  for (const [x, y] of dataCells(size, fixed)) {
    dark[y]![x] = i < codewords.length * 8 ? bitAt(codewords[i >>> 3]!, 7 - (i & 7)) : false;
    i++;
  }

  let best = { mask: 0, score: Infinity };
  const masked = (mask: number) => dark.map((row, y) => row.map((d, x) => (fixed[y]![x] ? d : d !== maskAt(mask, x, y))));
  for (let mask = 0; mask < 8; mask++) {
    const trial = masked(mask);
    drawFormat((x, y, d) => { trial[y]![x] = d; }, size, mask);
    const score = penalty(trial);
    if (score < best.score) best = { mask, score };
  }
  const out = masked(best.mask);
  drawFormat((x, y, d) => { out[y]![x] = d; }, size, best.mask);
  return out;
}

/** The symbol as an SVG path (one square per dark module) with a quiet zone of 4 modules, for `viewBox="0 0 size size"`. */
export function qrSvg(text: string): { size: number; path: string } | null {
  const m = qrMatrix(text);
  if (!m) return null;
  const border = 4;
  let path = "";
  m.forEach((row, y) => row.forEach((d, x) => { if (d) path += `M${x + border},${y + border}h1v1h-1z`; }));
  return { size: m.length + border * 2, path };
}
