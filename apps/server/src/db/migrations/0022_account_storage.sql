-- Account storage (task 8.3): databases and buckets belong to the account, not a project. Names must now be unique in the organisation, so a name that two
-- projects both used is renamed first: the older keeps its name, each later one gets "-2", "-3", ... (the name, and for a database the slug apps reach it by).
-- Each rename is reported as a NOTICE, which the server prints when it applies this migration. A renamed database that was running is recreated, because its
-- host name on the private network is its slug; that restarts it for a few seconds.
DO $$
DECLARE r record; n integer; candidate text;
BEGIN
  FOR r IN
    SELECT s.id, s.organisation_id, s.slug, s.name, s.status, p.slug AS project_slug
    FROM (SELECT *, row_number() OVER (PARTITION BY organisation_id, slug ORDER BY created_at, id) AS rn FROM "service") s
    JOIN "project" p ON p.id = s.project_id
    WHERE s.rn > 1 ORDER BY s.organisation_id, s.created_at, s.id
  LOOP
    n := 2;
    LOOP
      candidate := r.slug || '-' || n;
      EXIT WHEN NOT EXISTS (SELECT 1 FROM "service" WHERE organisation_id = r.organisation_id AND slug = candidate);
      n := n + 1;
    END LOOP;
    UPDATE "service" SET slug = candidate, name = r.name || ' ' || n, updated_at = now(), status = CASE WHEN r.status = 'running' THEN 'creating' ELSE r.status END WHERE id = r.id;
    IF r.status = 'running' THEN
      INSERT INTO "job" (id, organisation_id, type, payload) VALUES ('job_' || substr(md5(random()::text || clock_timestamp()::text), 1, 26), r.organisation_id, 'provision_service', jsonb_build_object('serviceId', r.id));
    END IF;
    RAISE NOTICE 'Account storage: the database % of project % is now called % (its name was already used in the account).', r.slug, r.project_slug, candidate;
  END LOOP;
  FOR r IN
    SELECT b.id, b.organisation_id, b.name, p.slug AS project_slug
    FROM (SELECT *, row_number() OVER (PARTITION BY organisation_id, name ORDER BY created_at, id) AS rn FROM "bucket") b
    JOIN "project" p ON p.id = b.project_id
    WHERE b.rn > 1 ORDER BY b.organisation_id, b.created_at, b.id
  LOOP
    n := 2;
    LOOP
      candidate := r.name || '-' || n;
      EXIT WHEN NOT EXISTS (SELECT 1 FROM "bucket" WHERE organisation_id = r.organisation_id AND name = candidate);
      n := n + 1;
    END LOOP;
    UPDATE "bucket" SET name = candidate, updated_at = now() WHERE id = r.id;
    RAISE NOTICE 'Account storage: the bucket % of project % is now called % (its name was already used in the account).', r.name, r.project_slug, candidate;
  END LOOP;
END $$;
--> statement-breakpoint
ALTER TABLE "bucket" DROP CONSTRAINT "bucket_project_id_project_id_fk";
--> statement-breakpoint
ALTER TABLE "service" DROP CONSTRAINT "service_project_id_project_id_fk";
--> statement-breakpoint
DROP INDEX "bucket_project_name_uq";--> statement-breakpoint
DROP INDEX "service_project_slug_uq";--> statement-breakpoint
ALTER TABLE "bucket_attachment" ADD COLUMN "in_production" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "bucket_attachment" ADD COLUMN "in_preview" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "bucket_attachment" ADD COLUMN "sensitive" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "service_attachment" ADD COLUMN "in_production" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "service_attachment" ADD COLUMN "in_preview" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "service_attachment" ADD COLUMN "sensitive" boolean DEFAULT true NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "bucket_org_name_uq" ON "bucket" USING btree ("organisation_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "service_org_slug_uq" ON "service" USING btree ("organisation_id","slug");--> statement-breakpoint
ALTER TABLE "bucket" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "service" DROP COLUMN "project_id";