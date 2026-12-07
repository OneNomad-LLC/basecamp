ALTER TABLE "project" ADD COLUMN "protection_mode" text DEFAULT 'off' NOT NULL;--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "protection_method" text DEFAULT 'signin' NOT NULL;--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "protection_password_hash" text;--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "protection_updated_at" timestamp (3) with time zone;