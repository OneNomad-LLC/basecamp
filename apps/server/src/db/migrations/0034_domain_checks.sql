ALTER TABLE "domain" ADD COLUMN "last_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "domain" ADD COLUMN "last_check_passed" boolean;--> statement-breakpoint
ALTER TABLE "domain" ADD COLUMN "last_check_found" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "domain" ADD COLUMN "last_check_message" text;--> statement-breakpoint
ALTER TABLE "domain" ADD COLUMN "misconfigured_since" timestamp with time zone;--> statement-breakpoint
-- A project channel that heard about every event keeps doing so: the new domain event joins the project channels that had all four (a channel that chose some does not get it, and a server channel never does: the event belongs to a project).
UPDATE "notification_channel" SET "events" = array_append("events", 'domain.misconfigured') WHERE "project_id" IS NOT NULL AND "events" @> ARRAY['deploy.failed','app.down','cron.failed','backup.failed'] AND NOT ('domain.misconfigured' = ANY("events"));
