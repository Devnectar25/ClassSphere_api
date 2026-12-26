-- ClassSphere Migration: 039_schema_integrity.sql
-- Integrity and performance hardening found by the 2026-12-22 schema audit
-- (see Project Root/DATABASE_ARCHITECTURE.md). No new tables, no data changes, nothing dropped but
-- five redundant indexes. Idempotent: every script is re-run on each migrate.
--
-- 1. Relationships that were missing a foreign key.
--    A key is added NOT VALID when existing rows already break it, so the migration never fails
--    on old data; new and changed rows are still checked. VALIDATE CONSTRAINT can be run later.
-- 2. Indexes on foreign-key columns used for lookups and joins (student, batch, enrollment, invoice ...).
-- 3. updated_at on tables whose rows are edited, kept current by a trigger.
-- 4. Indexes that duplicated a UNIQUE constraint's own index are dropped.

-- ---------------------------------------------------------------- 1. foreign keys
CREATE OR REPLACE FUNCTION pg_temp.add_fk(p_table TEXT, p_name TEXT, p_column TEXT, p_ref TEXT, p_on_delete TEXT)
RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE
    v_ref_table TEXT := split_part(p_ref, '(', 1);
    v_ref_col TEXT := rtrim(split_part(p_ref, '(', 2), ')');
    v_orphans BOOLEAN;
BEGIN
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = p_name AND conrelid = p_table::regclass) THEN
        RETURN;
    END IF;
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %s c WHERE c.%I IS NOT NULL AND NOT EXISTS (SELECT 1 FROM %s r WHERE r.%I = c.%I))',
        p_table, p_column, v_ref_table, v_ref_col, p_column) INTO v_orphans;
    EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES %s ON DELETE %s%s',
        p_table, p_name, p_column, p_ref, p_on_delete, CASE WHEN v_orphans THEN ' NOT VALID' ELSE '' END);
    IF v_orphans THEN
        RAISE NOTICE '% added NOT VALID: existing rows point to missing %', p_name, p_ref;
    END IF;
END $$;

-- Staff attendance was created at runtime without any keys (migration 034 copied it as it was)
SELECT pg_temp.add_fk('tenant.staff_attendance_records', 'fk_staff_attendance_tenant', 'tenant_id', 'tenant.organizations(tenant_id)', 'CASCADE');
SELECT pg_temp.add_fk('tenant.staff_attendance_records', 'fk_staff_attendance_branch', 'branch_id', 'tenant.branches(branch_id)', 'SET NULL');
SELECT pg_temp.add_fk('tenant.staff_attendance_records', 'fk_staff_attendance_user', 'user_id', 'identity_app.users(user_id)', 'CASCADE');
-- Subject-wise attendance (migration 034) and plan ← transfer link (migration 019)
SELECT pg_temp.add_fk('academics.attendance_records', 'fk_attendance_subject', 'subject_id', 'academics.course_subjects(subject_id)', 'SET NULL');
SELECT pg_temp.add_fk('billing.enrollment_fee_plans', 'fk_enrollment_fee_plans_transfer', 'transfer_id', 'billing.course_transfers(transfer_id)', 'SET NULL');
-- Platform billing rows: a subscription goes with its academy (as payouts and refunds already do);
-- a registration payment is kept for the platform's books and only loses the link.
SELECT pg_temp.add_fk('platform.subscriptions', 'fk_subscriptions_tenant', 'tenant_id', 'tenant.organizations(tenant_id)', 'CASCADE');
SELECT pg_temp.add_fk('platform.registration_payments', 'fk_registration_payments_tenant', 'tenant_id', 'tenant.organizations(tenant_id)', 'SET NULL');
SELECT pg_temp.add_fk('platform.refunds', 'fk_refunds_registration', 'registration_id', 'platform.registration_payments(registration_id)', 'SET NULL');

