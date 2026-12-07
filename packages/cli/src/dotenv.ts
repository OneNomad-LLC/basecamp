// A small `.env` reader for `env import`. Not in `commands/`: the loader treats every file there as a command.
// Accepts: KEY=value lines, blank lines, `# comments`, an `export ` prefix, "double quoted" values (escapes \n \r \t \" \\, and
// they may span lines), 'single quoted' values (literal), and an unquoted value's trailing ` # comment`.
// A problem is reported by line number and reason only, never with the line itself: it holds a value.

export interface DotenvProblem {
  line: number;
  reason: string;
}

export interface DotenvResult {
  /** In file order. A name that appears twice keeps its last value (as dotenv does) and is listed in `repeated`. */
  variables: Array<{ key: string; value: string }>;
  repeated: string[];
  problems: DotenvProblem[];
}

const escapes: Record<string, string> = { n: "\n", r: "\r", t: "\t", '"': '"', "\\": "\\" };

export function parseDotenv(text: string): DotenvResult {
  const lines = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).split(/\r\n|\n|\r/);
  const found = new Map<string, string>();
  const repeated = new Set<string>();
  const problems: DotenvProblem[] = [];

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const m = /^(?:export\s+)?([^=\s]+)\s*=\s?(.*)$/.exec(trimmed);
    if (!m) {
      problems.push({ line: i + 1, reason: "not a KEY=value line" });
      continue;
    }
    const key = m[1]!;
    const rest = m[2]!.trimStart();
    let value: string;

    if (rest.startsWith('"')) {
      // Read to the closing quote, across lines if need be.
      let out = "";
      let at = 1;
      let cur = rest;
      let closed = false;
      for (;;) {
        while (at < cur.length) {
          const c = cur[at]!;
          if (c === "\\" && at + 1 < cur.length) {
            out += escapes[cur[at + 1]!] ?? `\\${cur[at + 1]}`;
            at += 2;
          } else if (c === '"') {
            closed = true;
            break;
          } else {
            out += c;
            at++;
          }
        }
        if (closed || i + 1 >= lines.length) break;
        out += "\n";
        cur = lines[++i]!;
        at = 0;
      }
      if (!closed) {
        problems.push({ line: i + 1, reason: `the quoted value of ${key} is never closed` });
        continue;
      }
      value = out;
    } else if (rest.startsWith("'")) {
      const end = rest.indexOf("'", 1);
      if (end < 0) {
        problems.push({ line: i + 1, reason: `the quoted value of ${key} is never closed` });
        continue;
      }
      value = rest.slice(1, end);
    } else {
      value = rest.replace(/\s+#.*$/, "").trim();
    }

    if (found.has(key)) repeated.add(key);
    found.set(key, value);
  }

  return { variables: [...found].map(([key, value]) => ({ key, value })), repeated: [...repeated], problems };
}
