CREATE TABLE "insight_daily" (
	"app_id" text NOT NULL,
	"environment_id" text NOT NULL,
	"day" date NOT NULL,
	"route" text NOT NULL,
	"device" text NOT NULL,
	"deployment_id" text DEFAULT '' NOT NULL,
	"samples" integer NOT NULL,
	"lcp" double precision,
	"inp" double precision,
	"cls" double precision,
	"fcp" double precision,
	"ttfb" double precision,
	"score" smallint,
	CONSTRAINT "insight_daily_pk" PRIMARY KEY("app_id","environment_id","day","route","device","deployment_id")
);
--> statement-breakpoint
CREATE TABLE "insight_sample" (
	"app_id" text NOT NULL,
	"environment_id" text NOT NULL,
	"deployment_id" text DEFAULT '' NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"route" text NOT NULL,
	"device" text NOT NULL,
	"lcp" double precision,
	"inp" double precision,
	"cls" double precision,
	"fcp" double precision,
	"ttfb" double precision
);
--> statement-breakpoint
ALTER TABLE "app" ADD COLUMN "insights_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "insight_daily" ADD CONSTRAINT "insight_daily_app_id_app_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."app"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "insight_daily" ADD CONSTRAINT "insight_daily_environment_id_environment_id_fk" FOREIGN KEY ("environment_id") REFERENCES "public"."environment"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "insight_sample" ADD CONSTRAINT "insight_sample_app_id_app_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."app"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "insight_sample" ADD CONSTRAINT "insight_sample_environment_id_environment_id_fk" FOREIGN KEY ("environment_id") REFERENCES "public"."environment"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "insight_daily_day_idx" ON "insight_daily" USING btree ("day");--> statement-breakpoint
CREATE INDEX "insight_sample_app_at_idx" ON "insight_sample" USING btree ("app_id","at");--> statement-breakpoint
CREATE INDEX "insight_sample_at_idx" ON "insight_sample" USING btree ("at");