import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { openEnum } from "../open-enum.ts";
import { idSchema, timestamp } from "./common.ts";
import { projectRoleSchema, projectRoles } from "./project-role.ts";

// An invite is a single-use link that gives a person a login (or adds an existing login to projects), with a role on each project.
// The link carries the secret after `#`; only its hash is stored. See routes/invites.ts.

const inviteProjectSchema = z.object({
  project: z.object({ id: idSchema(idPrefixes.project), slug: z.string(), name: z.string() }).meta({ id: "InviteProjectRef" }),
  role: openEnum(projectRoles),
}).meta({ id: "InviteProject" });

export const inviteSchema = z.object({
  id: idSchema(idPrefixes.invite),
  email: z.email(),
  projects: z.array(inviteProjectSchema),
  createdBy: z.object({ id: idSchema(idPrefixes.user), email: z.string() }).nullable().describe("Who made the invite. Null once that person has been removed."),
  createdAt: timestamp,
  expiresAt: timestamp,
}).meta({ id: "Invite" });
export type Invite = z.infer<typeof inviteSchema>;

export const createInviteInputSchema = z.object({
  email: z.email().max(254),
  projects: z.array(z.object({
    project: z.string().min(1).max(100).describe("A project's slug or id."),
    role: projectRoleSchema,
  })).min(1).max(20).describe("The projects to join and the role on each. An admin may invite to their own projects, as developer or viewer; the owner to any project, as any role."),
}).meta({ id: "CreateInviteInput" });
export type CreateInviteInput = z.infer<typeof createInviteInputSchema>;

export const inviteCreatedSchema = inviteSchema.extend({
  link: z.string().describe("The invite link, with its secret after `#`. Shown once, never again. Send it to the person; there is no email."),
}).meta({ id: "InviteCreated" });
export type InviteCreated = z.infer<typeof inviteCreatedSchema>;

export const invitePreviewSchema = z.object({
  email: z.email(),
  organisationName: z.string(),
  accountExists: z.boolean().describe("True when this email already has a login here: accepting then needs that login's password and adds the projects to it."),
  projects: z.array(z.object({ name: z.string(), slug: z.string(), role: openEnum(projectRoles) }).meta({ id: "InvitePreviewProject" })),
  expiresAt: timestamp,
}).meta({ id: "InvitePreview" });
export type InvitePreview = z.infer<typeof invitePreviewSchema>;
