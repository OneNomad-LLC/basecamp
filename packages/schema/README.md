# @nomad-deploy/schema

The shared definitions behind the server, the SDK and the CLI: ids, entities, error codes and the HTTP routes,
all as zod schemas, plus the OpenAPI document built from them. Most people want the SDK or the CLI instead.

## Install

```sh
npm install @nomad-deploy/schema
```

Needs Node 24 or newer. Import by subpath; there is no root import.

## Example

```js
import { isApiError, errorCodes } from "@nomad-deploy/schema/errors";
import { brand } from "@nomad-deploy/schema/brand";

console.log(brand.productName, errorCodes.length);
console.log(isApiError({ code: "not_found" })); // false: the full error body is required
```

## Rules for clients

This package is the public API of the product: the dashboard, the CLI and AI agents all call it, and it is versioned from the first release. A client written against one version must keep working while the server grows. These rules are what makes that true.

### Unknown values

- **A client must tolerate a value it does not know in any enumerated field of a response**, and in an error's `code`. This covers deployment statuses, step names and statuses, failure kinds, token scopes, log streams, end reasons, health states, the `type` of an actor, the `status` of a CLI login poll and every error code. Show it as it is, treat it as the nearest known kind, but never fail because of it.
- **A server may add such a value without that being a breaking change.** Removing a value, renaming one, or changing what one means is a breaking change.
- **A client must never be sent a value in a request enum that it did not choose.** Request schemas (a token's scopes, the `status` filter of a list, the scopes a CLI login asks for) stay closed lists: a server refuses a value it does not list with `validation_failed`.
- The mechanism is one helper, `openEnum(values)` in `@nomad-deploy/schema/open-enum`. The field's type is the known values or any other string (`Open<"a" | "b">`); it parses any non-empty string; the known values stay exported as a list for code that switches on them; `isKnown(list, value)` narrows a string to them. OpenAPI shows such a field as a string with `x-known-values` and a note that others may appear. A generated client therefore sees a plain string, not an enum that rejects.
- A tagged union in a response (the CLI login poll, an actor) is open the same way: its last member takes any other tag, and a client that gets it treats it as "something I do not understand", not as one of the known members.

### Timestamps

- Every timestamp in a response is UTC, ISO 8601, with exactly milliseconds and a trailing Z: `2026-12-03T10:00:00.123Z`. The width is fixed, so two of them compare correctly as plain strings, and a client may rely on that. The document gives the pattern.
- A timestamp a client sends (a token's `expiresAt`, a log `since`) is UTC, with or without a fraction of a second, with no offset.
- `since` on a log is inclusive: the line at exactly that moment comes again. A client that resumes from the last line it saw drops the repeat.

### Paging

- A list answers `{ items, nextCursor }`, newest first. `nextCursor` is opaque: pass it back as `cursor` to get the next page; `null` means the last page. Do not build or parse one. `limit` is 1 to 100.

### Ids

- An id is a prefix, an underscore and 26 characters (`dep_...`). Treat it as an opaque string with that shape. Where a path says `{project}` or `{app}` it also takes a slug; everywhere else only an id.

### Dry runs

- Every state-changing route accepts `?dryRun=true` and then changes nothing. The answer is status 200 with a `DryRunPlan`, whose `dryRun` is the literal `true` (no normal answer has that field). Where the normal answer has another status (201, 202) the 200 is the plan alone; where it is also 200, tell them apart by `dryRun`.

### Errors and their details

- Every error has `code`, `message`, `hint` and `status`, and sometimes `detail`. `message` and `hint` are for a person; branch on `code`, and on `detail.reason` where the code has one. Both are open (see "Unknown values"): handle a code or reason you do not know by its HTTP status.
- `detail` has a documented shape per code, in `@nomad-deploy/schema/error-details` and as the `...Detail` components of the OpenAPI document. The SDK reads it typed: `e.detailFor("rate_limited")?.retryAfterSeconds`. The codes with a `reason` are `forbidden`, `conflict`, `not_found`, `validation_failed`, `upload_unsafe` and `rollback_target_unusable`.
- A plain `not_found` has no detail on purpose: it must not say whether the thing exists. `forbidden` can come back from any route that needs a sign-in or changes something.
- `validation_failed` lists the fields in `detail.issues` (`in`, `path`, `message`).

### Logs are log content

- A deployment's `failure.lastLines` is log content. It is empty, and `failure.logsHidden` is true, for a caller who may not read logs (a token without `logs:read`); the reason then has any quoted log line replaced by a note. `logsHidden` false means an empty `lastLines` really is empty. Do not treat an empty tail with `logsHidden` as "the app printed nothing".

### Tokens

- A token can end its own access with `tokensRevokeCurrent` (`DELETE /v1/tokens/current`) and nothing else about tokens: creating, listing and revoking tokens needs a signed-in person (whether a token may manage tokens is an open decision, Q-8).

## Naming scheme

One scheme, checked by a test (`packages/schema/test/routes.test.ts`), so a new route cannot drift from it.

- **Operation ids** are `<resource><Action>` in camelCase: `projectsCreate`, `appsGet`, `deploymentsList`, `tokensRevoke`, `uploadsCreate`, `healthGet`. The resource is what the path is about (`apps`, `deployments`, `tokens`, `projects`, `uploads`, `health`, `auth`, and `cli` for the device login under `/auth/cli-login`). The action is a verb or, for a sub-resource of one thing, a noun: `deploymentsLogs` and `deploymentsLogsStream` are the logs of a deployment, `appsLogs` and `appsLogsStream` the logs of the running app, `appsRollback` is the rollback of an app. The SDK method has the same name.
- **Path parameters** are named after the thing: `{project}`, `{app}`, `{deployment}`, `{token}`. `{project}` and `{app}` take an id or a slug (a slug is how people and commands name them); `{deployment}` and `{token}` take an id only. Never `...Id`.
- **Ids** are typed everywhere: a field that holds an id is `idSchema(prefix)` (a string with its prefix and a pattern in OpenAPI), including the ids in a delete answer and in `authMe`.
- **Booleans in a query** are `boolean` for the SDK caller and the text `true` or `false` on the wire (`queryBoolean`).
- **Environments**: only production exists, so a deploy does not name one; a deployment says which kind it deployed to in `environmentKind`.

## Names

The product name, command name and package scope are placeholders that live in `src/brand.ts` in the repository.
They are not final (decision Q-1), so expect them to change in one pass.

MIT licence.
