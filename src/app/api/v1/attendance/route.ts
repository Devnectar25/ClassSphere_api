import { NextRequest } from 'next/server';
import { callFn, query } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { batchInScope, requireAssignedBatch, requireStudentInScope, staffScope } from '@/lib/api/scope';
import { ensureAttendanceSchema } from '@/lib/attendance/schema';
import {
    getAttendanceAudit,
    getStaffDaily,
    getStaffMonthly,
    getStaffWeekly,
    getStudentDaily,
    getStudentMonthly,
    getStudentWeekly,
    saveStaffAttendance,
    saveStudentAttendance,
} from '@/lib/attendance/service';

/**
 * Attendance Log, Daily Roll Call, Student & Staff Attendance API
 * Traceability: TDD Section 10.4, PLT-006
 */
/** A real calendar date in YYYY-MM-DD (2026-02-31 is refused here instead of by the database, QA BUG-S-13) */
function realDate(s: string) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
/** A from–to range for the weekly views: real dates, in order, at most 62 days (QA BUG-A-15) */
function rangeProblem(from: string, to: string): string | null {
    if (!realDate(from) || !realDate(to)) return 'from and to must be real dates (YYYY-MM-DD).';
    const span = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
    if (span < 0) return 'The end date must be on or after the start date.';
    if (span > 61) return 'Choose a range of up to 62 days.';
    return null;
}

