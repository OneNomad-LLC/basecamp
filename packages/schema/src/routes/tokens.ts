import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { idSchema } from "../entities/common.ts";
import { createTokenInputSchema, tokenCreatedSchema, tokenListItemSchema, tokenSchema } from "../entities/token.ts";
import { access, defineRoute, pageOf, pageQueryShape, queryBoolean } from "./define.ts";

// Tokens are managed by signed-in people, or by a token holding the elevated scope `tokens:manage` (Q-8). Such a token can only create tokens
// that hold no more than it does, and can list and revoke only its own user's tokens.
const tokenParams = z.object({ token: idSchema(idPrefixes.token).describe("Token id.") });

export const create = defineRoute({
  operationId: "tokensCreate",
  method: "POST",
  path: "/v1/tokens",
  summary: "Create a token. The secret is in the response and never shown again. A token needs the scope `tokens:manage`, and can only create a token whose scopes, projects and expiry are within its own.",
  access: access.scope("tokens:manage"),
  body: createTokenInputSchema,
  successStatus: 201,
  response: tokenCreatedSchema,
  errors: ["not_found", "validation_failed"], // a project in projectIds that you cannot see; a past expiry, or one later than the creating token's
});

export const list = defineRoute({
  operationId: "tokensList",
  method: "GET",
  path: "/v1/tokens",
  summary: "List your tokens, without secrets. A token needs the scope `tokens:manage`. The owner can pass everyone=true from a browser session to list every token in the organisation, each with its owner.",
  access: access.scope("tokens:manage"),
  query: z.object({
    ...pageQueryShape,
    everyone: queryBoolean("Every token in the organisation, not only yours. Owner only; anyone else gets forbidden.").optional(),
  }),
  response: pageOf(tokenListItemSchema, "TokenListItemPage"),
});

export const revokeCurrent = defineRoute({
  operationId: "tokensRevokeCurrent",
  method: "DELETE",
  path: "/v1/tokens/current",
  summary: "End the access of the token that makes this request: it is revoked and stops working at once, and so are the tokens it created. It needs no scope, and it can only ever end itself. A browser session is refused: use authSignOut. Returns the token with revokedAt set.",
  access: access.token,
  response: tokenSchema,
});

export const revoke = defineRoute({
  operationId: "tokensRevoke",
  method: "DELETE",
  path: "/v1/tokens/{token}",
  summary: "Revoke a token. It stops working at once, and so do the tokens it created (and the ones those created). A token needs the scope `tokens:manage` and can revoke only its own user's tokens. Returns the token with revokedAt set.",
  access: access.scope("tokens:manage"),
  params: tokenParams,
  response: tokenSchema,
});
