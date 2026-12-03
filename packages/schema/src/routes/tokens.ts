import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { idSchema } from "../entities/common.ts";
import { createTokenInputSchema, tokenCreatedSchema, tokenSchema } from "../entities/token.ts";
import { access, defineRoute, pageOf, pageQueryShape } from "./define.ts";

// Tokens are managed by signed-in people only, so a token can never mint a more powerful token.
const tokenParams = z.object({ tokenId: idSchema(idPrefixes.token) });

export const create = defineRoute({
  operationId: "tokensCreate",
  method: "POST",
  path: "/v1/tokens",
  summary: "Create a token. The secret is in the response and never shown again.",
  access: access.session,
  body: createTokenInputSchema,
  successStatus: 201,
  response: tokenCreatedSchema,
});

export const list = defineRoute({
  operationId: "tokensList",
  method: "GET",
  path: "/v1/tokens",
  summary: "List your tokens, without secrets.",
  access: access.session,
  query: z.object(pageQueryShape),
  response: pageOf(tokenSchema),
});

export const revoke = defineRoute({
  operationId: "tokensRevoke",
  method: "DELETE",
  path: "/v1/tokens/{tokenId}",
  summary: "Revoke a token. It stops working at once. Returns the token with revokedAt set.",
  access: access.session,
  params: tokenParams,
  response: tokenSchema,
});
