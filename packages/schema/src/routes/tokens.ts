import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { idSchema } from "../entities/common.ts";
import { createTokenInputSchema, tokenCreatedSchema, tokenListItemSchema, tokenSchema } from "../entities/token.ts";
import { access, defineRoute, pageOf, pageQueryShape, queryBoolean } from "./define.ts";

// Tokens are managed by signed-in people only, so a token can never mint a more powerful token.
const tokenParams = z.object({ token: idSchema(idPrefixes.token).describe("Token id.") });

export const create = defineRoute({
  operationId: "tokensCreate",
  method: "POST",
  path: "/v1/tokens",
  summary: "Create a token. The secret is in the response and never shown again.",
  access: access.session,
  body: createTokenInputSchema,
  successStatus: 201,
  response: tokenCreatedSchema,
  errors: ["not_found"], // a project in projectIds that you cannot see
});

export const list = defineRoute({
  operationId: "tokensList",
  method: "GET",
  path: "/v1/tokens",
  summary: "List your tokens, without secrets. The owner can pass everyone=true to list every token in the organisation, each with its owner.",
  access: access.session,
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
  summary: "End the access of the token that makes this request: it is revoked and stops working at once. It needs no scope, and it can only ever end itself. A browser session is refused: use authSignOut. Returns the token with revokedAt set.",
  access: access.token,
  response: tokenSchema,
});

export const revoke = defineRoute({
  operationId: "tokensRevoke",
  method: "DELETE",
  path: "/v1/tokens/{token}",
  summary: "Revoke a token. It stops working at once. Returns the token with revokedAt set.",
  access: access.session,
  params: tokenParams,
  response: tokenSchema,
});
