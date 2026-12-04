CREATE TABLE "app_event" (
	"id" text PRIMARY KEY NOT NULL,
	"organisation_id" text NOT NULL,
	"project_id" text NOT NULL,
	"app_id" text,
	"type" text NOT NULL,
	"subject_id" text,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"handled_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "cron_job" (
	"id" text PRIMARY KEY NOT NULL,
	"organisation_id" text NOT NULL,
	"app_id" text NOT NULL,
	"schedule" text NOT NULL,
	"time_zone" text DEFAULT 'UTC' NOT NULL,
	"path" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"source" text DEFAULT 'api' NOT NULL,
	"timeout_seconds" integer DEFAULT 60 NOT NULL,
	"next_run_at" timestamp with time zone,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"actor_type" text NOT NULL,
	"actor_user_id" text,
	"actor_token_id" text
);
--> statement-breakpoint
CREATE TABLE "cron_run" (
	"id" text PRIMARY KEY NOT NULL,
	"organisation_id" text NOT NULL,
	"job_id" text NOT NULL,
	"scheduled_for" timestamp (3) with time zone NOT NULL,
	"started_at" timestamp (3) with time zone NOT NULL,
	"finished_at" timestamp (3) with time zone,
	"duration_ms" integer,
	"status_code" integer,
	"outcome" text NOT NULL,
	"error" text,
	"trigger" text NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cron_secret" (
	"app_id" text PRIMARY KEY NOT NULL,
	"organisation_id" text NOT NULL,
	"secret" text NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"rotated_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "scheduler_lease" (
	"name" text PRIMARY KEY NOT NULL,
	"holder" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app_event" ADD CONSTRAINT "app_event_organisation_id_organisation_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisation"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_event" ADD CONSTRAINT "app_event_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_event" ADD CONSTRAINT "app_event_app_id_app_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."app"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cron_job" ADD CONSTRAINT "cron_job_organisation_id_organisation_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisation"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cron_job" ADD CONSTRAINT "cron_job_app_id_app_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."app"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cron_job" ADD CONSTRAINT "cron_job_actor_user_id_user_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cron_job" ADD CONSTRAINT "cron_job_actor_token_id_token_id_fk" FOREIGN KEY ("actor_token_id") REFERENCES "public"."token"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cron_run" ADD CONSTRAINT "cron_run_organisation_id_organisation_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisation"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cron_run" ADD CONSTRAINT "cron_run_job_id_cron_job_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."cron_job"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cron_secret" ADD CONSTRAINT "cron_secret_app_id_app_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."app"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cron_secret" ADD CONSTRAINT "cron_secret_organisation_id_organisation_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisation"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "app_event_unhandled_idx" ON "app_event" USING btree ("created_at") WHERE "app_event"."handled_at" is null;--> statement-breakpoint
CREATE INDEX "app_event_org_idx" ON "app_event" USING btree ("organisation_id");--> statement-breakpoint
CREATE INDEX "cron_job_app_idx" ON "cron_job" USING btree ("app_id");--> statement-breakpoint
CREATE INDEX "cron_job_due_idx" ON "cron_job" USING btree ("next_run_at") WHERE "cron_job"."enabled";--> statement-breakpoint
CREATE INDEX "cron_job_org_idx" ON "cron_job" USING btree ("organisation_id");--> statement-breakpoint
CREATE INDEX "cron_run_job_created_idx" ON "cron_run" USING btree ("job_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "cron_run_created_idx" ON "cron_run" USING btree ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "cron_run_one_running_uq" ON "cron_run" USING btree ("job_id") WHERE "cron_run"."outcome" = 'running';--> statement-breakpoint
CREATE INDEX "cron_secret_org_idx" ON "cron_secret" USING btree ("organisation_id");