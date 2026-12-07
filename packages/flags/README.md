# @onenomad/flags

Feature flags for apps deployed with Basecamp. No dependencies.

```ts
import { createFlags } from "@onenomad/flags";

const flags = createFlags(); // reads CAMP_FLAGS_URL and CAMP_FLAGS_TOKEN, which Basecamp sets at deploy
const on = await flags.get("new-checkout", { userId: "u_1", plan: "pro" }, false);
```

Definitions are fetched once, then every five seconds with `If-None-Match`, and evaluated in the app. If the server is unreachable the last good definitions keep answering; before the first answer `get` returns your fallback. Full guide: `docs/guides/flags.md` in the Basecamp repository.
