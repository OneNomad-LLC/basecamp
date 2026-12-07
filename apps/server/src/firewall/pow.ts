import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { visitorKey } from "./address.ts";

// The firewall's challenge (task 10.3, Q-27): a short proof-of-work page served by the server, no third party. The server hands out a signed token (bound to the host, good for
// five minutes); the page finds a counter so that SHA-256(token + ":" + counter) starts with POW_BITS zero bits, and posts both to /_basecamp/firewall/verify, which checks the
// work and answers with a signed pass cookie that lasts an hour. A client that does not run the page's script gets the page and nothing more.
// shortcut: a solved token can be turned in again (for a new pass) until it expires, five minutes; the verify route is rate limited per address. Upgrade to one-use tokens if that is abused.

/** About 130,000 hashes on average: under a second on a phone's browser, and a real cost per pass for a script that asks for thousands. */
export const POW_BITS = 17;
export const PASS_COOKIE = "__camp_fw_pass";
export const VERIFY_PATH = "/_basecamp/firewall/verify";
const TOKEN_TTL_MS = 5 * 60_000;
const PASS_TTL_MS = 3_600_000;

const mac = (secret: string, text: string): string => createHmac("sha256", secret).update(text).digest("hex");
const same = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Whether the first `bits` bits of the hash are zero. */
export function hasLeadingZeroBits(hash: Uint8Array, bits: number): boolean {
  const whole = bits >> 3;
  for (let i = 0; i < whole; i++) if (hash[i] !== 0) return false;
  const rest = bits & 7;
  return rest === 0 || (hash[whole]! >> (8 - rest)) === 0;
}

/** A token for a visitor of this host to solve. */
export function issueChallenge(secret: string, host: string, now: number): string {
  const payload = Buffer.from(JSON.stringify({ h: host, e: now + TOKEN_TTL_MS, n: randomBytes(8).toString("hex") })).toString("base64url");
  return `${payload}.${mac(secret, `challenge|${payload}`)}`;
}

/** Whether the token is ours, for this host and not too old, and the counter is a solution. */
export function verifySolution(secret: string, s: { token?: unknown; counter?: unknown }, host: string, now: number): boolean {
  if (typeof s.token !== "string" || typeof s.counter !== "string" || !/^\d{1,12}$/.test(s.counter) || s.token.length > 400) return false;
  const dot = s.token.indexOf(".");
  if (dot < 1) return false;
  const payload = s.token.slice(0, dot);
  if (!same(s.token.slice(dot + 1), mac(secret, `challenge|${payload}`))) return false;
  let claims: { h?: unknown; e?: unknown };
  try { claims = JSON.parse(Buffer.from(payload, "base64url").toString()) as { h?: unknown; e?: unknown }; } catch { return false; }
  if (claims.h !== host || typeof claims.e !== "number" || claims.e <= now) return false;
  return hasLeadingZeroBits(createHash("sha256").update(`${s.token}:${s.counter}`).digest(), POW_BITS);
}

/** The cookie a visitor gets for passing: signed, for one project, with its end time. */
export function issuePass(secret: string, projectId: string, now: number, clientIp: string): { value: string; expiresAt: number } {
  const expiresAt = now + PASS_TTL_MS;
  return { value: `${expiresAt}.${mac(secret, `pass|${projectId}|${expiresAt}|${visitorKey(clientIp)}`)}`, expiresAt };
}

export function checkPass(secret: string, projectId: string, value: string | undefined, now: number, clientIp: string): boolean {
  if (!value) return false;
  const m = /^(\d{10,16})\.([0-9a-f]{64})$/.exec(value);
  return !!m && Number(m[1]) > now && same(m[2]!, mac(secret, `pass|${projectId}|${m[1]}|${visitorKey(clientIp)}`));
}

const K = "0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,"
  + "0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,"
  + "0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,"
  + "0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2";

/**
 * The page's solver, as plain JavaScript (the page runs this exact text, and the tests load it from here). A synchronous SHA-256 rather than `crypto.subtle`, which is
 * asynchronous (slow in a loop) and only exists on secure pages; an app served over plain HTTP must pass too. `bcSolve` tries `count` counters from `from` and answers the
 * first that works, or -1. `bits` is at most 32.
 */
export const solverSource = `
var BC_K = new Uint32Array([${K}]);
function bcSha256(bytes) {
  var len = bytes.length, total = ((len + 9 + 63) >> 6) << 6;
  var buf = new Uint8Array(total); buf.set(bytes); buf[len] = 0x80;
  var dv = new DataView(buf.buffer);
  dv.setUint32(total - 8, Math.floor(len / 536870912)); dv.setUint32(total - 4, (len << 3) >>> 0);
  var h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  var w = new Uint32Array(64);
  for (var off = 0; off < total; off += 64) {
    var i, x, y, s0, s1;
    for (i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
    for (i = 16; i < 64; i++) {
      x = w[i - 15]; y = w[i - 2];
      s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    var a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], k = h[7];
    for (i = 0; i < 64; i++) {
      var t1 = (k + (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) + ((e & f) ^ (~e & g)) + BC_K[i] + w[i]) | 0;
      var t2 = ((((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      k = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += k;
  }
  return h;
}
function bcSolve(token, bits, from, count) {
  for (var n = from; n < from + count; n++) {
    var text = token + ":" + n, bytes = new Uint8Array(text.length);
    for (var i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
    var h = bcSha256(bytes);
    if (bits === 0 || (h[0] >>> (32 - bits)) === 0) return n;
  }
  return -1;
}
`;

const escapeAttr = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const driver = `
(function () {
  var box = document.getElementById("c"), msg = document.getElementById("m");
  var token = box.getAttribute("data-token"), bits = Number(box.getAttribute("data-bits")), next = 0;
  function fail(text) { msg.textContent = text; box.className = "failed"; }
  function step() {
    var n = bcSolve(token, bits, next, 20000);
    if (n < 0) { next += 20000; setTimeout(step, 0); return; }
    msg.textContent = "Almost there.";
    fetch("${VERIFY_PATH}", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: token, counter: String(n) }), credentials: "same-origin" })
      .then(function (r) { if (r.ok) location.reload(); else if (r.status === 429) fail("Too many tries. Wait a minute and reload."); else fail("The check did not pass. Reload the page to try again."); })
      .catch(function () { fail("The check could not be sent. Reload the page to try again."); });
  }
  setTimeout(step, 30);
})();`;

/** The page a visitor who has not passed is shown (status 403, never cached). */
export function challengePage(token: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Checking your browser</title>
<style>body{font:16px/1.5 system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:#fafafa;color:#222}main{max-width:26rem;padding:2rem;text-align:center}h1{font-size:1.25rem;margin:0 0 .5rem}p{margin:.25rem 0;color:#555}.failed p{color:#b00020}</style>
</head><body><main><div id="c" data-token="${escapeAttr(token)}" data-bits="${POW_BITS}">
<h1>Checking your browser</h1><p id="m">This takes a moment. You will be sent on automatically.</p>
<noscript><p>This check needs JavaScript. Turn it on for this site and reload.</p></noscript>
</div></main>
<script>${solverSource}${driver}</script>
</body></html>`;
}
