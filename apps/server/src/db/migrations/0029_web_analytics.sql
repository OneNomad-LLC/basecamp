CREATE TABLE "analytics_daily" (
	"app_id" text NOT NULL,
	"environment_id" text NOT NULL,
	"day" date NOT NULL,
	"path" text NOT NULL,
	"referrer" text DEFAULT '' NOT NULL,
	"utm_source" text DEFAULT '' NOT NULL,
	"utm_medium" text DEFAULT '' NOT NULL,
	"utm_campaign" text DEFAULT '' NOT NULL,
	"country" text DEFAULT '' NOT NULL,
	"device" text NOT NULL,
	"browser" text NOT NULL,
	"os" text NOT NULL,
	"views" integer NOT NULL,
	"visitors" integer NOT NULL,
	"bounces" integer NOT NULL,
	CONSTRAINT "analytics_daily_pk" PRIMARY KEY("app_id","environment_id","day","path","referrer","utm_source","utm_medium","utm_campaign","country","device","browser","os")
);
--> statement-breakpoint
CREATE TABLE "analytics_salt" (
	"day" date PRIMARY KEY NOT NULL,
	"salt" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "analytics_total" (
	"app_id" text NOT NULL,
	"environment_id" text NOT NULL,
	"grain" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"views" integer NOT NULL,
	"visitors" integer NOT NULL,
	"bounces" integer NOT NULL,
	CONSTRAINT "analytics_total_pk" PRIMARY KEY("app_id","environment_id","grain","at")
);
--> statement-breakpoint
CREATE TABLE "analytics_view" (
	"app_id" text NOT NULL,
	"environment_id" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"visitor" text NOT NULL,
	"path" text NOT NULL,
	"referrer" text DEFAULT '' NOT NULL,
	"utm_source" text DEFAULT '' NOT NULL,
	"utm_medium" text DEFAULT '' NOT NULL,
	"utm_campaign" text DEFAULT '' NOT NULL,
	"country" text DEFAULT '' NOT NULL,
	"device" text NOT NULL,
	"browser" text NOT NULL,
	"os" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "analytics_visitor_daily" (
	"app_id" text NOT NULL,
	"environment_id" text NOT NULL,
	"day" date NOT NULL,
	"country" text DEFAULT '' NOT NULL,
	"device" text NOT NULL,
	"browser" text NOT NULL,
	"os" text NOT NULL,
	"views" integer NOT NULL,
	"visitors" integer NOT NULL,
	"bounces" integer NOT NULL,
	CONSTRAINT "analytics_visitor_daily_pk" PRIMARY KEY("app_id","environment_id","day","country","device","browser","os")
);
--> statement-breakpoint
ALTER TABLE "app" ADD COLUMN "analytics_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "analytics_daily" ADD CONSTRAINT "analytics_daily_app_id_app_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."app"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analytics_daily" ADD CONSTRAINT "analytics_daily_environment_id_environment_id_fk" FOREIGN KEY ("environment_id") REFERENCES "public"."environment"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analytics_total" ADD CONSTRAINT "analytics_total_app_id_app_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."app"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analytics_total" ADD CONSTRAINT "analytics_total_environment_id_environment_id_fk" FOREIGN KEY ("environment_id") REFERENCES "public"."environment"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analytics_view" ADD CONSTRAINT "analytics_view_app_id_app_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."app"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analytics_view" ADD CONSTRAINT "analytics_view_environment_id_environment_id_fk" FOREIGN KEY ("environment_id") REFERENCES "public"."environment"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analytics_visitor_daily" ADD CONSTRAINT "analytics_visitor_daily_app_id_app_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."app"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analytics_visitor_daily" ADD CONSTRAINT "analytics_visitor_daily_environment_id_environment_id_fk" FOREIGN KEY ("environment_id") REFERENCES "public"."environment"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "analytics_daily_day_idx" ON "analytics_daily" USING btree ("day");--> statement-breakpoint
CREATE INDEX "analytics_total_at_idx" ON "analytics_total" USING btree ("at");--> statement-breakpoint
CREATE INDEX "analytics_view_app_at_idx" ON "analytics_view" USING btree ("app_id","at");--> statement-breakpoint
CREATE INDEX "analytics_view_at_idx" ON "analytics_view" USING btree ("at");--> statement-breakpoint
CREATE INDEX "analytics_visitor_daily_day_idx" ON "analytics_visitor_daily" USING btree ("day");