import ignore from "ignore";

/**
 * Reads a `.dockerignore` from an untrusted repository: returns whether a path (relative, `/`-separated) is left out.
 * Docker anchors every pattern at the build root (`*.md` is the root's files only) and treats `dir/` like `dir`,
 * unlike a `.gitignore`, so each pattern is anchored with a leading `/` and then matched by the `ignore` package: its
 * matcher does not backtrack on `**`, which a hand-built regular expression did (10 `**` segments took 17 seconds
 * and blocked the whole server). Case-sensitive, as Docker is on Linux. A match on a directory covers what is under it;
 * a later `!` rule brings a path back.
 */
export function dockerignore(text: string): (rel: string) => boolean {
  const ig = ignore({ ignorecase: false });
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const negate = line.startsWith("!");
    const body = (negate ? line.slice(1) : line).replace(/^\/+|\/+$/g, "");
    if (body) ig.add(`${negate ? "!" : ""}/${body}`);
  }
  return (rel) => {
    try {
      return ig.ignores(rel);
    } catch {
      return false; // a path `ignore` refuses (empty, "../x") is not one a pattern can name
    }
  };
}
