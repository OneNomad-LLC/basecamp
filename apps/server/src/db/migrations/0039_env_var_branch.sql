DROP INDEX "env_var_app_kind_key_uq";--> statement-breakpoint
ALTER TABLE "env_var" ADD COLUMN "branch" text;--> statement-breakpoint
ALTER TABLE "env_var" ADD CONSTRAINT "env_var_app_kind_key_branch_uq" UNIQUE NULLS NOT DISTINCT("app_id","kind","key","branch");