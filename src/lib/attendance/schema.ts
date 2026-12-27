import { query } from '@/lib/db/db';

let schemaPromise: Promise<void> | null = null;

/**
 * Confirms the attendance schema from migration 034 is present (subject-wise student attendance, all statuses,
 * staff check-in/check-out). The schema used to be created here at runtime; it now lives in
 * database/migrations/034_runtime_schema_to_migration.sql. Checked once per server process.
 */
export async function ensureAttendanceSchema(): Promise<void> {
    if (!schemaPromise) {
        schemaPromise = (async () => {
            const [row] = await query<{ ready: boolean }>(
                `SELECT EXISTS (
                     SELECT 1 FROM information_schema.columns
                     WHERE table_schema = 'academics' AND table_name = 'attendance_records' AND column_name = 'subject_id'
                 ) AND to_regclass('tenant.staff_attendance_records') IS NOT NULL AS ready`);
            if (!row?.ready) {
                throw new Error('The attendance schema is missing. Run "npm run db:migrate" in ClassSphere_api (migration 034).');
            }
        })().catch(err => {
            schemaPromise = null;
            throw err;
        });
    }
    return schemaPromise;
}
