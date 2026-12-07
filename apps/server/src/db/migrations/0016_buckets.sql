CREATE TABLE "bucket" (
	"id" text PRIMARY KEY NOT NULL,
	"organisation_id" text NOT NULL,
	"project_id" text NOT NULL,
	"name" text NOT NULL,
	"alias" text NOT NULL,
	"garage_id" text,
	"public" boolean DEFAULT false NOT NULL,
	"max_size_mb" integer,
	"status" text DEFAULT 'creating' NOT NULL,
	"status_reason" text,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"actor_type" text NOT NULL,
	"actor_user_id" text,
	"actor_token_id" text
);
--> statement-breakpoint
CREATE TABLE "bucket_attachment" (
	"bucket_id" text NOT NULL,
	"app_id" text NOT NULL,
	"organisation_id" text NOT NULL,
	"prefix" text NOT NULL,
	"access_key_id" text NOT NULL,
	"secret" text NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bucket_attachment_bucket_id_app_id_pk" PRIMARY KEY("bucket_id","app_id")
);
--> statement-breakpoint
ALTER TABLE "bucket" ADD CONSTRAINT "bucket_organisation_id_organisation_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisation"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bucket" ADD CONSTRAINT "bucket_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bucket" ADD CONSTRAINT "bucket_actor_user_id_user_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bucket" ADD CONSTRAINT "bucket_actor_token_id_token_id_fk" FOREIGN KEY ("actor_token_id") REFERENCES "public"."token"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bucket_attachment" ADD CONSTRAINT "bucket_attachment_bucket_id_bucket_id_fk" FOREIGN KEY ("bucket_id") REFERENCES "public"."bucket"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bucket_attachment" ADD CONSTRAINT "bucket_attachment_app_id_app_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."app"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bucket_attachment" ADD CONSTRAINT "bucket_attachment_organisation_id_organisation_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisation"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "bucket_project_name_uq" ON "bucket" USING btree ("project_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "bucket_alias_uq" ON "bucket" USING btree ("alias");--> statement-breakpoint
CREATE INDEX "bucket_org_idx" ON "bucket" USING btree ("organisation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "bucket_attachment_app_prefix_uq" ON "bucket_attachment" USING btree ("app_id","prefix");