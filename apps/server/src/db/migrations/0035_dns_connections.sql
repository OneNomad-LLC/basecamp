CREATE TABLE "dns_connection" (
	"id" text PRIMARY KEY NOT NULL,
	"organisation_id" text NOT NULL,
	"name" text NOT NULL,
	"provider" text NOT NULL,
	"credentials" text NOT NULL,
	"zones" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"zones_checked_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "dns_connection" ADD CONSTRAINT "dns_connection_organisation_id_organisation_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisation"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "dns_connection_name_uq" ON "dns_connection" USING btree ("organisation_id","name");