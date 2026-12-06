// The API page's logic: the server's OpenAPI document (GET /v1/openapi.json) as a list of routes grouped by area, each with the facts a
// reader wants. No React. The document is the one packages/schema/src/openapi.ts writes; nothing here knows a route by name.

type Json = { [k: string]: unknown };
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const text = (v: unknown): string => (typeof v === "string" ? v : "");

export interface Field { name: string; type: string; required: boolean; description: string; depth: number }
export interface Parameter { name: string; in: "path" | "query"; type: string; required: boolean; description: string }
export interface ErrorCodes { status: string; codes: string[] }
export interface Operation {
  id: string;
  method: string;
  path: string;
  summary: string;
  description: string;
  area: string;
  access: string;
  role: string | null;
  dryRun: boolean;
  parameters: Parameter[];
  body: { kind: "json"; fields: Field[]; shape: string } | { kind: "upload"; field: string } | null;
  response: { status: string; stream: boolean; fields: Field[]; shape: string } | null;
  errors: ErrorCodes[];
  curl: string;
  cli: string[];
  mcp: string[];
}
export interface ApiDocs { version: string; operations: Operation[]; areas: { title: string; operations: Operation[] }[] }

// What the area of a route is called, from the first word of its operation id (the document carries no tags). The same names as docs/api/reference.md.
export const areaTitles: Record<string, string> = {
  health: "Server health and the API document", openapi: "Server health and the API document", auth: "Sign-in and sessions", cli: "Sign-in and sessions",
  env: "Environment variables", dns: "DNS", cron: "Cron jobs", flags: "Feature flags", usage: "Usage", server: "Server",
  invites: "Invites", members: "Members", users: "Users", account: "Your account", uploads: "Uploads", github: "GitHub",
  storage: "Databases and buckets (account level)", services: "Databases (project level)", buckets: "Buckets (project level)",
};
export const areaOf = (operationId: string, tags?: unknown): string => {
  const tag = list(tags).find((t) => typeof t === "string") as string | undefined;
  if (tag) return tag;
  const word = /^[a-z]+/.exec(operationId)?.[0] ?? operationId;
  return areaTitles[word] ?? `${word[0]?.toUpperCase() ?? ""}${word.slice(1)}`;
};

function accessText(access: string, scope: string | null): string {
  switch (access) {
    case "public": return "No sign-in needed.";
    case "session": return "A signed-in person only; tokens are refused.";
    case "token": return "A token only (any scopes); a browser session is refused.";
    case "scope": return `A session, or a token with the ${scope} scope.`;
    default: return "A session or any valid token.";
  }
}

/** Follows a `#/components/...` reference. A schema that refers to itself is cut off by `seen`. */
function deref(node: Json, root: Json): Json {
  const ref = text(node["$ref"]);
  if (!ref.startsWith("#/")) return node;
  const target = ref.slice(2).split("/").reduce<unknown>((o, k) => obj(o)[k], root);
  return { ...obj(target), ...Object.fromEntries(Object.entries(node).filter(([k]) => k !== "$ref")) };
}

const members = (node: Json): Json[] => list(node["anyOf"] ?? node["oneOf"]).map(obj);

/** A short type: `string`, `integer`, `"a" | "b"`, `array of object`, `string or null`. */
export function typeOf(raw: Json, root: Json): string {
  const node = deref(raw, root);
  if ("const" in node) return JSON.stringify(node["const"]);
  if (Array.isArray(node["enum"])) return node["enum"].slice(0, 8).map((v) => JSON.stringify(v)).join(" | ");
  if (members(node).length) return [...new Set(members(node).map((m) => typeOf(m, root)))].join(" or ");
  if (node["type"] === "array") return `array of ${typeOf(obj(node["items"]), root)}`;
  const t = Array.isArray(node["type"]) ? node["type"].join(" or ") : text(node["type"]) || "any";
  return text(node["format"]) ? `${t} (${text(node["format"])})` : t;
}

