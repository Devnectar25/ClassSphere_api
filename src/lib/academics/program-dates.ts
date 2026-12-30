import { query } from '@/lib/db/db';
import { invalid } from '@/lib/api/validate';

/**
 * A batch cannot start before its program (course) has started: every academy type, on create and on edit
 * (owner request 2026-12-28). Programs without a start date set no limit. Dates are plain YYYY-MM-DD strings.
 */

const fmt = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });

/** Refuses a batch start date (today when left empty) earlier than the program's start date. */
export async function assertBatchStartsWithProgram(tenantId: string, courseId: string, batchStart: string | null | undefined, today: string) {
    const [course] = await query<{ title: string; start_date: string | null }>(
        `SELECT title, start_date::text FROM academics.courses WHERE tenant_id = $1 AND course_id = $2`, [tenantId, courseId]);
    if (!course?.start_date) return;
    const start = batchStart || today;
    if (start < course.start_date) {
        invalid(`"${course.title}" starts on ${fmt(course.start_date)}. A batch cannot start before its program: choose a start date on or after ${fmt(course.start_date)}.`);
    }
}

/** Refuses moving a program's start date after the start of one of its open batches. */
export async function assertProgramStartFitsBatches(tenantId: string, courseId: string, programStart: string | null) {
    if (!programStart) return;
    const early = await query<{ name: string; start_date: string }>(
        `SELECT name, start_date::text FROM academics.batches
         WHERE tenant_id = $1 AND course_id = $2 AND start_date < $3::date AND COALESCE(status, 'active') NOT IN ('completed', 'cancelled')
         ORDER BY start_date LIMIT 3`, [tenantId, courseId, programStart]);
    if (early.length > 0) {
        const list = early.map(b => `"${b.name}" (${fmt(b.start_date)})`).join(', ');
        invalid(`This program cannot start on ${fmt(programStart)}: these batches start earlier: ${list}. Choose an earlier program start date or change those batches first.`);
    }
}
