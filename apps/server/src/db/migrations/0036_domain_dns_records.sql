CREATE TABLE "domain_dns_record" (
	"id" text PRIMARY KEY NOT NULL,
	"organisation_id" text NOT NULL,
	"domain_id" text NOT NULL,
	"connection_id" text NOT NULL,
	"zone" text NOT NULL,
	"provider_record_id" text NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"value" text NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "domain_dns_record" ADD CONSTRAINT "domain_dns_record_organisation_id_organisation_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisation"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "domain_dns_record" ADD CONSTRAINT "domain_dns_record_domain_id_domain_id_fk" FOREIGN KEY ("domain_id") REFERENCES "public"."domain"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "domain_dns_record" ADD CONSTRAINT "domain_dns_record_connection_id_dns_connection_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."dns_connection"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "domain_dns_record_domain_idx" ON "domain_dns_record" USING btree ("domain_id");