-- ---------------------------------------------------------------- 2. foreign-key indexes
-- Academic
CREATE INDEX IF NOT EXISTS ix_absence_requests_student      ON academics.absence_requests (student_id);
CREATE INDEX IF NOT EXISTS ix_attendance_records_student    ON academics.attendance_records (student_id, session_date);
CREATE INDEX IF NOT EXISTS ix_attendance_records_batch      ON academics.attendance_records (batch_id, session_date);
CREATE INDEX IF NOT EXISTS ix_batches_course                ON academics.batches (course_id);
CREATE INDEX IF NOT EXISTS ix_batches_branch                ON academics.batches (branch_id);
CREATE INDEX IF NOT EXISTS ix_batches_instructor            ON academics.batches (instructor_user_id) WHERE instructor_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_course_completions_student    ON academics.course_completions (student_id);
CREATE INDEX IF NOT EXISTS ix_courses_branch                ON academics.courses (branch_id);
CREATE INDEX IF NOT EXISTS ix_enrollment_subjects_subject   ON academics.enrollment_subjects (subject_id);
CREATE INDEX IF NOT EXISTS ix_enrollments_batch             ON academics.enrollments (batch_id);
CREATE INDEX IF NOT EXISTS ix_guardians_user                ON academics.guardians (user_id) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_guardians_tenant              ON academics.guardians (tenant_id);
CREATE INDEX IF NOT EXISTS ix_student_guardian_links_guardian ON academics.student_guardian_links (guardian_id);
CREATE INDEX IF NOT EXISTS ix_student_id_cards_student      ON academics.student_id_cards (student_id);
CREATE INDEX IF NOT EXISTS ix_students_branch               ON academics.students (branch_id);
CREATE INDEX IF NOT EXISTS ix_test_results_student          ON academics.test_results (student_id);
CREATE INDEX IF NOT EXISTS ix_tests_batch                   ON academics.tests (batch_id);
-- Sports
CREATE INDEX IF NOT EXISTS ix_event_participants_student    ON activities.event_participants (student_id);
CREATE INDEX IF NOT EXISTS ix_events_branch                 ON activities.events (branch_id);
CREATE INDEX IF NOT EXISTS ix_events_team                   ON activities.events (team_id) WHERE team_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_facility_bookings_tenant      ON activities.facility_bookings (tenant_id, booking_date);
CREATE INDEX IF NOT EXISTS ix_facility_bookings_student     ON activities.facility_bookings (student_id) WHERE student_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_inventory_issues_tenant       ON activities.inventory_issues (tenant_id);
CREATE INDEX IF NOT EXISTS ix_inventory_issues_student      ON activities.inventory_issues (student_id) WHERE student_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_inventory_issues_staff        ON activities.inventory_issues (staff_user_id) WHERE staff_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_memberships_student           ON activities.memberships (student_id);
CREATE INDEX IF NOT EXISTS ix_team_members_student          ON activities.team_members (student_id);
CREATE INDEX IF NOT EXISTS ix_teams_coach                   ON activities.teams (coach_user_id) WHERE coach_user_id IS NOT NULL;
-- Finance
CREATE INDEX IF NOT EXISTS ix_course_transfers_student      ON billing.course_transfers (student_id);
CREATE INDEX IF NOT EXISTS ix_credit_ledger_student         ON billing.credit_ledger (student_id);
CREATE INDEX IF NOT EXISTS ix_credit_ledger_invoice         ON billing.credit_ledger (invoice_id) WHERE invoice_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_enrollment_fee_plans_student  ON billing.enrollment_fee_plans (student_id);
CREATE INDEX IF NOT EXISTS ix_fee_plans_tenant              ON billing.fee_plans (tenant_id);
CREATE INDEX IF NOT EXISTS ix_invoice_items_subject         ON billing.invoice_items (subject_id) WHERE subject_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_invoices_student              ON billing.invoices (student_id);
CREATE INDEX IF NOT EXISTS ix_invoices_enrollment           ON billing.invoices (enrollment_id) WHERE enrollment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_invoices_enrollment_plan      ON billing.invoices (enrollment_plan_id) WHERE enrollment_plan_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_payment_orders_tenant         ON billing.payment_orders (tenant_id);
CREATE INDEX IF NOT EXISTS ix_payments_student              ON billing.payments (student_id);
CREATE INDEX IF NOT EXISTS ix_payments_invoice              ON billing.payments (invoice_id);
CREATE INDEX IF NOT EXISTS ix_salary_payouts_salary         ON billing.salary_payouts (salary_id);
-- Engagement / communication
CREATE INDEX IF NOT EXISTS ix_achievements_tenant_student   ON engagement.achievements (tenant_id, student_id);
CREATE INDEX IF NOT EXISTS ix_advisory_bookings_tenant      ON engagement.advisory_bookings (tenant_id);
CREATE INDEX IF NOT EXISTS ix_advisory_bookings_student     ON engagement.advisory_bookings (student_id);
CREATE INDEX IF NOT EXISTS ix_notices_branch                ON engagement.notices (branch_id) WHERE branch_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_notification_recipients_user  ON engagement.notification_recipients (user_id, read_at);
CREATE INDEX IF NOT EXISTS ix_practice_logs_student         ON engagement.practice_logs (student_id);
-- Academy and platform
CREATE INDEX IF NOT EXISTS ix_memberships_user              ON tenant.memberships (user_id);
CREATE INDEX IF NOT EXISTS ix_memberships_branch            ON tenant.memberships (branch_id) WHERE branch_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_staff_salaries_tenant         ON tenant.staff_salaries (tenant_id);
CREATE INDEX IF NOT EXISTS ix_staff_attendance_user         ON tenant.staff_attendance_records (user_id, session_date);
CREATE INDEX IF NOT EXISTS ix_user_sessions_user            ON identity_app.user_sessions (user_id);
CREATE INDEX IF NOT EXISTS ix_subscriptions_tenant          ON platform.subscriptions (tenant_id);
CREATE INDEX IF NOT EXISTS ix_payouts_tenant                ON platform.payouts (tenant_id);
CREATE INDEX IF NOT EXISTS ix_refunds_tenant                ON platform.refunds (tenant_id);

