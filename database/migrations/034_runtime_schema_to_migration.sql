-- 034: Schema changes that used to run inside request handlers, now applied once by db:migrate.
-- Previously: src/lib/attendance/schema.ts (ensureAttendanceSchema), attendance/route.ts (staff table),
-- students/route.ts (ensureWelcomeKitColumns), courses/route.ts (ensureAgeGroupColumn),
-- achievements/route.ts (ensurePhotoColumn). Every statement is idempotent, so databases that already
-- received these changes at runtime (e.g. the shared Supabase DB) are left as they are.

-- 1. Student attendance: subject-wise records, updated_at, all statuses, partial unique indexes
ALTER TABLE academics.attendance_records
    ADD COLUMN IF NOT EXISTS subject_id UUID,
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp();

DO $$
DECLARE r RECORD;
BEGIN
    -- Replace the old status check so half_day and on_leave are allowed
    FOR r IN
        SELECT conname FROM pg_constraint
        WHERE conrelid = 'academics.attendance_records'::regclass AND contype = 'c'
          AND pg_get_constraintdef(oid) ILIKE '%status%'
    LOOP
        EXECUTE format('ALTER TABLE academics.attendance_records DROP CONSTRAINT IF EXISTS %I', r.conname);
    END LOOP;
    -- A batch-wide unique constraint would block subject-wise rows; partial unique indexes replace it
    FOR r IN
        SELECT conname FROM pg_constraint
        WHERE conrelid = 'academics.attendance_records'::regclass AND contype = 'u'
          AND pg_get_constraintdef(oid) ILIKE '%session_date%'
    LOOP
        EXECUTE format('ALTER TABLE academics.attendance_records DROP CONSTRAINT IF EXISTS %I', r.conname);
    END LOOP;
END $$;

ALTER TABLE academics.attendance_records
    ADD CONSTRAINT attendance_records_status_check
    CHECK (status IN ('present', 'absent', 'late', 'half_day', 'on_leave', 'excused'));

CREATE UNIQUE INDEX IF NOT EXISTS uq_attendance_batch_date
    ON academics.attendance_records (tenant_id, batch_id, student_id, session_date)
    WHERE subject_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_attendance_subject_date
    ON academics.attendance_records (tenant_id, batch_id, subject_id, student_id, session_date)
    WHERE subject_id IS NOT NULL;

-- 2. Staff attendance (check-in / check-out, all statuses)
CREATE TABLE IF NOT EXISTS tenant.staff_attendance_records (
    attendance_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL,
    branch_id UUID,
    user_id UUID NOT NULL,
    session_date DATE NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'present',
    check_in_time TIME,
    check_out_time TIME,
    remarks TEXT,
    recorded_by_actor_id UUID NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (tenant_id, user_id, session_date)
);
ALTER TABLE tenant.staff_attendance_records
    ADD COLUMN IF NOT EXISTS check_in_time TIME,
    ADD COLUMN IF NOT EXISTS check_out_time TIME,
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp();

DO $$
DECLARE r RECORD;
BEGIN
    FOR r IN
        SELECT conname FROM pg_constraint
        WHERE conrelid = 'tenant.staff_attendance_records'::regclass AND contype = 'c'
          AND pg_get_constraintdef(oid) ILIKE '%status%'
    LOOP
        EXECUTE format('ALTER TABLE tenant.staff_attendance_records DROP CONSTRAINT IF EXISTS %I', r.conname);
    END LOOP;
END $$;

ALTER TABLE tenant.staff_attendance_records
    ADD CONSTRAINT staff_attendance_status_check
    CHECK (status IN ('present', 'absent', 'late', 'half_day', 'on_leave', 'excused'));

-- 3. Welcome-kit fields on students
ALTER TABLE academics.students
    ADD COLUMN IF NOT EXISTS welcome_kit_selected BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS welcome_kit_template_id VARCHAR(120),
    ADD COLUMN IF NOT EXISTS welcome_kit_template_name VARCHAR(200),
    ADD COLUMN IF NOT EXISTS welcome_kit_fee_mode VARCHAR(40),
    ADD COLUMN IF NOT EXISTS welcome_kit_fee NUMERIC(12,2) NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS welcome_kit_fee_status VARCHAR(30) NOT NULL DEFAULT 'none',
    ADD COLUMN IF NOT EXISTS welcome_kit_issue_status VARCHAR(30) NOT NULL DEFAULT 'not_applicable';

-- 4. Course age group
ALTER TABLE academics.courses ADD COLUMN IF NOT EXISTS age_group VARCHAR(50);

-- 5. Achievement photos are stored inline (data URLs), longer than the original VARCHAR
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'engagement' AND table_name = 'achievements' AND column_name = 'photo_file_key'
          AND data_type <> 'text'
    ) THEN
        ALTER TABLE engagement.achievements ALTER COLUMN photo_file_key TYPE TEXT;
    END IF;
END $$;