/** The fields of an object schema in reading order, nested ones with a dotted name, three levels down. */
export function fieldsOf(raw: Json, root: Json, prefix = "", depth = 0, seen: readonly string[] = []): Field[] {
  const node = deref(raw, root);
  const ref = text(raw["$ref"]);
  if (ref && seen.includes(ref)) return [];
  const object = node["properties"] ? node : members(node).map((m) => deref(m, root)).find((m) => m["properties"]);
  const required = new Set(list(object?.["required"]).map(String));
  const out: Field[] = [];
  for (const [name, p] of Object.entries(obj(object?.["properties"]))) {
    const field = obj(p);
    const resolved = deref(field, root);
    const note = text(resolved["description"]).replace(/\s+/g, " ").trim();
    const dflt = "default" in resolved ? ` Default: \`${JSON.stringify(resolved["default"])}\`.` : "";
    out.push({ name: `${prefix}${name}`, type: typeOf(field, root), required: required.has(name), description: `${note}${dflt}`.trim(), depth });
    if (depth < 2) {
      const array = resolved["type"] === "array";
      out.push(...fieldsOf(array ? obj(resolved["items"]) : field, root, `${prefix}${name}${array ? "[]" : ""}.`, depth + 1, [...seen, ref]));
    }
  }
  return out;
}

/** A value for a required field in an example: its default, its first allowed value, or a placeholder naming it. */
function sample(raw: Json, root: Json, name: string, depth = 0): unknown {
  const node = deref(raw, root);
  if ("default" in node) return node["default"];
  if ("const" in node) return node["const"];
  if (Array.isArray(node["enum"])) return node["enum"][0];
  const real = members(node).find((m) => m["type"] !== "null");
  if (real) return sample(real, root, name, depth);
  switch (node["type"]) {
    case "string": return `<${name}>`;
    case "integer": case "number": return typeof node["minimum"] === "number" ? node["minimum"] : 1;
    case "boolean": return true;
    case "array": return [];
    case "object": {
      if (depth > 2) return {};
      const props = obj(node["properties"]);
      return Object.fromEntries(list(node["required"]).map(String).filter((k) => k in props).map((k) => [k, sample(obj(props[k]), root, k, depth + 1)]));
    }
    default: return `<${name}>`;
  }
}

const jsonSchemaOf = (content: unknown, type = "application/json"): Json | undefined => {
  const s = obj(obj(obj(content)[type])["schema"]);
  return Object.keys(s).length ? s : undefined;
};

/** The same curl example docs/api/reference.md gives. */
function curlOf(method: string, path: string, op: Json, params: Parameter[], body: Operation["body"], bodySchema: Json | undefined, root: Json, needsAuth: boolean): string {
  const required = params.filter((p) => p.in === "query" && p.required);
  const query = required.map((p) => {
    const schema = obj(list(op["parameters"]).map(obj).find((x) => x["name"] === p.name && x["in"] === "query")?.["schema"]);
    return `${p.name}=${encodeURIComponent(String(sample(schema, root, p.name)))}`;
  });
  const lines = [`curl${method === "GET" ? "" : ` -X ${method}`} "$SERVER_URL${path.replace(/\{(\w+)\}/g, "<$1>")}${query.length ? `?${query.join("&")}` : ""}"`];
  if (needsAuth) lines.push(`-H "Authorization: Bearer $TOKEN"`);
  if (body?.kind === "upload") lines.push(`-F ${body.field}=@source.tar.gz`);
  else if (body && bodySchema) lines.push(`-H "Content-Type: application/json"`, `-d '${JSON.stringify(sample(bodySchema, root, "body"))}'`);
  return lines.map((l, i) => (i === 0 ? l : `  ${l}`)).map((l, i, all) => (i < all.length - 1 ? `${l} \\` : l)).join("\n");
}

const methods = ["get", "post", "put", "patch", "delete"];

