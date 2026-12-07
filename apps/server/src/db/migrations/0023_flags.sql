CREATE TABLE "flag" (
	"id" text PRIMARY KEY NOT NULL,
	"organisation_id" text NOT NULL,
	"project_id" text NOT NULL,
	"slug" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"type" text NOT NULL,
	"variants" jsonb NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "flag_environment" (
	"flag_id" text NOT NULL,
	"environment" text NOT NULL,
	"organisation_id" text NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"off_variant" text NOT NULL,
	"fallthrough" text NOT NULL,
	"rules" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"rollout" jsonb,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "flag_environment_flag_id_environment_pk" PRIMARY KEY("flag_id","environment")
);
--> statement-breakpoint
CREATE TABLE "flag_token" (
	"app_id" text NOT NULL,
	"environment" text NOT NULL,
	"organisation_id" text NOT NULL,
	"project_id" text NOT NULL,
	"token_hash" text NOT NULL,
	"secret" text NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"rotated_at" timestamp with time zone,
	CONSTRAINT "flag_token_app_id_environment_pk" PRIMARY KEY("app_id","environment")
);
--> statement-breakpoint
ALTER TABLE "flag" ADD CONSTRAINT "flag_organisation_id_organisation_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisation"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flag" ADD CONSTRAINT "flag_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flag_environment" ADD CONSTRAINT "flag_environment_flag_id_flag_id_fk" FOREIGN KEY ("flag_id") REFERENCES "public"."flag"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flag_environment" ADD CONSTRAINT "flag_environment_organisation_id_organisation_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisation"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flag_token" ADD CONSTRAINT "flag_token_app_id_app_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."app"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flag_token" ADD CONSTRAINT "flag_token_organisation_id_organisation_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisation"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flag_token" ADD CONSTRAINT "flag_token_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "flag_project_slug_uq" ON "flag" USING btree ("project_id","slug");--> statement-breakpoint
CREATE INDEX "flag_org_idx" ON "flag" USING btree ("organisation_id");--> statement-breakpoint
CREATE INDEX "flag_environment_org_idx" ON "flag_environment" USING btree ("organisation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "flag_token_hash_uq" ON "flag_token" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "flag_token_org_idx" ON "flag_token" USING btree ("organisation_id");