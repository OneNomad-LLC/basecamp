ALTER TABLE "deployment" ADD COLUMN "commit_sha" text;--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN "commit_message" text;--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN "commit_author" text;--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN "repository" text;