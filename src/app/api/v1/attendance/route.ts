import { NextRequest } from 'next/server';
import { callFn, query } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { batchInScope, requireStudentInScope, staffScope } from '@/lib/api/scope';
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

    if (mode === 'student-daily' && date) {
        try {
            return ok(context, await getStudentDaily(context, { date, branchId, courseId, batchId, subjectId }));
        } catch (err) {
            return fail(err, context, req);
        }
    }

    if (mode === 'student-weekly' && from && to) {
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
        if (context.actorRole === 'Instructor') {
            return problem(context, req, 403, 'Forbidden', 'Instructors cannot access staff attendance.');
        }
        try {
            return ok(context, await getStaffDaily(context, { date, branchId }));
        } catch (err) {
            return fail(err, context, req);
        }
    }

    if (mode === 'staff-weekly' && from && to) {
        if (context.actorRole === 'Instructor') {
            return problem(context, req, 403, 'Forbidden', 'Instructors cannot access staff attendance.');
        }
        try {
            return ok(context, await getStaffWeekly(context, { from, to, branchId }));
        } catch (err) {
            return fail(err, context, req);
        }
    }

    if (mode === 'staff-monthly' && month) {
        if (context.actorRole === 'Instructor') {
            return problem(context, req, 403, 'Forbidden', 'Instructors cannot access staff attendance.');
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
        if (entityType === 'staff' && context.actorRole === 'Instructor') {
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
        if (context.actorRole === 'Instructor') {
            return problem(context, req, 403, 'Forbidden', 'Instructors cannot access staff attendance.');
        }
        try {
            await query(`
                CREATE TABLE IF NOT EXISTS tenant.staff_attendance_records (
                    attendance_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                    tenant_id UUID NOT NULL,
                    branch_id UUID,
                    user_id UUID NOT NULL,
                    session_date DATE NOT NULL,
                    status VARCHAR(20) NOT NULL DEFAULT 'present' CHECK (status IN ('present', 'absent', 'excused', 'late')),
                    remarks TEXT,
                    recorded_by_actor_id UUID NOT NULL,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
                    UNIQUE(tenant_id, user_id, session_date)
                );
            `);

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
            if (!(await batchInScope(context, batchId))) return problem(context, req, 403, 'Forbidden', 'This batch is not available to you.');
            const data = await callFn<{ students: Array<{ studentId: string }> }>('academics.fn_attendance_daily_get',
                context.tenantId, batchId, date);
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
            if (context.actorRole === 'Instructor') {
                return problem(context, req, 403, 'Forbidden', 'Instructors cannot mark staff attendance.');
            }
            if (!sessionDate || !Array.isArray(records)) {
                return problem(context, req, 400, 'Validation Error', 'sessionDate and records array are required for staff attendance.');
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
            if (!batchId) {
                const anyBatch = await query<{ batch_id: string }>(
                    `SELECT batch_id FROM academics.batches WHERE tenant_id = $1 AND status = 'active' LIMIT 1`,
                    [context.tenantId]
                );
                batchId = anyBatch[0]?.batch_id;
            }
        }

        if (!batchId || !sessionDate || !Array.isArray(effectiveRecords)) {
            return problem(context, req, 400, 'Validation Error', 'batchId, sessionDate, and records (or studentId) are required.');
        }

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
