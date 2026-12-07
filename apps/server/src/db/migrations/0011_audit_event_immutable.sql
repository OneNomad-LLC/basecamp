ALTER TABLE "audit_event" DROP CONSTRAINT "audit_event_project_id_project_id_fk";--> statement-breakpoint
-- Hand-written: the guard from 0001 allowed one change, nulling project_id for the old foreign key's SET NULL. That key is gone
-- (a project's events keep its id), so now no UPDATE, DELETE or TRUNCATE is allowed, for any role.
CREATE OR REPLACE FUNCTION audit_event_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_event is append-only (% not allowed)', TG_OP USING ERRCODE = 'integrity_constraint_violation';
END;
$$;
