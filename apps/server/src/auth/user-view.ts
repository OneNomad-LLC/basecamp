import { userSchema } from "@onenomad/schema/entities/user";
import type { user } from "../db/schema.ts";

/** The API shape of a user row. Never carries the password hash or the two-factor secret. */
export const toUser = (r: typeof user.$inferSelect) => userSchema.parse({
  id: r.id, organisationId: r.organisationId, email: r.email, isOwner: r.isOwner,
  twoFactorEnabled: r.twoFactorEnabled, createdAt: r.createdAt.toISOString(),
});
