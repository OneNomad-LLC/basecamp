CREATE TABLE "rollout" (
	"id" text PRIMARY KEY NOT NULL,
	"organisation_id" text NOT NULL,
	"app_id" text NOT NULL,
	"environment_id" text NOT NULL,
	"deployment_id" text NOT NULL,
	"previous_deployment_id" text NOT NULL,
	"status" text NOT NULL,
	"stages" jsonb NOT NULL,
	"auto_advance" boolean NOT NULL,
	"stage_index" integer DEFAULT 0 NOT NULL,
	"stage_started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"requests" integer DEFAULT 0 NOT NULL,
	"errors" integer DEFAULT 0 NOT NULL,
	"reason" text,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "app" ADD COLUMN "rollout_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app" ADD COLUMN "rollout_auto_advance" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "app" ADD COLUMN "rollout_stages" jsonb DEFAULT '[{"percent":10,"waitMinutes":5},{"percent":50,"waitMinutes":5}]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "rollout" ADD CONSTRAINT "rollout_organisation_id_organisation_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisation"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rollout" ADD CONSTRAINT "rollout_app_id_app_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."app"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rollout" ADD CONSTRAINT "rollout_environment_id_environment_id_fk" FOREIGN KEY ("environment_id") REFERENCES "public"."environment"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "rollout_deployment_uq" ON "rollout" USING btree ("deployment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "rollout_one_active_uq" ON "rollout" USING btree ("environment_id") WHERE "rollout"."status" in ('progressing', 'held');--> statement-breakpoint
CREATE INDEX "rollout_app_idx" ON "rollout" USING btree ("app_id","created_at" DESC NULLS LAST);