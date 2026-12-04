CREATE TABLE "github_delivery" (
	"id" text PRIMARY KEY NOT NULL,
	"event" text NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app" ADD COLUMN "previews_from_forks" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "environment" ADD COLUMN "pull_request_number" integer;--> statement-breakpoint
ALTER TABLE "git_installation" ADD COLUMN "removed_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "github_delivery_created_idx" ON "github_delivery" USING btree ("created_at");