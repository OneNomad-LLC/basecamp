CREATE TABLE "server_update" (
	"organisation_id" text PRIMARY KEY NOT NULL,
	"check_automatically" boolean DEFAULT true NOT NULL,
	"update_automatically" boolean DEFAULT false NOT NULL,
	"checked_at" timestamp (3) with time zone,
	"check_error" text,
	"releases" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"notified_version" text,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "server_update" ADD CONSTRAINT "server_update_organisation_id_organisation_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisation"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- A server channel that hears about the server's failed backups also hears about an update that waits for the owner (a channel that had that switched off does not get it, and a project channel never does: the event belongs to the server).
UPDATE "notification_channel" SET "events" = array_append("events", 'update.waiting') WHERE "project_id" IS NULL AND 'backup.failed' = ANY("events") AND NOT ('update.waiting' = ANY("events"));
