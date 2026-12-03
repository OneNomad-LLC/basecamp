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
- **A client must never be sent a value in a request enum that it did not choose.** Request schemas (a token's scopes, the `status` filter of a list, the environment of a deploy) stay closed lists: a server refuses a value it does not list with `validation_failed`.
- The mechanism is one helper, `openEnum(values)` in `@nomad-deploy/schema/open-enum`. The field's type is the known values or any other string (`Open<"a" | "b">`); it parses any non-empty string; the known values stay exported as a list for code that switches on them; `isKnown(list, value)` narrows a string to them. OpenAPI shows such a field as a string with `x-known-values` and a note that others may appear. A generated client therefore sees a plain string, not an enum that rejects.
- A tagged union in a response (the CLI login poll, an actor) is open the same way: its last member takes any other tag, and a client that gets it treats it as "something I do not understand", not as one of the known members.

## Names

The product name, command name and package scope are placeholders that live in `src/brand.ts` in the repository.
They are not final (decision Q-1), so expect them to change in one pass.

MIT licence.
