CREATE TABLE "service" (
	"id" text PRIMARY KEY NOT NULL,
	"organisation_id" text NOT NULL,
	"project_id" text NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"version" text NOT NULL,
	"status" text DEFAULT 'creating' NOT NULL,
	"status_reason" text,
	"memory_mb" integer NOT NULL,
	"public_access" boolean DEFAULT false NOT NULL,
	"public_port" integer,
	"credentials" text NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"actor_type" text NOT NULL,
	"actor_user_id" text,
	"actor_token_id" text
);
--> statement-breakpoint
CREATE TABLE "service_attachment" (
	"service_id" text NOT NULL,
	"app_id" text NOT NULL,
	"organisation_id" text NOT NULL,
	"variable" text NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "service_attachment_service_id_app_id_pk" PRIMARY KEY("service_id","app_id")
);
--> statement-breakpoint
ALTER TABLE "service" ADD CONSTRAINT "service_organisation_id_organisation_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisation"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service" ADD CONSTRAINT "service_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service" ADD CONSTRAINT "service_actor_user_id_user_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service" ADD CONSTRAINT "service_actor_token_id_token_id_fk" FOREIGN KEY ("actor_token_id") REFERENCES "public"."token"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_attachment" ADD CONSTRAINT "service_attachment_service_id_service_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."service"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_attachment" ADD CONSTRAINT "service_attachment_app_id_app_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."app"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_attachment" ADD CONSTRAINT "service_attachment_organisation_id_organisation_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisation"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "service_project_slug_uq" ON "service" USING btree ("project_id","slug");--> statement-breakpoint
CREATE INDEX "service_org_idx" ON "service" USING btree ("organisation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "service_attachment_app_variable_uq" ON "service_attachment" USING btree ("app_id","variable");