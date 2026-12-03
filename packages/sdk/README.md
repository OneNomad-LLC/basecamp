# @nomad-deploy/sdk

A typed client for the server's HTTP API. It checks every answer against the shared schema, so a server that
has drifted from the client fails loudly instead of returning wrong data.

## Install

```sh
npm install @nomad-deploy/sdk
```

Needs Node 24 or newer.

## Example

```js
import { createClient } from "@nomad-deploy/sdk/client";

const nd = createClient({ baseUrl: "https://deploy.example.com", token: process.env.ND_TOKEN });
const health = await nd.healthGet();
console.log(health.version, health.status);
```

Calls that change something accept `{ dryRun: true }` and return the plan instead of acting. Errors are
`NomadApiError` and friends, importable from `@nomad-deploy/sdk/errors`.

## Names

The product name, environment variable prefix and package scope are placeholders (decision Q-1). In the
repository they come from `packages/schema/src/brand.ts`.

MIT licence.
