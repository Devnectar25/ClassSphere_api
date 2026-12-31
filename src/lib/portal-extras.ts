import { query } from '@/lib/db/db';
import { financeSchema } from '@/lib/finance/schema';

/**
 * Parent portal data beyond the household function (reporting.fn_guardian_household), read from the records the
 * academy panels keep: the child's profile and enrollments, the class sessions of the coming weeks (with cancellations),
 * refunds, and the parent's sign-ins in other academies. All of it is limited to the guardian's own children.
 */

export interface WardEnrollment {
    enrollmentId: string; course: string; code: string | null; category: string | null; level: string | null; ageGroup: string | null;
    durationMonths: number | null; batch: string; batchStart: string | null; batchEnd: string | null; room: string | null;
    instructor: string | null; enrolledAt: string; status: string;
}
export interface WardProfile { dateOfBirth: string | null; age: number | null; admissionDate: string | null; status: string; enrollments: WardEnrollment[] }

export async function wardProfiles(tenantId: string, wardIds: string[], today: string) {
    const out = new Map<string, WardProfile>();
    if (wardIds.length === 0) return out;
    const students = await query<{ student_id: string; dob: string | null; created: string; status: string }>(
        `SELECT student_id, date_of_birth::text AS dob, created_at::date::text AS created, status
         FROM academics.students WHERE tenant_id = $1 AND student_id = ANY($2::uuid[])`, [tenantId, wardIds]);
    const rows = await query<{ student_id: string; enrollment_id: string; course: string; code: string | null; category: string | null; level: string | null; age_group: string | null;
        duration_months: number | null; batch: string; batch_start: string | null; batch_end: string | null; room: string | null; instructor: string | null; enrolled_at: string; status: string }>(
        `SELECT e.student_id, e.enrollment_id, c.title AS course, c.code, c.category, c.level, to_jsonb(c) ->> 'age_group' AS age_group, c.duration_months,
                b.name AS batch, b.start_date::text AS batch_start, b.end_date::text AS batch_end, NULLIF(btrim(to_jsonb(b) ->> 'room'), '') AS room,
                u.full_name AS instructor, e.enrolled_at::date::text AS enrolled_at, e.status
         FROM academics.enrollments e JOIN academics.batches b ON b.batch_id = e.batch_id JOIN academics.courses c ON c.course_id = b.course_id
         LEFT JOIN identity_app.users u ON u.user_id = b.instructor_user_id
         WHERE e.tenant_id = $1 AND e.student_id = ANY($2::uuid[])
         ORDER BY (e.status IN ('enrolled', 'active', 'confirmed', 'approved')) DESC, e.enrolled_at DESC`, [tenantId, wardIds]);
    const ageOn = (dob: string) => {
        const [y, m, d] = dob.split('-').map(Number), [ty, tm, td] = today.split('-').map(Number);
        return ty - y - (tm < m || (tm === m && td < d) ? 1 : 0);
    };
    for (const s of students) {
        out.set(s.student_id, {
            dateOfBirth: s.dob, age: s.dob ? ageOn(s.dob) : null, admissionDate: s.created, status: s.status,
            enrollments: rows.filter(r => r.student_id === s.student_id).map(r => ({
                enrollmentId: r.enrollment_id, course: r.course, code: r.code, category: r.category, level: r.level, ageGroup: r.age_group,
                durationMonths: r.duration_months, batch: r.batch, batchStart: r.batch_start, batchEnd: r.batch_end, room: r.room,
                instructor: r.instructor, enrolledAt: r.enrolled_at, status: r.status,
            })),
        });
    }
    return out;
}

export interface WardSession { date: string; start: string; end: string; batch: string; course: string; instructor: string | null; room: string | null; type: string; cancelled: boolean; reason: string | null }

