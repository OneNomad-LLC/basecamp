CREATE TABLE "host_sample" (
	"at" timestamp with time zone PRIMARY KEY NOT NULL,
	"cpu" double precision NOT NULL,
	"mem_used" bigint NOT NULL,
	"mem_total" bigint NOT NULL,
	"disk_free" bigint NOT NULL,
	"disk_total" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "usage_hourly" (
	"deployment_id" text NOT NULL,
	"hour" timestamp with time zone NOT NULL,
	"app_id" text NOT NULL,
	"environment_id" text NOT NULL,
	"samples" integer NOT NULL,
	"cpu_avg" double precision NOT NULL,
	"cpu_max" double precision NOT NULL,
	"mem_avg" double precision NOT NULL,
	"mem_max" bigint NOT NULL,
	"mem_limit" bigint NOT NULL,
	"net_rx_avg" double precision NOT NULL,
	"net_tx_avg" double precision NOT NULL,
	"blk_r_avg" double precision NOT NULL,
	"blk_w_avg" double precision NOT NULL,
	"disk_avg" double precision,
	CONSTRAINT "usage_hourly_deployment_id_hour_pk" PRIMARY KEY("deployment_id","hour")
);
--> statement-breakpoint
CREATE TABLE "usage_sample" (
	"deployment_id" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"app_id" text NOT NULL,
	"environment_id" text NOT NULL,
	"cpu" double precision NOT NULL,
	"mem" bigint NOT NULL,
	"mem_limit" bigint NOT NULL,
	"net_rx" bigint NOT NULL,
	"net_tx" bigint NOT NULL,
	"blk_r" bigint NOT NULL,
	"blk_w" bigint NOT NULL,
	"disk" bigint,
	CONSTRAINT "usage_sample_deployment_id_at_pk" PRIMARY KEY("deployment_id","at")
);
--> statement-breakpoint
ALTER TABLE "usage_hourly" ADD CONSTRAINT "usage_hourly_app_id_app_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."app"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_hourly" ADD CONSTRAINT "usage_hourly_environment_id_environment_id_fk" FOREIGN KEY ("environment_id") REFERENCES "public"."environment"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_sample" ADD CONSTRAINT "usage_sample_app_id_app_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."app"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_sample" ADD CONSTRAINT "usage_sample_environment_id_environment_id_fk" FOREIGN KEY ("environment_id") REFERENCES "public"."environment"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "usage_hourly_app_hour_idx" ON "usage_hourly" USING btree ("app_id","hour");--> statement-breakpoint
CREATE INDEX "usage_hourly_hour_idx" ON "usage_hourly" USING btree ("hour");--> statement-breakpoint
CREATE INDEX "usage_sample_app_at_idx" ON "usage_sample" USING btree ("app_id","at");--> statement-breakpoint
CREATE INDEX "usage_sample_at_idx" ON "usage_sample" USING btree ("at");