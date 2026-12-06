// Shared by the tests that check the `camp` commands written in the guides (install-guide.test.ts, guides.test.ts).

/** Words of a command line, quotes removed. */
export function words(line: string): string[] {
  return [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? "");
}

/** Splits a line at `&&`, `||`, `;` and `|` that are not inside quotes. */
export function splitCommands(line: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote) { if (c === quote) quote = ""; current += c; continue; }
    if (c === '"' || c === "'") { quote = c; current += c; continue; }
    if (c === ";" || c === "|") { parts.push(current); current = ""; if (line[i + 1] === c) i++; continue; }
    if (c === "&" && line[i + 1] === "&") { parts.push(current); current = ""; i++; continue; }
    current += c;
  }
  parts.push(current);
  return parts.map((s) => s.trim()).filter(Boolean);
}

/**
 * The arguments (after `camp`) of one command as the guide writes it. Redirects (`> file`, `2> file`, `< file`, with a space) are dropped;
 * `$CAMP_SERVER` is the fake server; any other `$VAR`, `<placeholder>` and `word_...` stands for a value. A trailing `...` means "and so on".
 */
export function guideArgv(command: string, serverUrl: string): string[] {
  return words(
    command
      .replace(/\s#.*$/, "")
      .replace(/\s\d?>\s*\S+/g, "")
      .replace(/\s<\s+\S+/g, "")
      .replace(/\s\.\.\.$/, "")
      .replace(/"?\$CAMP_SERVER"?/g, serverUrl)
      .replace(/"?\$\{?[A-Z_]+\}?"?/g, "x")
      .replace(/<[^>]*>/g, "x")
      .replace(/\.\.\./g, "x"),
  ).slice(1);
}

/** CLI stderr that says the command line itself is wrong. */
export const wrongUsage = /unknown (option|command)|too many arguments|invalid argument|excess arguments/i;
/** CLI stderr that says an argument is missing: only a fenced command must be complete. */
export const incompleteUsage = /missing required argument|argument missing|required option/i;

const nonCommandFences = new Set(["text", "json", "sh-future", "yaml", "yml", "ts", "tsx", "js", "dotenv", "env", "toml", "sql", "dockerfile", "conf", "nginx", "ini", "tsv", "diff", "http"]);

/**
 * Every `camp ...` command in a markdown file: lines of code fences that hold commands (a trailing backslash continues a line) and inline code
 * spans. A span in prose often names a command or an option without its arguments, so only a fenced command must be complete.
 */
export function campCommandsIn(markdown: string): { command: string; inline: boolean }[] {
  const found: { text: string; inline: boolean }[] = [];
  const prose = markdown.replace(/^```(\S*)\n([\s\S]*?)^```/gm, (_all, kind: string, body: string) => {
    if (!nonCommandFences.has(kind)) {
      for (const line of body.replace(/\\\n\s*/g, " ").split("\n")) found.push({ text: line.trim().replace(/^\$ /, ""), inline: false });
    }
    return "";
  });
  for (const m of prose.matchAll(/`(camp [^`\n]+)`/g)) found.push({ text: m[1]!, inline: true });
  return found
    .flatMap((f) => splitCommands(f.text).map((command) => ({ command, inline: f.inline })))
    .filter((c) => c.command.startsWith("camp ") && !c.command.startsWith("camp()"));
}
