CREATE TABLE "domain" (
	"id" text PRIMARY KEY NOT NULL,
	"organisation_id" text NOT NULL,
	"app_id" text NOT NULL,
	"hostname" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"verified_at" timestamp (3) with time zone,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "domain" ADD CONSTRAINT "domain_organisation_id_organisation_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisation"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "domain" ADD CONSTRAINT "domain_app_id_app_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."app"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "domain_hostname_uq" ON "domain" USING btree ("hostname");--> statement-breakpoint
CREATE INDEX "domain_app_idx" ON "domain" USING btree ("app_id");--> statement-breakpoint
CREATE INDEX "domain_org_idx" ON "domain" USING btree ("organisation_id");