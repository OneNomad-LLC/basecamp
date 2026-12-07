import { brand } from "@onenomad/schema/brand";
import { dnsRecordTypes } from "@onenomad/schema/entities/dns";
import { caaParts, noDot, relative, srvParts, type DnsRecord } from "./adapter.ts";

// A BIND zone file read into records (task 12.4): what Vercel, Cloudflare and most hosts export. Pure: text in, records, skipped lines and bad lines out.
// Names come out as the 12.2 model has them (relative to the zone, `@` for the apex, hostnames without a trailing dot). Whether a value is valid is
// dns/validate.ts's to say; this only reads the format. `zoneFileOf` writes records back out in the same format, so its output parses to the same records.
// shortcut: $INCLUDE and $GENERATE are refused as bad lines, not expanded; add them when a real export needs them.

export interface ParsedRecord { line: number; name: string; type: string; value: string; ttl: number | null; priority: number | null }
export interface SkippedLine { line: number; text: string; why: string }
export interface BadLine { line: number; message: string }
export interface ParsedZone { records: ParsedRecord[]; skipped: SkippedLine[]; bad: BadLine[] }

interface Token { text: string; quoted: boolean }
interface Entry { line: number; blankOwner: boolean; tokens: Token[] }

const units: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 };
/** `3600`, `1h`, `1h30m`: a TTL in seconds, or null when the text is not one. */
export function ttlOf(text: string): number | null {
  if (text.length > 32) return null; // no TTL is this long, and the pattern below takes hours on a long run of digits that ends in a wrong letter
  if (!/^(\d+[smhdw]?)+$/i.test(text)) return null;
  let total = 0;
  for (const [, n, u] of text.matchAll(/(\d+)([smhdw]?)/gi)) total += Number(n) * (units[u!.toLowerCase()] ?? 1);
  return total;
}

/** The text cut into entries: comments gone, parentheses joined across lines, quoted strings kept whole. */
function entries(text: string, bad: BadLine[]): Entry[] {
  const out: Entry[] = [];
  let open: Entry | null = null;
  let depth = 0;
  text.split(/\r\n|\r|\n/).forEach((raw, i) => {
    const line = i + 1;
    const tokens: Token[] = [];
    let p = 0;
    let broken = false;
    while (p < raw.length) {
      const c = raw[p]!;
      if (c === ";") break;
      if (c === " " || c === "\t") { p++; continue; }
      if (c === "(") { depth++; p++; continue; }
      if (c === ")") { depth--; p++; continue; }
      if (c === '"') {
        let s = "";
        p++;
        while (p < raw.length && raw[p] !== '"') {
          if (raw[p] === "\\" && p + 1 < raw.length) {
            const d = /^\d{3}/.exec(raw.slice(p + 1, p + 4));
            if (d) { s += String.fromCharCode(Number(d[0])); p += 4; } else { s += raw[p + 1]; p += 2; }
          } else s += raw[p++];
        }
        if (p >= raw.length) { bad.push({ line, message: "A quoted string is not closed." }); broken = true; break; }
        p++;
        tokens.push({ text: s, quoted: true });
        continue;
      }
      let s = "";
      while (p < raw.length && !" \t();\"".includes(raw[p]!)) s += raw[p++];
      tokens.push({ text: s, quoted: false });
    }
    if (broken) { open = null; depth = 0; return; }
    if (depth < 0) { bad.push({ line, message: "There is a closing parenthesis with no opening one." }); depth = 0; }
    if (open) open.tokens.push(...tokens);
    else if (tokens.length) open = { line, blankOwner: /^[ \t]/.test(raw), tokens };
    if (open && depth === 0) { out.push(open); open = null; }
  });
  if (open) bad.push({ line: (open as Entry).line, message: "A parenthesis is never closed." });
  return out;
}

const classes = new Set(["IN", "CH", "HS", "CS"]);

