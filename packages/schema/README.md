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

## Names

The product name, command name and package scope are placeholders that live in `src/brand.ts` in the repository.
They are not final (decision Q-1), so expect them to change in one pass.

MIT licence.
