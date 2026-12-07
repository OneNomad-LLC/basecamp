import { z } from "zod";
import { openEnum } from "../open-enum.ts";
import { timestamp } from "./common.ts";

// Deployment protection (task 10.2, Q-27): a project's apps can ask visitors to sign in with a Basecamp account that is a member of the project, or to type a shared
// password, before the app answers. It covers the previews (every address of a preview environment), or the previews and production (its custom domains too).
// The password is write-only: stored as an Argon2id hash, never shown.

export const protectionModes = ["off", "previews", "all"] as const;
export const protectionMethods = ["signin", "password"] as const;
export const protectionLimits = { passwordMin: 8, passwordMax: 128 } as const;

export const protectionSchema = z.object({
  mode: openEnum(protectionModes).describe("`off`: nothing is protected. `previews`: every preview address is. `all`: previews and production, custom domains included."),
  method: openEnum(protectionMethods).describe("`signin`: a Basecamp account that is a member of the project (the owner counts). `password`: one shared password."),
  passwordSet: z.boolean().describe("Whether a shared password is saved. Only the `password` method uses it; it is never shown."),
  available: z.boolean().describe("Whether this server can enforce protection. False when it was installed before the edge gate existed: upgrade it, then turn protection on. While false, a project's setting has no effect."),
  updatedAt: timestamp.nullable(), // when it was last changed; null when it never was
}).meta({ id: "Protection" });
export type Protection = z.infer<typeof protectionSchema>;

export const updateProtectionInputSchema = z.strictObject({
  mode: z.enum(protectionModes).optional(),
  method: z.enum(protectionMethods).optional(),
  password: z.string().min(protectionLimits.passwordMin).max(protectionLimits.passwordMax).optional().describe("The shared password for the `password` method. Write-only; saving a new one signs out everyone who typed the old one."),
}).meta({ id: "UpdateProtectionInput" });
export type UpdateProtectionInput = z.infer<typeof updateProtectionInputSchema>;
export type ProtectionMode = (typeof protectionModes)[number];
export type ProtectionMethod = (typeof protectionMethods)[number];