export function parseZoneFile(text: string, zone: string): ParsedZone {
  const parsed: ParsedZone = { records: [], skipped: [], bad: [] };
  const { records, skipped, bad } = parsed;
  let origin = `${zone}.`;
  let defaultTtl: number | null = null;
  let owner: string | null = null;
  const shown = (e: Entry): string => e.tokens.map((t) => (t.quoted ? `"${t.text}"` : t.text)).join(" ").slice(0, 120);

  /** A name written in the file as an absolute name with no trailing dot. */
  const full = (n: string): string => (n === "@" ? origin : n.endsWith(".") ? n : `${n}.${origin}`);

  for (const e of entries(text, bad)) {
    const fail = (message: string) => { bad.push({ line: e.line, message }); };
    const head = e.tokens[0]!.text;
    if (!e.blankOwner && head.startsWith("$")) {
      const arg = e.tokens[1]?.text;
      const word = head.toUpperCase();
      if (word === "$ORIGIN" && arg) origin = full(arg);
      else if (word === "$TTL" && arg && ttlOf(arg) !== null) defaultTtl = ttlOf(arg);
      else if (word === "$ORIGIN" || word === "$TTL") fail(`${head} needs a ${word === "$TTL" ? "number of seconds" : "name"}.`);
      else fail(`${head} is not supported. Write the records out.`);
      continue;
    }

    const rest = [...e.tokens];
    if (e.blankOwner) { if (owner === null) { fail("The record has no name and there is none before it to repeat."); continue; } } else owner = rest.shift()!.text;
    let ttl = defaultTtl;
    let cls = "IN";
    for (let t = rest[0]; t && !t.quoted; t = rest[0]) {
      const secs = ttlOf(t.text);
      if (secs !== null) ttl = secs;
      else if (classes.has(t.text.toUpperCase())) cls = t.text.toUpperCase();
      else break;
      rest.shift();
    }
    const typeToken = rest.shift();
    if (!typeToken) { fail("The record has no type."); continue; }
    const type = typeToken.text.toUpperCase();
    if (cls !== "IN") { fail(`Class ${cls} is not supported; only IN is.`); continue; }

    const fqdn = full(owner!);
    const name = relative(fqdn, zone);
    const inside = noDot(fqdn).toLowerCase();
    if (inside !== zone && !inside.endsWith(`.${zone}`)) { fail(`The name ${noDot(fqdn)} is outside ${zone}.`); continue; }
    const words = rest.map((t) => t.text);
    const host = (h: string): string => noDot(full(h)).toLowerCase();
    const make = (value: string, priority: number | null = null): void => { records.push({ line: e.line, name, type, value, ttl, priority }); };
    const need = (n: number, shape: string): boolean => { if (words.length === n) return true; fail(`A ${type} record needs ${shape}.`); return false; };
    const int = (v: string | undefined): number | null => (v !== undefined && /^\d+$/.test(v) ? Number(v) : null);

    if (type === "SOA") skipped.push({ line: e.line, text: shown(e), why: "The SOA record is kept by the provider." });
    else if (type === "NS" && name === "@") skipped.push({ line: e.line, text: shown(e), why: "The apex NS records name the zone's nameservers, set where the domain is registered." });
    else if (!(dnsRecordTypes as readonly string[]).includes(type)) skipped.push({ line: e.line, text: shown(e), why: `${type} records are not imported.` });
    else if (type === "A" || type === "AAAA") { if (need(1, "an address")) make(words[0]!); }
    else if (type === "CNAME" || type === "NS" || type === "ALIAS") { if (need(1, "a hostname")) make(host(words[0]!)); }
    else if (type === "MX") {
      const pref = int(words[0]);
      if (need(2, "a preference and a mail host")) { if (pref === null) fail("An MX preference is a whole number."); else make(host(words[1]!), pref); }
    } else if (type === "TXT") { if (words.length === 0) fail("A TXT record needs text."); else make(words.join("")); }
    else if (type === "SRV") {
      const [prio, weight, port] = [int(words[0]), int(words[1]), int(words[2])];
      if (need(4, "a priority, weight, port and target")) { if (prio === null || weight === null || port === null) fail("An SRV priority, weight and port are whole numbers."); else make(`${weight} ${port} ${host(words[3]!)}`, prio); }
    } else if (type === "CAA") {
      if (need(3, 'flags, a tag and a value, for example `0 issue "letsencrypt.org"`')) { if (int(words[0]) === null) fail("CAA flags are a whole number."); else make(`${words[0]} ${words[1]!.toLowerCase()} "${words[2]}"`); }
    }
  }
  return parsed;
}

/** The TTL the file gives a record whose TTL the provider chooses (Cloudflare's automatic): a zone file has no way to say "automatic". */
export const EXPORT_TTL = 3600;
/** The longest string a TXT record holds, in bytes; longer text is several strings. */
const MAX_TXT_STRING = 255;

const quoted = (s: string): string => `"${s.replace(/["\\]/g, "\\$&")}"`;
const fqdn = (host: string): string => `${noDot(host)}.`;

/** TXT text as quoted strings of at most 255 bytes each, cut between characters. */
function txtStrings(text: string): string {
  const parts: string[] = [];
  let part = "";
  for (const ch of text) {
    if (Buffer.byteLength(part + ch) > MAX_TXT_STRING) { parts.push(part); part = ""; }
    part += ch;
  }
  return [...parts, part].map(quoted).join(" ");
}

/** A record's data as a zone file writes it: hostnames fully qualified, MX and SRV with their priority, TXT and the CAA value quoted. Other types as the provider gave them. */
function rdata(r: Pick<DnsRecord, "type" | "value" | "priority">): string {
  const s = r.type === "SRV" ? srvParts(r.value) : null;
  const c = r.type === "CAA" ? caaParts(r.value) : null;
  if (r.type === "CNAME" || r.type === "NS" || r.type === "ALIAS") return fqdn(r.value);
  if (r.type === "MX") return `${r.priority ?? 0} ${fqdn(r.value)}`;
  if (s) return `${r.priority ?? 0} ${s.weight} ${s.port} ${fqdn(s.target)}`;
  if (c) return `${c.flags} ${c.tag} ${quoted(c.value)}`;
  if (r.type === "TXT") return txtStrings(r.value);
  return r.value;
}

/** A zone's records as a BIND zone file: a header, `$ORIGIN` and `$TTL`, then one line per record in the order given. Pure; `at` is the time it says it was made. */
export function zoneFileOf(zone: string, records: readonly Pick<DnsRecord, "name" | "type" | "value" | "ttl" | "priority">[], from: { provider: string; at: string }): string {
  return [
    `; ${zone}, as ${from.provider} listed it at ${from.at}. Exported by ${brand.productName}.`,
    `$ORIGIN ${zone}.`,
    `$TTL ${EXPORT_TTL}`,
    // DigitalOcean lists its SOA as just a number: a line that short is not an SOA other tools read, so it is left out (each provider keeps its own SOA).
    ...records.filter((r) => r.type !== "SOA" || r.value.trim().split(/\s+/).length === 7).map((r) => [r.name, ...(r.ttl === null ? [] : [String(r.ttl)]), "IN", r.type, rdata(r)].join("\t")),
    "",
  ].join("\n");
}
