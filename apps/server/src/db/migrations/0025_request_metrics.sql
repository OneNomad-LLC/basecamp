CREATE TABLE "request_log_cursor" (
	"name" text PRIMARY KEY NOT NULL,
	"inode" text NOT NULL,
	"byte_offset" bigint NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "request_metric" (
	"app_id" text NOT NULL,
	"environment_id" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"route" text NOT NULL,
	"status_class" smallint NOT NULL,
	"requests" integer NOT NULL,
	"bytes" bigint NOT NULL,
	"hist" jsonb NOT NULL,
	CONSTRAINT "request_metric_pk" PRIMARY KEY("app_id","environment_id","at","route","status_class")
);
--> statement-breakpoint
CREATE TABLE "request_metric_hourly" (
	"app_id" text NOT NULL,
	"environment_id" text NOT NULL,
	"hour" timestamp with time zone NOT NULL,
	"route" text NOT NULL,
	"status_class" smallint NOT NULL,
	"requests" integer NOT NULL,
	"bytes" bigint NOT NULL,
	"hist" jsonb NOT NULL,
	CONSTRAINT "request_metric_hourly_pk" PRIMARY KEY("app_id","environment_id","hour","route","status_class")
);
--> statement-breakpoint
ALTER TABLE "request_metric" ADD CONSTRAINT "request_metric_app_id_app_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."app"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_metric" ADD CONSTRAINT "request_metric_environment_id_environment_id_fk" FOREIGN KEY ("environment_id") REFERENCES "public"."environment"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_metric_hourly" ADD CONSTRAINT "request_metric_hourly_app_id_app_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."app"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_metric_hourly" ADD CONSTRAINT "request_metric_hourly_environment_id_environment_id_fk" FOREIGN KEY ("environment_id") REFERENCES "public"."environment"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "request_metric_at_idx" ON "request_metric" USING btree ("at");--> statement-breakpoint
CREATE INDEX "request_metric_hourly_hour_idx" ON "request_metric_hourly" USING btree ("hour");