export async function GET(req: NextRequest) {
    const context = await authorize(req, 'academics.read');
    if (context instanceof Response) return context;
    const params = req.nextUrl.searchParams;
    const batchId = params.get('batchId');
    const from = params.get('from');
    const to = params.get('to');
    const studentId = params.get('studentId');
    const date = params.get('date');
    const type = params.get('type');
    const mode = params.get('mode');
    const branchId = params.get('branchId');
    const courseId = params.get('courseId');
    const subjectId = params.get('subjectId');
    const month = params.get('month');
    const userId = params.get('userId');

    // The signed-in staff member's own attendance (My Attendance): any staff role, only their own records, at most 62 days
    if (mode === 'my') {
        try {
            if (!from || !to || !realDate(from) || !realDate(to)) return problem(context, req, 400, 'Validation Error', 'from and to must be real dates (YYYY-MM-DD).');
            const span = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
            if (!(span >= 0 && span <= 61)) return problem(context, req, 400, 'Validation Error', 'Choose a range of up to 62 days, ending on or after its start.');
            await ensureAttendanceSchema();
            const rows = await query<{ session_date: string; status: string; check_in_time: string | null; check_out_time: string | null; remarks: string | null; marked_by: string | null }>(
                `SELECT sar.session_date::text AS session_date, sar.status, to_char(sar.check_in_time, 'HH24:MI') AS check_in_time,
                        to_char(sar.check_out_time, 'HH24:MI') AS check_out_time, sar.remarks, u.full_name AS marked_by
                 FROM tenant.staff_attendance_records sar LEFT JOIN identity_app.users u ON u.user_id = sar.recorded_by_actor_id
                 WHERE sar.tenant_id = $1 AND sar.user_id = $2 AND sar.session_date BETWEEN $3::date AND $4::date
                 ORDER BY sar.session_date`,
                [context.tenantId, context.actorId, from, to]);
            const byDate = new Map(rows.map(r => [r.session_date, r]));
            const days: Array<{ date: string; status: string | null; checkIn: string | null; checkOut: string | null; remarks: string | null; markedBy: string | null }> = [];
            for (let i = 0; i <= span; i++) {
                const d = new Date(Date.parse(`${from}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10);
                const r = byDate.get(d);
                days.push({ date: d, status: r?.status ?? null, checkIn: r?.check_in_time ?? null, checkOut: r?.check_out_time ?? null, remarks: r?.remarks ?? null, markedBy: r?.marked_by ?? null });
            }
            const count = (s: string) => rows.filter(r => r.status === s).length;
            const summary = { present: count('present'), late: count('late'), halfDay: count('half_day'), onLeave: count('on_leave'), excused: count('excused'), absent: count('absent'), marked: rows.length };
            // Present and late count as a full day, half day as half; leave and excused days are left out of the rate
            const counted = summary.present + summary.late + summary.halfDay + summary.absent;
            const rate = counted > 0 ? Math.round(((summary.present + summary.late + summary.halfDay * 0.5) / counted) * 100) : null;
            return ok(context, { from, to, days, summary: { ...summary, attendanceRate: rate } });
        } catch (err) {
            return fail(err, context, req);
        }
    }

    if (mode === 'student-daily' && date) {
        try {
            return ok(context, await getStudentDaily(context, { date, branchId, courseId, batchId, subjectId }));
        } catch (err) {
            return fail(err, context, req);
        }
    }

    if (mode === 'student-weekly' && from && to) {
        const bad = rangeProblem(from, to);
        if (bad) return problem(context, req, 400, 'Validation Error', bad);
        try {
            return ok(context, await getStudentWeekly(context, { from, to, branchId, courseId, batchId, subjectId }));
        } catch (err) {
            return fail(err, context, req);
        }
    }

    if (mode === 'student-monthly' && month) {
        try {
            if (studentId) await requireStudentInScope(context, studentId);
            return ok(context, await getStudentMonthly(context, { month, branchId, courseId, batchId, subjectId, studentId }));
        } catch (err) {
            return fail(err, context, req);
        }
    }

    if (mode === 'staff-daily' && date) {
        if (context.actorRole === 'Instructor' || context.actorRole === 'Staff') {
            return problem(context, req, 403, 'Forbidden', 'Teachers and front-desk staff cannot access staff attendance.');
        }
        try {
            return ok(context, await getStaffDaily(context, { date, branchId }));
        } catch (err) {
            return fail(err, context, req);
        }
    }

    if (mode === 'staff-weekly' && from && to) {
        const bad = rangeProblem(from, to);
        if (bad) return problem(context, req, 400, 'Validation Error', bad);
        if (context.actorRole === 'Instructor' || context.actorRole === 'Staff') {
            return problem(context, req, 403, 'Forbidden', 'Teachers and front-desk staff cannot access staff attendance.');
        }
        try {
            return ok(context, await getStaffWeekly(context, { from, to, branchId }));
        } catch (err) {
            return fail(err, context, req);
        }
    }

    if (mode === 'staff-monthly' && month) {
        if (context.actorRole === 'Instructor' || context.actorRole === 'Staff') {
            return problem(context, req, 403, 'Forbidden', 'Teachers and front-desk staff cannot access staff attendance.');
        }
        try {
            return ok(context, await getStaffMonthly(context, { month, branchId, userId }));
        } catch (err) {
            return fail(err, context, req);
        }
    }

    if (mode === 'audit' && date) {
        const entityType = params.get('entityType') === 'staff' ? 'staff' : 'student';
        const entityId = params.get('entityId');
        if (!entityId) return problem(context, req, 400, 'Validation Error', 'entityId is required.');
        if (entityType === 'staff' && (context.actorRole === 'Instructor' || context.actorRole === 'Staff')) {
            return problem(context, req, 403, 'Forbidden', 'Instructors cannot access staff attendance audit logs.');
        }
        try {
            if (entityType === 'student') await requireStudentInScope(context, entityId);
            return ok(context, { logs: await getAttendanceAudit(context, { entityType, entityId, date }) });
        } catch (err) {
            return fail(err, context, req);
        }
    }

    // Case 0: Staff Attendance Roll Call by branch and session date
    if (type === 'staff' && date) {
        if (context.actorRole === 'Instructor' || context.actorRole === 'Staff') {
            return problem(context, req, 403, 'Forbidden', 'Teachers and front-desk staff cannot access staff attendance.');
        }
        try {
            // tenant.staff_attendance_records comes from migration 034
            await ensureAttendanceSchema();

            const branchParam = params.get('branchId');
            const effectiveBranch = context.restrictedBranchId ?? ((branchParam && branchParam !== 'all') ? branchParam : context.branchId);
            const staffList = await callFn<Array<{
                membershipId: string;
                userId: string;
                fullName: string;
                email: string;
                phone: string;
                role: string;
                title: string;
                isActive: boolean;
                branchId: string;
                branchName: string;
                batches: string;
            }>>('tenant.fn_staff_list', context.tenantId, effectiveBranch);

            const existingRecords = await query<{
                user_id: string;
                status: string;
                remarks: string | null;
            }>(
                `SELECT user_id, status, remarks FROM tenant.staff_attendance_records WHERE tenant_id = $1 AND session_date = $2`,
                [context.tenantId, date]
            );

            const rates = await query<{
                user_id: string;
                total: string;
                present: string;
            }>(
                `SELECT user_id, COUNT(*) as total, COUNT(*) FILTER (WHERE status IN ('present', 'late')) as present 
                 FROM tenant.staff_attendance_records 
                 WHERE tenant_id = $1 GROUP BY user_id`,
                [context.tenantId]
            );

            const recordMap = new Map(existingRecords.map(r => [r.user_id, r]));
            const rateMap = new Map(rates.map(r => {
                const tot = Number(r.total || 0);
                const pr = Number(r.present || 0);
                return [r.user_id, { sessionsMarked: tot, sessionsAttended: pr }];
            }));

            const staffWithAttendance = (staffList || []).map(s => {
                const rec = recordMap.get(s.userId);
                return {
                    userId: s.userId,
                    name: s.fullName,
                    email: s.email,
                    phone: s.phone,
                    role: s.role,
                    title: s.title,
                    branchId: s.branchId,
                    branchName: s.branchName,
                    batches: s.batches,
                    status: rec?.status || null,
                    remarks: rec?.remarks || null,
                    ...(rateMap.get(s.userId) ?? { sessionsMarked: 0, sessionsAttended: 0 }),
                };
            });

            return ok(context, {
                sessionDate: date,
                branchId: effectiveBranch,
                staff: staffWithAttendance,
            });
        } catch (err) {
            return fail(err, context, req);
        }
    }

    // Case 1: Particular student's daily attendance history and statistics
    if (studentId) {
        try {
            await requireStudentInScope(context, studentId);
            const data = await callFn<{ student: { enrolledBatches: Array<{ batchId: string }> }; records: Array<{ batchId: string; status: string }> }>('academics.fn_student_attendance_get',
                context.tenantId, studentId, from || null, to || null);
            const scope = await staffScope(context);
            if (!scope) return ok(context, data);
            const records = data.records.filter(r => scope.batchIds.includes(r.batchId));
            const count = (...statuses: string[]) => records.filter(r => statuses.includes(r.status)).length;
            return ok(context, {
                ...data, records,
                student: { ...data.student, enrolledBatches: data.student.enrolledBatches.filter(b => scope.batchIds.includes(b.batchId)) },
                summary: {
                    total: records.length, present: count('present'), absent: count('absent'), late: count('late'), excused: count('excused'),
                    rate: records.length > 0 ? Math.round((count('present', 'late') / records.length) * 100) : 100,
                },
            });
        } catch (err) {
            return fail(err, context, req);
        }
    }

    // Case 2: Daily roll call for a batch on a specific session date
    if (batchId && date) {
        try {
            // Another academy's batch is not found (404), not an empty roll call (QA B-20)
            await requireAssignedBatch(context, batchId, 'This batch is not available to you.');
            if (!(await batchInScope(context, batchId))) return problem(context, req, 403, 'Forbidden', 'This batch is not available to you.');
            const data = await callFn<{ students: Array<{ studentId: string }> }>('academics.fn_attendance_daily_get',
                context.tenantId, batchId, date);
            // Withdrawn students leave the roll call even when an old enrollment is still open (QA retest #13)
            const withdrawn = new Set((await query<{ student_id: string }>(
                `SELECT student_id FROM academics.students WHERE tenant_id = $1 AND status = 'withdrawn' AND student_id = ANY($2::uuid[])`,
                [context.tenantId, data.students.map(s => s.studentId)])).map(r => r.student_id));
            data.students = data.students.filter(s => !withdrawn.has(s.studentId));
            // Counts behind the overall rate (all batches): a student with no record has no rate, not 100%
            const counts = await query<{ student_id: string; marked: number; attended: number }>(
                `SELECT student_id, COUNT(*)::int AS marked, COUNT(*) FILTER (WHERE status IN ('present', 'late'))::int AS attended
                 FROM academics.attendance_records WHERE tenant_id = $1 AND student_id = ANY($2::uuid[]) GROUP BY student_id`,
                [context.tenantId, data.students.map(s => s.studentId)]);
            const byStudent = new Map(counts.map(c => [c.student_id, c]));
            return ok(context, {
                ...data,
                students: data.students.map(s => ({
                    ...s, sessionsMarked: byStudent.get(s.studentId)?.marked ?? 0, sessionsAttended: byStudent.get(s.studentId)?.attended ?? 0,
                })),
            });
        } catch (err) {
            return fail(err, context, req);
        }
    }

    // Case 3: Batch register grid over date range
    if (!batchId || !from || !to) {
        return problem(context, req, 400, 'Validation Error', 'batchId, from, and to (or studentId, or batchId and date) query parameters are required.');
    }

    try {
        await requireAssignedBatch(context, batchId, 'This batch is not available to you.'); // QA B-20
        if (!(await batchInScope(context, batchId))) return problem(context, req, 403, 'Forbidden', 'This batch is not available to you.');
        return ok(context, await callFn('academics.fn_attendance_register', context.tenantId, batchId, from, to));
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function POST(req: NextRequest) {
    const context = await authorize(req, 'attendance.write');
    if (context instanceof Response) return context;

    try {
        const body = await req.json();
        const { type, sessionDate, records, studentId, status, remarks, subjectId } = body;
        let batchId = body.batchId;

        // Staff attendance bulk/individual mark
        if (type === 'staff') {
            if (context.actorRole === 'Instructor' || context.actorRole === 'Staff') {
                return problem(context, req, 403, 'Forbidden', 'Teachers and front-desk staff cannot mark staff attendance.');
            }
            if (!sessionDate || !Array.isArray(records)) {
                return problem(context, req, 400, 'Validation Error', 'sessionDate and records array are required for staff attendance.');
            }
            // Nobody but an academy administrator marks their own attendance or an administrator's (QA BUG-S-05/R-11)
            if (context.actorRole !== 'TenantAdmin' && !context.isPlatformAdmin) {
                const ids = records.map((r: { userId?: unknown }) => String(r?.userId ?? '')).filter(Boolean);
                if (ids.includes(context.actorId)) return problem(context, req, 403, 'Forbidden', 'You cannot mark your own attendance.');
                const [admin] = await query<{ found: number }>(`SELECT 1 AS found FROM tenant.memberships WHERE tenant_id = $1 AND role = 'TenantAdmin' AND user_id::text = ANY($2::text[]) LIMIT 1`, [context.tenantId, ids]);
                if (admin) return problem(context, req, 403, 'Forbidden', 'Only an academy administrator can mark an administrator\'s attendance.');
            }
            return ok(context, await saveStaffAttendance(context, { sessionDate, records }));
        }

        let effectiveRecords = records;
        if (!effectiveRecords && studentId) {
            effectiveRecords = [{ studentId, status: status || 'present', remarks: remarks || null }];
        }

        // Auto-resolve batchId from student enrollments if not explicitly provided
        if (!batchId && studentId) {
            const enrolled = await query<{ batch_id: string }>(
                `SELECT batch_id FROM academics.enrollments WHERE student_id = $1 AND tenant_id = $2 AND status IN ('enrolled', 'confirmed', 'active', 'approved') LIMIT 1`,
                [studentId, context.tenantId]
            );
            batchId = enrolled[0]?.batch_id;
            // No guessing: a student without an active enrollment cannot be marked against some other batch
            if (!batchId) {
                return problem(context, req, 400, 'Validation Error', 'This student has no active enrollment. Choose the batch to mark attendance for.');
            }
        }

        if (!batchId || !sessionDate || !Array.isArray(effectiveRecords)) {
            return problem(context, req, 400, 'Validation Error', 'batchId, sessionDate, and records (or studentId) are required.');
        }
        // Another academy's batch is a 404 even with an empty roll call, as for reads (QA NEW-03, retest B)
        await requireAssignedBatch(context, batchId, 'This batch is not available to you.');

        const result = await saveStudentAttendance(context, {
            batchId,
            sessionDate,
            subjectId: subjectId || null,
            records: effectiveRecords,
        });
        return ok(context, result);
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function DELETE(req: NextRequest) {
    const context = await authorize(req, 'attendance.write');
    if (context instanceof Response) return context;

    try {
        const params = req.nextUrl.searchParams;
        const studentId = params.get('studentId');
        const sessionDate = params.get('sessionDate');

        if (!studentId || !sessionDate) {
            return problem(context, req, 400, 'Validation Error', 'studentId and sessionDate are required.');
        }

        await requireStudentInScope(context, studentId);
        // The day's records of the student are removed together: all of them must be in the user's batches
        for (const r of await query<{ batch_id: string }>(
            `SELECT DISTINCT batch_id FROM academics.attendance_records WHERE tenant_id = $1 AND student_id = $2 AND session_date = $3::date`, [context.tenantId, studentId, sessionDate])) {
            if (!(await batchInScope(context, r.batch_id))) return problem(context, req, 403, 'Forbidden', 'This day includes attendance of a batch that is not available to you.');
        }
        const result = await callFn('academics.fn_attendance_delete_record',
            context.tenantId, studentId, sessionDate, context.actorId);
        return ok(context, result);
    } catch (err) {
        return fail(err, context, req);
    }
}
