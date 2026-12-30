import { refuseHiddenPage } from '@/lib/api/hidden-pages';
import { NextRequest } from 'next/server';
import { query } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { visibleStudentIds } from '@/lib/activities/scope';
import { UUID } from '@/lib/api/validate';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** A real calendar day, so 2026-13-01 is a clear 400 rather than a database error (QA NEW-C2) */
const isDay = (s: string) => { if (!DAY.test(s)) return false; const t = Date.parse(`${s}T00:00:00Z`); return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s; };

/**
 * Home practice logged by parents in the portal (engagement.practice_logs), for the academy's Practice Log page
 * (QA BUG-C02: what parents logged never reached the owner or the instructors). Read-only here: parents add and
 * change their entries in the portal.
 * GET → ?studentId=&from=YYYY-MM-DD&to=YYYY-MM-DD   (default: the last 90 days; at most 500 entries)
 * Branch managers see their branch's learners, Staff and Instructors the learners of their batches.
 */
export async function GET(req: NextRequest) {
    const context = await authorize(req, 'academics.read');
    if (context instanceof Response) return context;
    const hidden = refuseHiddenPage(context, req, 'assessments');
    if (hidden) return hidden;
    try {
        const p = req.nextUrl.searchParams;
        const studentId = p.get('studentId');
        const from = p.get('from');
        const to = p.get('to');
        if (studentId && !UUID.test(studentId)) return problem(context, req, 400, 'Validation Error', 'studentId is not a valid id.');
        if ((from && !isDay(from)) || (to && !isDay(to))) return problem(context, req, 400, 'Validation Error', 'Dates must be real dates (YYYY-MM-DD).');
        if (from && to && from > to) return problem(context, req, 400, 'Validation Error', 'The start date must be on or before the end date.');

        const visible = await visibleStudentIds(context);
        if (visible && visible.size === 0) return ok(context, []);
        const rows = await query<{
            log_id: string; student_id: string; student_name: string; enrollment_number: string; branch_id: string | null;
            log_date: string; hours: string; piece: string | null; notes: string | null; logged_by: string | null; created_at: string;
        }>(
            `SELECT l.log_id, l.student_id, s.first_name || ' ' || s.last_name AS student_name, s.enrollment_number, s.branch_id,
                    l.log_date::text, l.hours::text, l.piece, l.notes, u.full_name AS logged_by, l.created_at::text
             FROM engagement.practice_logs l
             JOIN academics.students s ON s.student_id = l.student_id AND s.tenant_id = l.tenant_id
             LEFT JOIN identity_app.users u ON u.user_id = l.recorded_by_actor_id
             WHERE l.tenant_id = $1
               AND ($2::uuid IS NULL OR l.student_id = $2::uuid)
               AND ($3::uuid[] IS NULL OR l.student_id = ANY($3::uuid[]))
               AND l.log_date >= COALESCE($4::date, CURRENT_DATE - 90)
               AND l.log_date <= COALESCE($5::date, CURRENT_DATE + 1)
             ORDER BY l.log_date DESC, l.created_at DESC
             LIMIT 500`,
            [context.tenantId, studentId || null, visible ? [...visible] : null, from || null, to || null]);
        return ok(context, rows.map(r => ({
            logId: r.log_id, studentId: r.student_id, studentName: r.student_name, studentCode: r.enrollment_number, branchId: r.branch_id,
            date: r.log_date, hours: Number(r.hours), piece: r.piece, notes: r.notes, loggedBy: r.logged_by, loggedAt: r.created_at,
        })));
    } catch (err) {
        return fail(err, context, req);
    }
}