-- ---------------------------------------------------------------- 3. updated_at
CREATE OR REPLACE FUNCTION audit.fn_touch_updated_at()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    NEW.updated_at := clock_timestamp();
    RETURN NEW;
END $$;

DO $$
DECLARE
    v_table TEXT;
BEGIN
    FOREACH v_table IN ARRAY ARRAY[
        'academics.batches', 'academics.courses', 'academics.course_subjects', 'academics.guardians',
        'academics.enrollments', 'academics.absence_requests', 'academics.tests', 'academics.class_sessions',
        'academics.batch_schedules',
        'activities.teams', 'activities.facilities', 'activities.facility_bookings',
        'activities.inventory_items', 'activities.inventory_issues',
        'billing.fee_heads', 'billing.fee_plans', 'billing.enrollment_fee_plans', 'billing.payments',
        'billing.payment_orders', 'billing.consumption_reviews', 'billing.course_transfers',
        'engagement.notices', 'engagement.advisory_bookings', 'engagement.achievements',
        'tenant.branches', 'tenant.memberships', 'tenant.staff_salaries',
        'platform.plans', 'platform.payouts', 'platform.refunds'
    ] LOOP
        -- Existing rows get the time of this migration: the real last-edit time was never recorded
        EXECUTE format('ALTER TABLE %s ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()', v_table);
        EXECUTE format('DROP TRIGGER IF EXISTS trg_touch_updated_at ON %s', v_table);
        EXECUTE format('CREATE TRIGGER trg_touch_updated_at BEFORE UPDATE ON %s FOR EACH ROW EXECUTE FUNCTION audit.fn_touch_updated_at()', v_table);
    END LOOP;
END $$;

-- ---------------------------------------------------------------- 4. redundant indexes
-- Each duplicated the index behind a UNIQUE constraint on the same column (the CREATE lines were
-- removed from migrations 007, 015 and 029).
DROP INDEX IF EXISTS platform.idx_reg_payments_order;
DROP INDEX IF EXISTS platform.idx_reg_payments_payment;
DROP INDEX IF EXISTS identity_app.ix_users_user_code;
DROP INDEX IF EXISTS tenant.ix_organizations_academy_code;
DROP INDEX IF EXISTS academics.idx_student_id_cards_token;
