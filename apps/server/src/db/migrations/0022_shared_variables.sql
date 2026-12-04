CREATE TABLE "shared_env_var" (
	"id" text PRIMARY KEY NOT NULL,
	"organisation_id" text NOT NULL,
	"key" text NOT NULL,
	"value" text NOT NULL,
	"secret" boolean DEFAULT false NOT NULL,
	"environments" text[] NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"actor_type" text NOT NULL,
	"actor_user_id" text,
	"actor_token_id" text
);
--> statement-breakpoint
CREATE TABLE "shared_env_var_project" (
	"variable_id" text NOT NULL,
	"project_id" text NOT NULL,
	CONSTRAINT "shared_env_var_project_variable_id_project_id_pk" PRIMARY KEY("variable_id","project_id")
);
--> statement-breakpoint
ALTER TABLE "shared_env_var" ADD CONSTRAINT "shared_env_var_organisation_id_organisation_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisation"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shared_env_var" ADD CONSTRAINT "shared_env_var_actor_user_id_user_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shared_env_var" ADD CONSTRAINT "shared_env_var_actor_token_id_token_id_fk" FOREIGN KEY ("actor_token_id") REFERENCES "public"."token"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shared_env_var_project" ADD CONSTRAINT "shared_env_var_project_variable_id_shared_env_var_id_fk" FOREIGN KEY ("variable_id") REFERENCES "public"."shared_env_var"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shared_env_var_project" ADD CONSTRAINT "shared_env_var_project_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "shared_env_var_org_key_uq" ON "shared_env_var" USING btree ("organisation_id","key");--> statement-breakpoint
CREATE INDEX "shared_env_var_project_project_idx" ON "shared_env_var_project" USING btree ("project_id");