/** The child's classes from today for `days` days (weekly batch schedule), with sessions the academy cancelled marked. */
export async function wardSessions(tenantId: string, wardIds: string[], today: string, days = 35) {
    const out = new Map<string, WardSession[]>();
    if (wardIds.length === 0) return out;
    const rows = await query<{ student_id: string; date: string; start: string; finish: string; batch: string; course: string; instructor: string | null; room: string | null; type: string; cancelled: boolean; reason: string | null }>(
        `SELECT e.student_id, d.day::date::text AS date, to_char(bs.start_time, 'HH24:MI') AS start, to_char(bs.end_time, 'HH24:MI') AS finish,
                b.name AS batch, c.title AS course, u.full_name AS instructor, NULLIF(btrim(to_jsonb(b) ->> 'room'), '') AS room, bs.session_type AS type,
                (cs.status = 'cancelled') IS TRUE AS cancelled, CASE WHEN cs.status = 'cancelled' THEN cs.reason END AS reason
         FROM academics.enrollments e
         JOIN academics.batches b ON b.batch_id = e.batch_id
         JOIN academics.courses c ON c.course_id = b.course_id
         JOIN academics.batch_schedules bs ON bs.batch_id = b.batch_id
         JOIN generate_series($3::date, $3::date + ($4::int - 1), interval '1 day') AS d(day) ON extract(isodow FROM d.day) = bs.weekday
         LEFT JOIN identity_app.users u ON u.user_id = b.instructor_user_id
         LEFT JOIN academics.class_sessions cs ON cs.batch_id = b.batch_id AND cs.session_date = d.day::date
         WHERE e.tenant_id = $1 AND e.student_id = ANY($2::uuid[]) AND e.status IN ('enrolled', 'active', 'confirmed', 'approved')
           AND d.day::date >= b.start_date AND (b.end_date IS NULL OR d.day::date <= b.end_date)
         ORDER BY d.day, bs.start_time`, [tenantId, wardIds, today, days]);
    for (const r of rows) {
        if (!out.has(r.student_id)) out.set(r.student_id, []);
        out.get(r.student_id)!.push({ date: r.date, start: r.start, end: r.finish, batch: r.batch, course: r.course, instructor: r.instructor, room: r.room, type: r.type, cancelled: r.cancelled, reason: r.reason });
    }
    return out;
}

export interface WardRefund { refundNumber: string; invoiceNumber: string; receipt: string; amount: number; reason: string; status: string; requestedAt: string; processedOn: string | null; method: string | null }

/** Refunds of the children's payments (Finance Panel, migration 047): requested, approved, rejected or paid back. */
export async function wardRefunds(tenantId: string, wardIds: string[]) {
    const out = new Map<string, WardRefund[]>();
    if (wardIds.length === 0 || !(await financeSchema()).refunds) return out;
    const rows = await query<{ student_id: string; refund_number: string; invoice_number: string; receipt: string; amount: string; reason: string; status: string; requested_at: string; processed_on: string | null; method: string | null }>(
        `SELECT r.student_id, r.refund_number, i.invoice_number, p.receipt_number AS receipt, r.amount::text, r.reason, r.status,
                r.requested_at::date::text AS requested_at, r.processed_on::text, r.refund_method AS method
         FROM billing.refunds r JOIN billing.invoices i ON i.invoice_id = r.invoice_id JOIN billing.payments p ON p.payment_id = r.payment_id
         WHERE r.tenant_id = $1 AND r.student_id = ANY($2::uuid[]) ORDER BY r.requested_at DESC`, [tenantId, wardIds]);
    for (const r of rows) {
        if (!out.has(r.student_id)) out.set(r.student_id, []);
        out.get(r.student_id)!.push({ refundNumber: r.refund_number, invoiceNumber: r.invoice_number, receipt: r.receipt, amount: Number(r.amount), reason: r.reason, status: r.status, requestedAt: r.requested_at, processedOn: r.processed_on, method: r.method });
    }
    return out;
}

/**
 * Other academies where this parent's email has a parent sign-in (045_account_contexts: one account per academy, each
 * with its own password). Shown only to the signed-in parent, about their own email; opening one asks for that
 * academy's password.
 */
export async function otherParentAcademies(userId: string, tenantId: string) {
    return query<{ name: string; academy_type: string; slug: string }>(
        `SELECT DISTINCT o.name, o.academy_type, o.slug
         FROM identity_app.users me
         JOIN identity_app.users u ON lower(u.email) = lower(me.email) AND u.email IS NOT NULL
         JOIN tenant.memberships m ON m.user_id = u.user_id AND m.role = 'Guardian' AND m.is_active
         JOIN tenant.organizations o ON o.tenant_id = m.tenant_id AND o.status = 'active'
         WHERE me.user_id = $1 AND m.tenant_id <> $2
         ORDER BY o.name`, [userId, tenantId]);
}
