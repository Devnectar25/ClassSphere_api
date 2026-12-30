-- ============================================================================
-- ClassSphere Migration: 045_account_contexts.sql
-- Separate sign-ins per academy context.
--
-- One email address can now have one sign-in per academy and portal: a parent account in an Education academy and a
-- coach account in a Sports academy are two rows of identity_app.users with their own password hash, memberships and
-- sessions. The context of a row is (account_tenant_id, account_portal):
--   account_portal 'staff'  = owner, branch manager, finance, coach or instructor, staff of that academy
--   account_portal 'parent' = parent (and student) portal of that academy
-- Rows created before this migration keep NULL / NULL ("global" accounts): they keep their password and every
-- academy they already open, and are still the account used for those academies and portals.
-- Email uniqueness: one row per (lower(email), context), and at most one global row per email.
-- Idempotent.
-- ============================================================================

ALTER TABLE identity_app.users ADD COLUMN IF NOT EXISTS account_tenant_id UUID;
ALTER TABLE identity_app.users ADD COLUMN IF NOT EXISTS account_portal VARCHAR(10);

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_users_account_context') THEN
        ALTER TABLE identity_app.users ADD CONSTRAINT ck_users_account_context CHECK (
            (account_tenant_id IS NULL AND account_portal IS NULL)
            OR (account_tenant_id IS NOT NULL AND account_portal IN ('staff', 'parent')));
    END IF;
END $$;

-- The global rule "one sign-in per email" goes: the column UNIQUE of 002 and the lower(email) index of 004
DO $$
DECLARE
    r RECORD;
BEGIN
    FOR r IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        JOIN pg_attribute a ON a.attrelid = t.oid AND a.attname = 'email'
        WHERE n.nspname = 'identity_app' AND t.relname = 'users' AND c.contype = 'u' AND c.conkey = ARRAY[a.attnum]
    LOOP
        EXECUTE format('ALTER TABLE identity_app.users DROP CONSTRAINT %I', r.conname);
    END LOOP;
END $$;

DROP INDEX IF EXISTS identity_app.idx_users_email_lower;

CREATE UNIQUE INDEX IF NOT EXISTS ux_users_email_context ON identity_app.users (
    lower(email),
    COALESCE(account_tenant_id, '00000000-0000-0000-0000-000000000000'::uuid),
    COALESCE(account_portal, ''));

CREATE INDEX IF NOT EXISTS ix_users_account_tenant ON identity_app.users (account_tenant_id) WHERE account_tenant_id IS NOT NULL;
