import { query } from '@/lib/db/db';

let schemaPromise: Promise<void> | null = null;

/**
 * Ensures attendance tables support all required statuses (present, absent, late, half_day, on_leave, excused),
 * optional subject-wise student attendance, and staff check-in/check-out times.
 * Runs once per server process (idempotent).
 */
export async function ensureAttendanceSchema(): Promise<void> {
    if (!schemaPromise) {
        schemaPromise = (async () => {
            await query(`
                ALTER TABLE academics.attendance_records
                ADD COLUMN IF NOT EXISTS subject_id UUID,
                ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp();
            `);

            // Replace old status CHECK constraint on academics.attendance_records so half_day & on_leave are allowed
            await query(`
                DO $$
                DECLARE r RECORD;
                BEGIN
                    FOR r IN
                        SELECT conname
                        FROM pg_constraint
                        WHERE conrelid = 'academics.attendance_records'::regclass
                          AND contype = 'c'
                          AND pg_get_constraintdef(oid) ILIKE '%status%'
                    LOOP
                        EXECUTE format('ALTER TABLE academics.attendance_records DROP CONSTRAINT IF EXISTS %I', r.conname);
                    END LOOP;
                END $$;
            `);
            await query(`
                ALTER TABLE academics.attendance_records
                ADD CONSTRAINT attendance_records_status_check
                CHECK (status IN ('present', 'absent', 'late', 'half_day', 'on_leave', 'excused'));
            `);

            // Replace batch-only unique constraint with partial unique indexes so both batch-wide and subject-wise records work without duplicates
            await query(`
                DO $$
                DECLARE r RECORD;
                BEGIN
                    FOR r IN
                        SELECT conname
                        FROM pg_constraint
                        WHERE conrelid = 'academics.attendance_records'::regclass
                          AND contype = 'u'
                          AND pg_get_constraintdef(oid) ILIKE '%session_date%'
                    LOOP
                        EXECUTE format('ALTER TABLE academics.attendance_records DROP CONSTRAINT IF EXISTS %I', r.conname);
                    END LOOP;
                END $$;
            `);
            await query(`
                CREATE UNIQUE INDEX IF NOT EXISTS uq_attendance_batch_date
                ON academics.attendance_records (tenant_id, batch_id, student_id, session_date)
                WHERE subject_id IS NULL;
            `);
            await query(`
                CREATE UNIQUE INDEX IF NOT EXISTS uq_attendance_subject_date
                ON academics.attendance_records (tenant_id, batch_id, subject_id, student_id, session_date)
                WHERE subject_id IS NOT NULL;
            `);

            // Staff attendance table + check-in/check-out + half_day/on_leave
            await query(`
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
                    UNIQUE(tenant_id, user_id, session_date)
                );
            `);
            await query(`
                ALTER TABLE tenant.staff_attendance_records
                ADD COLUMN IF NOT EXISTS check_in_time TIME,
                ADD COLUMN IF NOT EXISTS check_out_time TIME,
                ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp();
            `);
            await query(`
                DO $$
                DECLARE r RECORD;
                BEGIN
                    FOR r IN
                        SELECT conname
                        FROM pg_constraint
                        WHERE conrelid = 'tenant.staff_attendance_records'::regclass
                          AND contype = 'c'
                          AND pg_get_constraintdef(oid) ILIKE '%status%'
                    LOOP
                        EXECUTE format('ALTER TABLE tenant.staff_attendance_records DROP CONSTRAINT IF EXISTS %I', r.conname);
                    END LOOP;
                END $$;
            `);
            await query(`
                ALTER TABLE tenant.staff_attendance_records
                ADD CONSTRAINT staff_attendance_status_check
                CHECK (status IN ('present', 'absent', 'late', 'half_day', 'on_leave', 'excused'));
            `);
        })().catch(err => {
            schemaPromise = null;
            throw err;
        });
    }
    return schemaPromise;
}
