# Spike: MCP clients, transports and auth

Date: 2026-12-03. Desk research only. Sources are official docs, the spec site and the npm registry, read on that date. Nothing was installed or run against a client. Anything marked **UNVERIFIED** was not confirmed in a primary source.

## Question

Basecamp will ship an MCP server so agents can deploy, read logs, roll back and set env vars. Each install is its own server at its own HTTPS address. Agents authenticate with the per-user API token: an opaque bearer token with scopes. The product has no OAuth server. Which transports and auth do the clients people actually use support, and what does the spec and the TypeScript SDK expect from us?

## Clients

"Remote HTTP" means Streamable HTTP to a URL. "OAuth required" means the client refuses a remote server that offers only a static header.

| Client | Remote HTTP | Static bearer header | OAuth required | stdio | Config example | Source |
|---|---|---|---|---|---|---|
| Claude Code | Yes (`--transport http`, recommended; SSE deprecated; WebSocket via `add-json`) | Yes: `--header` or `headers` in `.mcp.json`, with `${VAR}` / `${VAR:-default}` expansion | No. OAuth is offered when a server answers 401/403. If a configured `Authorization` header is rejected, Claude Code reports a failed connection and does not fall back to OAuth | Yes (`command`, `args`, `env`) | `claude mcp add --transport http basecamp https://basecamp.example.com/mcp --header "Authorization: Bearer $BASECAMP_TOKEN"` | [code.claude.com/docs/en/mcp](https://code.claude.com/docs/en/mcp) |
| claude.ai (web, custom connectors) | Yes. Claude connects **from Anthropic's cloud**, so the server must be reachable from the public internet on 443. Egress range is `160.79.104.0/21` | Yes, as **Request headers**: `authorization` is on the approved list. Claude sends the value exactly as typed, so enter `Bearer <token>`. Up to 4 headers. On Team/Enterprise an Owner adds it and the credential is shared by the whole org | No. Supported types: OAuth (CIMD, DCR, Anthropic-held or customer-entered client), `static_headers` (all plans incl. Free) and `none` | n/a (web) | Settings > Connectors > Add custom connector > URL `https://basecamp.example.com/mcp`, Request headers: `authorization` = `Bearer <token>` | [claude.com/docs/connectors/custom/remote-mcp](https://claude.com/docs/connectors/custom/remote-mcp), [claude.com/docs/connectors/building/authentication](https://claude.com/docs/connectors/building/authentication) |
| Claude Desktop | Yes, through the same custom connectors as claude.ai, so it also runs from Anthropic's cloud, not from the desktop machine | Yes, same Request headers dialog as claude.ai | No (same as claude.ai) | Yes: `claude_desktop_config.json` (`command`, `args`, `env`), or a packaged `.mcpb` desktop extension | `{"mcpServers":{"basecamp":{"command":"camp","args":["mcp"]}}}` in `%APPDATA%\Claude\claude_desktop_config.json` (macOS: `~/Library/Application Support/Claude/`) | [modelcontextprotocol.io/docs/develop/connect-local-servers](https://modelcontextprotocol.io/docs/develop/connect-local-servers), [claude.com/docs/connectors/custom/remote-mcp](https://claude.com/docs/connectors/custom/remote-mcp) |
| Cursor (renamed **Grok Build** on 2026-11-30; `cursor.com/docs/context/mcp` now 308-redirects to docs.grok.com) | Yes (Streamable HTTP; SSE also listed) | Yes: `headers`, with `${env:NAME}` interpolation in `url` and `headers` | No. OAuth (PKCE, RFC 9728 discovery, DCR as a public client, or a fixed `CLIENT_ID` in an `auth` object) is used only when the server asks for it | Yes (`command`, `args`, `env`, `envFile`) | `.cursor/mcp.json`: `{"mcpServers":{"basecamp":{"url":"https://basecamp.example.com/mcp","headers":{"Authorization":"Bearer ${env:BASECAMP_TOKEN}"}}}}` (the top-level `mcpServers` key was not quoted on the page: UNVERIFIED but unchanged from earlier Cursor docs) | [docs.grok.com/build/agents-window/mcp](https://docs.grok.com/build/agents-window/mcp), rename: [thenewstack.io](https://thenewstack.io/spacex-cursor-grok-build/) |
| VS Code + GitHub Copilot (agent mode) | Yes: `type: "http"` is Streamable HTTP (editor-managed config falls back to SSE) | Yes: `headers`. The editor-managed format can prompt for the token with a `promptString` input (`password: true`) and store it in secret storage. The portable format uses `${NAME}` | No. OAuth needs a pre-registered `clientId` (`oauth` object, or flat `oauthClientId` in the portable format). Whether DCR works is **UNVERIFIED**: the reference page does not mention it | Yes (`command`, `args`, `env`, `envFile`, `cwd`) | `.vscode/mcp.json`: `{"inputs":[{"type":"promptString","id":"basecamp-token","description":"Basecamp API token","password":true}],"servers":{"basecamp":{"type":"http","url":"https://basecamp.example.com/mcp","headers":{"Authorization":"Bearer ${input:basecamp-token}"}}}}`. Note: the docs mark this editor-managed ("Local harness") format deprecated in favour of a portable `.mcp.json` / `~/.copilot/mcp-config.json` with `mcpServers`, which has no `inputs` | [code.visualstudio.com/docs/agents/reference/mcp-configuration](https://code.visualstudio.com/docs/agents/reference/mcp-configuration) |
| OpenAI Codex CLI | Yes (Streamable HTTP) | Yes: `bearer_token_env_var` sends `Authorization: Bearer $VAR`. Also `http_headers` (static) and `env_http_headers` (from env). There is no CLI flag for headers, so they go in `config.toml` | No. `codex mcp login <name>` is for servers that support OAuth | Yes (`command`, `args`, `env`, `env_vars`, `cwd`); `codex mcp add <name> -- <cmd>` | `~/.codex/config.toml`: `[mcp_servers.basecamp]` / `url = "https://basecamp.example.com/mcp"` / `bearer_token_env_var = "BASECAMP_TOKEN"` | [learn.chatgpt.com/docs/extend/mcp?surface=cli](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) (redirect target of `developers.openai.com/codex/mcp`) |

What the table shows:

- **None of the six requires OAuth.** All six take a static `Authorization: Bearer` header on a remote server.
- **One-mode clients:** claude.ai on the web is remote-only. Claude Desktop runs local stdio itself, but its remote connectors run from Anthropic's cloud, not from the desktop. So Desktop and claude.ai can only reach an install that is reachable from the public internet. A Basecamp on a private network or behind a firewall works with them only through stdio (Desktop) or Anthropic's IP allowlist.
- **claude.ai/Desktop on Team or Enterprise:** the header is entered once by an Owner and shared by every member. Every call then acts as that token's user. Per-person identity there needs OAuth.
- Claude Code reads `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` as empty in remote `url`/`headers`. Our docs should use a name like `BASECAMP_TOKEN`.

## The spec

**Current version: `2026-07-28`** ([spec](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports)). It is a large change from `2025-11-25`. There is no `initialize` handshake and no protocol sessions. Every request carries its protocol version, client info and capabilities in `params._meta["io.modelcontextprotocol/*"]`. Servers MUST implement `server/discover` ([versioning](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning)). Versions up to `2025-11-25` are called "legacy". A "dual-era" server answers both kinds of client.

**Streamable HTTP, 2026-07-28** ([transport page](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)):

- One MCP endpoint that supports **POST** (e.g. `https://example.com/mcp`). Every client message is its own POST. The client sends `Accept: application/json, text/event-stream`.
- For a request, the server answers with either `Content-Type: application/json` (one object) or `text/event-stream` (an SSE stream for that request only: progress/log notifications, then the response). For a notification it answers `202 Accepted` with no body.
- **GET stream and sessions are removed.** A modern-only server answers GET/DELETE with `405`, ignores `Mcp-Session-Id` (never mints or echoes one) and ignores `Last-Event-ID`.
- Required request headers: `MCP-Protocol-Version` (must match `_meta`, else `400` + `HeaderMismatch` `-32020`; unsupported version gives `400` + `UnsupportedProtocolVersionError` `-32022` listing supported versions), `Mcp-Method` on every request, and `Mcp-Name` on `tools/call` / `resources/read` / `prompts/get`. Missing or mismatched headers give `400` `-32020`. An unknown method gives `404` + `-32601`.
- Server-to-client asks (elicitation, sampling) are returned as an `InputRequiredResult` and the client retries the call (MRTR). Change notifications go over a `subscriptions/listen` request.
- Security: servers MUST validate `Origin` and answer `403` if it is present and invalid. Local servers SHOULD bind 127.0.0.1. Servers SHOULD authenticate all connections.
- Legacy Streamable HTTP (`2025-03-26` to `2025-11-25`) had `Mcp-Session-Id` (ended by DELETE), a GET SSE stream, server requests on SSE, and resumable streams. A legacy client against a modern-only server fails. Against a dual-era server it works.

**Authorization** ([authorization page](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)):

- "Authorization is **OPTIONAL**." When supported, HTTP implementations **SHOULD** conform to the OAuth 2.1 profile. **stdio implementations SHOULD NOT; they "retrieve credentials from the environment".**
- The OAuth profile: servers MUST publish RFC 9728 Protected Resource Metadata. Clients SHOULD support Client ID Metadata Documents. DCR is now **deprecated** (MAY, kept for backward compatibility). Tokens MUST be audience-bound to the server (RFC 8707). The token goes in `Authorization: Bearer` on every request and never in the query string. Invalid or expired tokens MUST get `401`. Insufficient scope SHOULD get `403` with `WWW-Authenticate: Bearer error="insufficient_scope", scope="…", resource_metadata="…"`. Servers MUST NOT accept tokens that were not issued for them.
- **Static token without OAuth:** nothing in the spec forbids it. Auth is optional, and full OAuth is a SHOULD, not a MUST, so an opaque bearer token we issue ourselves is a permitted (if not preferred) choice. Claude's connector docs list it as a supported type (`static_headers`). For the `401`: RFC 6750 (which the spec builds on) requires a `WWW-Authenticate: Bearer` challenge. Send `WWW-Authenticate: Bearer realm="basecamp"` for a missing token, and add `error="invalid_token"` for a bad one. **Do not add `resource_metadata`** until we serve PRM. A 401 is what makes Claude and Cursor start an OAuth flow, and with no metadata that flow fails as "Couldn't reach the MCP server" ([Claude auth docs](https://claude.com/docs/connectors/building/authentication)). That is fine, because a correctly configured header never sees the 401.
- Scopes: the spec lets `tools/list` vary by the authorization on the request. That fits per-token scopes: list only the tools the token's scopes allow, and return `isError: true` from a call that is out of scope.

## Tool annotations

Defined in `ToolAnnotations` ([schema.ts 2026-07-28](https://raw.githubusercontent.com/modelcontextprotocol/modelcontextprotocol/main/schema/2026-07-28/schema.ts)). All are hints. Clients **MUST** treat them as untrusted unless the server is trusted ([tools page](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)).

| Field | Default | Meaning |
|---|---|---|
| `title` | none | Display name |
| `readOnlyHint` | `false` | Does not modify its environment |
| `destructiveHint` | `true` | May perform destructive updates (meaningful only when not read-only) |
| `idempotentHint` | `false` | Repeating with the same arguments has no further effect (only when not read-only) |
| `openWorldHint` | `true` | Interacts with an open world of external entities |

How clients use them: **VS Code** shows a confirmation dialog for every tool *not* marked `readOnlyHint`, and runs read-only tools without asking ([VS Code MCP developer guide](https://code.visualstudio.com/api/extension-guides/ai/mcp)). The MCP blog says confirmation prompts are the most common use. It also says no client filters tools by annotation or shows annotations in approval prompts ([blog, 2026-03-16](https://blog.modelcontextprotocol.io/posts/2026-03-16-tool-annotations/)). What Claude Code, claude.ai, Grok Build and Codex do with them is **UNVERIFIED**.

Suggested values: reads (`list_apps`, `get_logs`, `get_status`) `readOnlyHint: true`. `deploy` and `rollback` `destructiveHint: true`, `idempotentHint: false`. `set_env` `destructiveHint: true`, `idempotentHint: true`. Use `openWorldHint: false` throughout (the tools act on this install only). Set the defaults explicitly, because a missing `readOnlyHint` means "may write".

## TypeScript SDK

Versions are from `npm view` on 2026-12-03 ([npm: @modelcontextprotocol/server](https://www.npmjs.com/package/@modelcontextprotocol/server)):

| Package | Latest | Notes |
|---|---|---|
| `@modelcontextprotocol/server` | **2.4.0** | v2, "the stable release line", implements 2026-07-28; depends on `zod ^4.2.0` |
| `@modelcontextprotocol/client` | **2.4.0** | v2 client (also `/stdio` subpath) |
| `@modelcontextprotocol/node` | 2.1.2 | `NodeStreamableHTTPServerTransport`, `toNodeHandler`, Host/Origin guards |
| `@modelcontextprotocol/fastify` | 2.0.1 | peer `fastify ^5.2.0`; `createMcpFastifyApp`, `hostHeaderValidation` |
| `@modelcontextprotocol/sdk` | 1.32.2 | v1 single package, still published, `zod ^3.25 \|\| ^4.0`; replaced by the v2 packages |

Docs: [ts.sdk.modelcontextprotocol.io/v2](https://ts.sdk.modelcontextprotocol.io/v2/).

**Stateless HTTP on Fastify 5** ([Fastify recipe](https://ts.sdk.modelcontextprotocol.io/v2/serving/fastify.html), [HTTP guide](https://ts.sdk.modelcontextprotocol.io/v2/serving/http.html)). `createMcpHandler(factory)` runs the factory once per HTTP request, which gives a fresh `McpServer` each time. That is stateless by construction. The handler **does not read `Authorization` or check `Origin`/`Host`**: we do both in front of it and pass the verified caller in. The recipe, adapted to mount on our existing app instead of `createMcpFastifyApp()`:

```ts
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

const handler = createMcpHandler(() => {
  const server = new McpServer({ name: 'basecamp', version });
  server.registerTool('rollback', {
    title: 'Roll back an app',
    description: 'Redeploy the previous successful release of an app',
    inputSchema: z.object({ app: z.string() }),
    outputSchema: z.object({ deploymentId: z.string(), status: z.string() }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, async ({ app }, ctx) => {
    const caller = ctx.http?.authInfo; // undefined under stdio
    // ...
    return { structuredContent: { deploymentId, status } }; // content is filled from structuredContent when outputSchema is set
  });
  return server;
});

const node = toNodeHandler(handler);
app.all('/mcp', async (request, reply) => {
  const auth = await verifyToken(request.headers.authorization); // our existing token check; reply 401 before the SDK runs
  return node(Object.assign(request.raw, { auth }), reply.raw, request.body);
});
```

- **Legacy clients are served by default.** `legacy: 'stateless'` answers 2025-era `initialize` clients from the same factory with no sessions, and GET/DELETE get `405`. `legacy: 'reject'` makes the endpoint modern-only ([legacy clients](https://ts.sdk.modelcontextprotocol.io/v2/serving/legacy-clients.html)). So one stateless endpoint covers clients on either era. Which spec version each client above speaks today is **UNVERIFIED**, and it does not matter with this default.
- **Tools:** `registerTool(name, { title, description, inputSchema, outputSchema, annotations }, handler)`. `inputSchema` is a schema object, and raw shapes are deprecated. It accepts any Standard Schema that can produce JSON Schema, plus `fromJsonSchema()` for plain JSON Schema ([tools](https://ts.sdk.modelcontextprotocol.io/v2/servers/tools.html), [schema libraries](https://ts.sdk.modelcontextprotocol.io/v2/advanced/schema-libraries.html)). **Zod 4 works**: the docs use `zod/v4` and the package depends on `zod ^4.2.0`. The repo's zod 4.6.7 satisfies that. That importing from plain `'zod'` behaves the same is UNVERIFIED but expected, since `zod/v4` is the same module in zod 4. When `outputSchema` is given, the SDK checks the return type at compile time and validates `structuredContent` at runtime. Arguments that fail validation come back as `isError: true` without running the handler.
- **The SDK's own auth gate:** `requireBearerAuth({ verifier, requiredScopes, resourceMetadataUrl })` sends 401 `invalid_token` / 403 `insufficient_scope` with `resource_metadata`. The docs say a token whose `expiresAt` is unset is rejected. Our tokens may not expire, and we do not serve PRM, so our own Fastify check is the better fit ([authorization](https://ts.sdk.modelcontextprotocol.io/v2/serving/authorization.html)). The exact `AuthInfo` fields are UNVERIFIED.
- **Origin:** the `createMcpFastifyApp` guards are built for localhost. Our public endpoint needs its own rule: allow requests with no `Origin` (CLI and IDE clients), allow our own origin, and `403` anything else.
- **stdio** ([stdio](https://ts.sdk.modelcontextprotocol.io/v2/serving/stdio.html)): `import { serveStdio } from '@modelcontextprotocol/server/stdio'` and `serveStdio(() => new McpServer(...))` with tools registered. It serves legacy clients by default (`legacy: 'serve'`). stdout is the protocol channel, so logs go to stderr only.
- **Client, for tests** ([connect](https://ts.sdk.modelcontextprotocol.io/v2/clients/connect.html), [machine auth](https://ts.sdk.modelcontextprotocol.io/v2/clients/machine-auth.html), [testing](https://ts.sdk.modelcontextprotocol.io/v2/testing.html)):

  ```ts
  import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
  import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    authProvider: { token: async () => token }, // sets Authorization: Bearer on every request; 401 throws UnauthorizedError
  }));
  const res = await client.callTool({ name: 'list_apps', arguments: {} }); // assert on res.structuredContent / res.isError

  await client.connect(new StdioClientTransport({ command: 'node', args: ['dist/camp.js', 'mcp'] }));
  ```

  The testing page also shows an in-process option: pass `fetch: (url, init) => handler.fetch(new Request(url, init))` to the HTTP transport. A raw `requestInit: { headers }` option and an `env` option on `StdioClientTransport` both existed in v1 but are **UNVERIFIED** for v2 (not shown in the v2 docs).

## Decision

Ship two transports and one set of tool definitions:

1. **Remote: `POST /mcp` on the existing Fastify app, Streamable HTTP, stateless.** Use `createMcpHandler` with the default `legacy: 'stateless'`. Auth is the existing per-user API token in `Authorization: Bearer`, checked by our own hook before the SDK runs. A missing or bad token gets `401` with `WWW-Authenticate: Bearer realm="basecamp"[, error="invalid_token"]` and no `resource_metadata`. GET/DELETE get `405`. Foreign `Origin` gets `403`. Scopes filter `tools/list`, and out-of-scope calls return `isError`.
   **Serves:** Claude Code, Cursor/Grok Build, VS Code Copilot, Codex CLI (header from an env var or prompted input), and claude.ai / Claude Desktop / Claude mobile through a custom connector with an `authorization` request header. Those last three work only when the install is reachable from the public internet on 443. On Team/Enterprise plans the token is shared by the whole org, so the docs should tell owners to create a dedicated, narrowly scoped token for it.
2. **Local: `camp mcp`, a stdio server that uses the CLI's saved login.** This is what the spec recommends for stdio (credentials from the environment, no OAuth). The smallest version is a stdio-to-HTTP proxy: a `serveStdio` server whose tools forward to the install's `/mcp` with the saved token, so the tool definitions live only on the server. Building it on the SDK's gateway support is UNVERIFIED (`/v2/advanced/gateway`, not read).
   **Serves:** Claude Desktop without a connector (`claude_desktop_config.json`), installs that are not publicly reachable (private network, firewall), and any stdio client (all five desktop/CLI clients above) when a user would rather not paste a token into a config file.

**Later, for OAuth-only clients.** No client on the list needs OAuth today. OAuth becomes needed when a client accepts only OAuth or authless servers, or when claude.ai Team/Enterprise users must each act as themselves instead of through a shared token. The work then: serve RFC 9728 metadata at `/.well-known/oauth-protected-resource` and point `resource_metadata` at it from the 401. Run an authorization server in the product that supports CIMD (advertise `client_id_metadata_document_supported: true` and `none` in `token_endpoint_auth_methods_supported`), with DCR as a fallback because Claude and Cursor still use it. It also needs PKCE S256, a form-urlencoded `/token`, rotating refresh tokens, and the redirect `https://claude.ai/api/mcp/auth_callback` plus loopback `localhost`/`127.0.0.1` on any port for Claude Code. Issue access tokens audience-bound to the install's `/mcp` URL, kept separate from the existing API tokens, because the spec forbids accepting tokens not issued for the server. That is a new component with its own data model, so it waits for a real request.