/** The routes of an OpenAPI document, grouped by area in the order the document lists them. */
export function parseApi(document: unknown): ApiDocs {
  const root = obj(document);
  const operations: Operation[] = [];
  for (const [path, item] of Object.entries(obj(root["paths"]))) {
    for (const method of methods) {
      const op = obj(obj(item)[method]);
      if (!op["operationId"]) continue;
      const id = String(op["operationId"]);
      const scope = typeof op["x-required-scope"] === "string" ? op["x-required-scope"] : null;
      const access = text(op["x-access"]) || "authenticated";
      const parameters = list(op["parameters"]).map(obj)
        .filter((p) => (p["in"] === "path" || p["in"] === "query") && p["name"] !== "dryRun")
        .map((p): Parameter => ({ name: String(p["name"]), in: p["in"] as "path" | "query", type: typeOf(obj(p["schema"]), root), required: p["required"] === true, description: text(p["description"]) || text(obj(p["schema"])["description"]) }));

      const bodyContent = obj(obj(op["requestBody"])["content"]);
      const bodySchema = jsonSchemaOf(bodyContent);
      const upload = obj(bodyContent["multipart/form-data"]);
      const uploadField = Object.keys(obj(obj(obj(upload["schema"])["properties"]))).find((k) => obj(obj(obj(upload["schema"])["properties"])[k])["format"] === "binary");
      const body: Operation["body"] = uploadField ? { kind: "upload", field: uploadField } : bodySchema ? { kind: "json", fields: fieldsOf(bodySchema, root), shape: typeOf(bodySchema, root) } : null;

      const responses = obj(op["responses"]);
      const dryRun = op["x-dry-run"] !== undefined;
      const ok = Object.keys(responses).filter((s) => s.startsWith("2")).sort();
      // With a dry run, the 200 is the plan; the route's own answer is the other success, when there is one.
      const status = (dryRun && ok.length > 1 ? ok.find((s) => s !== String(obj(op["x-dry-run"])["status"])) : ok[0]) ?? ok[0];
      const content = obj(obj(responses[status ?? ""])["content"]);
      const stream = jsonSchemaOf(content, "text/event-stream");
      const answer = stream ?? jsonSchemaOf(content);
      const response: Operation["response"] = status ? { status, stream: !!stream, fields: answer ? fieldsOf(answer, root) : [], shape: answer ? typeOf(answer, root) : "" } : null;

      const errors = Object.entries(responses).filter(([s]) => /^[45]/.test(s)).map(([s, r]): ErrorCodes => ({
        status: s,
        codes: (/code is one of: ([^.`]+)\./.exec(text(obj(r)["description"]))?.[1] ?? "").split(",").map((c) => c.trim()).filter(Boolean),
      })).filter((e) => e.codes.length > 0);

      operations.push({
        id, method: method.toUpperCase(), path, summary: text(op["summary"]), description: text(op["description"]), area: areaOf(id, op["tags"]),
        access: accessText(access, scope), role: typeof op["x-role"] === "string" ? op["x-role"] : null, dryRun, parameters, body, response, errors,
        curl: curlOf(method.toUpperCase(), path, op, parameters, body, bodySchema, root, access !== "public"),
        cli: list(op["x-cli"]).map(String), mcp: list(op["x-mcp"]).map(String),
      });
    }
  }
  const areas = new Map<string, Operation[]>();
  for (const o of operations) areas.set(o.area, [...(areas.get(o.area) ?? []), o]);
  return { version: text(obj(root["info"])["version"]), operations, areas: [...areas].map(([title, ops]) => ({ title, operations: ops })) };
}

export const roleText = (role: string | null): string =>
  role === "owner" ? "Owner only." : role ? `${role} on the project or higher (the owner may always).` : "No project role is needed (or the handler decides what you may see).";

/** A route matches a filter when every word is in its method, path, summary, id, area, CLI command or MCP tool. */
export function filterOperations(operations: Operation[], query: string): Operation[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return operations;
  return operations.filter((o) => {
    const hay = `${o.method} ${o.path} ${o.summary} ${o.id} ${o.area} ${o.cli.join(" ")} ${o.mcp.join(" ")}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}
