// Subnets for the per-project app networks: pure arithmetic, no Docker. `project-networks.ts` feeds it what Docker already uses.

export const DEFAULT_PROJECT_NETWORK_POOL = "10.201.0.0/16";
/** Each project network is a /24: 253 containers, far more than a project's apps need. */
export const PROJECT_SUBNET_PREFIX = 24;

interface Range { start: number; end: number }

/** An IPv4 CIDR as its first and last address. Throws on anything else (IPv6 included: the pool is IPv4). */
export function parseCidr(cidr: string): Range & { prefix: number } {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(cidr.trim());
  const octets = m ? [m[1], m[2], m[3], m[4]].map(Number) : [];
  const prefix = m ? Number(m[5]) : -1;
  if (!m || octets.some((o) => o > 255) || prefix > 32) throw new Error(`"${cidr}" is not an IPv4 range such as 10.201.0.0/16.`);
  const addr = octets.reduce((n, o) => n * 256 + o, 0);
  const size = 2 ** (32 - prefix);
  const start = Math.floor(addr / size) * size;
  return { start, end: start + size - 1, prefix };
}

const text = (n: number): string => [n / 2 ** 24, (n / 2 ** 16) % 256, (n / 256) % 256, n % 256].map((o) => Math.floor(o)).join(".");

/** Checks a pool setting: an IPv4 range that holds at least one project subnet. Returns it as written. */
export function checkPool(pool: string): string {
  if (parseCidr(pool).prefix > PROJECT_SUBNET_PREFIX) throw new Error(`"${pool}" is too small: it must be /${PROJECT_SUBNET_PREFIX} or larger, such as 10.201.0.0/16.`);
  return pool.trim();
}

/** FNV-1a: a stable spread of project ids over the pool, so a project asks for the same subnet every time and two projects rarely ask for the same one. */
function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h;
}

/**
 * The /24 a project's network gets: the pool's slot that `seed` (the project id) hashes to, or the next one after it that overlaps none of `taken`
 * (every subnet any Docker network uses). Undefined when the pool is full. Deterministic for the same pool, seed and taken set.
 */
export function allocateSubnet(pool: string, taken: readonly string[], seed: string): string | undefined {
  const p = parseCidr(checkPool(pool));
  const used = taken.flatMap((t) => { try { return [parseCidr(t)]; } catch { return []; } }); // an IPv6 network is not in the way
  const slots = 2 ** (PROJECT_SUBNET_PREFIX - p.prefix);
  const first = hash(seed) % slots;
  for (let i = 0; i < slots; i++) {
    const start = p.start + ((first + i) % slots) * 2 ** (32 - PROJECT_SUBNET_PREFIX);
    const end = start + 2 ** (32 - PROJECT_SUBNET_PREFIX) - 1;
    if (!used.some((u) => u.start <= end && start <= u.end)) return `${text(start)}/${PROJECT_SUBNET_PREFIX}`;
  }
  return undefined;
}
