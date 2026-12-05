/**
 * The path a firewall rule sees: the one the app will most likely act on, not the spelling the visitor chose. A rule for `/admin` must also catch `/%61dmin`, `//admin`, `/./admin`,
 * `/x/../admin` and `/admin%2fusers`. So, once, before any rule looks at it: percent-decoded (one round, as a server does; `%2f` is a separator too), `//` collapsed, `.` and `..`
 * resolved (`..` stops at the root). A trailing slash is kept (`/admin/` stays `/admin/`; the rule matcher treats `is` as equal with or without it). Case is kept: paths are case-sensitive.
 * Malformed encoding (`%zz`, a lone `%`) is left as it was written, never an error; bytes that are not UTF-8 decode to U+FFFD. The raw `url` is not touched.
 */
export function normalisePath(raw: string): string {
  const decoded = Buffer.concat(raw.split(/(%[0-9a-fA-F]{2})/).map((p) => (/^%[0-9a-fA-F]{2}$/.test(p) ? Buffer.from([parseInt(p.slice(1), 16)]) : Buffer.from(p, "utf8")))).toString("utf8");
  const out: string[] = [];
  for (const part of decoded.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop(); else out.push(part);
  }
  const last = decoded.split("/").at(-1);
  const dir = last === "" || last === "." || last === ".."; // the path names a folder: ends with a slash, or with a dot segment
  return `/${out.join("/")}${out.length > 0 && dir ? "/" : ""}`;
}
