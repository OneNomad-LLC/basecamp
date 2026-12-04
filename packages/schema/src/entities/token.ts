import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { openEnum } from "../open-enum.ts";
import { idSchema, timestamp, timestampInput } from "./common.ts";

export const defaultTokenScopes = ["deploy", "logs:read", "rollback"] as const;
export const elevatedTokenScopes = ["delete", "domains", "secrets:read", "tokens:manage", "audit:read", "members:manage", "flags:read", "flags:write"] as const;
export const tokenScopes = [...defaultTokenScopes, ...elevatedTokenScopes] as const;
export const tokenScopeSchema = z.enum(tokenScopes);
export type TokenScope = z.infer<typeof tokenScopeSchema>;

export const tokenOrigins = ["api", "server"] as const;

// Never carries the token hash. The secret is returned once, on creation, by tokenCreatedSchema.
export const tokenSchema = z.object({
  id: idSchema(idPrefixes.token),
  organisationId: idSchema(idPrefixes.organisation),
  userId: idSchema(idPrefixes.user),
  name: z.string().min(1).max(100),
  scopes: z.array(openEnum(tokenScopes)).min(1),
  projectIds: z.array(idSchema(idPrefixes.project)).nullable(), // null means every project the user can reach
  createdFrom: openEnum(tokenOrigins), // "server" for tokens made by the server-only command
  createdAt: timestamp,
  lastUsedAt: timestamp.nullable(),
  expiresAt: timestamp.nullable(),
  revokedAt: timestamp.nullable(),
}).meta({ id: "Token" });
export type Token = z.infer<typeof tokenSchema>;

// A token in a list: with the person it acts for, so the owner's view of everyone's tokens says whose each is.
export const tokenListItemSchema = tokenSchema.extend({
  owner: z.object({ id: idSchema(idPrefixes.user), email: z.string() }),
}).meta({ id: "TokenListItem" });
export type TokenListItem = z.infer<typeof tokenListItemSchema>;

export const createTokenInputSchema = z.object({
  name: tokenSchema.shape.name,
  // A request: strict. A client may only ask for a scope this server version lists.
  scopes: z.array(tokenScopeSchema).min(1).default([...defaultTokenScopes]),
  projectIds: tokenSchema.shape.projectIds.default(null),
  expiresAt: timestampInput.nullable().default(null),
}).meta({ id: "CreateTokenInput" });
export type CreateTokenInput = z.infer<typeof createTokenInputSchema>;

export const tokenCreatedSchema = tokenSchema.extend({ secret: z.string().min(1).describe("The token itself, shown once. Send it as `Authorization: Bearer <secret>`.") }).meta({ id: "TokenCreated" });
export type TokenCreated = z.infer<typeof tokenCreatedSchema>;
