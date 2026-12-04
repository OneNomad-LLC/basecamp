ALTER TABLE "app" ADD COLUMN "skew_protection_minutes" integer DEFAULT 60 NOT NULL;--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN "kept_until" timestamp with time zone;