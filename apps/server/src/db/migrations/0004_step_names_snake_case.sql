-- C5: deployment step names became snake_case (build, start_container, health_check, switch_traffic). Rows written before hold the
-- old names with spaces, in the steps array and in the step of a stored failure. Plain SQL, safe to run twice.
UPDATE "deployment" SET "steps" = (
  SELECT COALESCE(jsonb_agg(
    CASE WHEN s->>'name' IN ('start container', 'health check', 'switch traffic')
      THEN jsonb_set(s, '{name}', to_jsonb(replace(s->>'name', ' ', '_')))
      ELSE s END
    ORDER BY ord), '[]'::jsonb)
  FROM jsonb_array_elements("deployment"."steps") WITH ORDINALITY AS t(s, ord)
)
WHERE "steps"::text ~ '(start container|health check|switch traffic)';--> statement-breakpoint
UPDATE "deployment" SET "failure" = jsonb_set("failure", '{step}', to_jsonb(replace("failure"->>'step', ' ', '_')))
WHERE "failure" IS NOT NULL AND "failure"->>'step' IN ('start container', 'health check', 'switch traffic');
