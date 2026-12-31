import { query, callFn } from '@/lib/db/db';
import { type RequestContext as AuthContext } from '@/lib/api/context';
import { batchInScope, staffScope } from '@/lib/api/scope';
import { ensureAttendanceSchema } from '@/lib/attendance/schema';
import { academyToday, dateIn } from '@/lib/billing/course-period';
import { notifyGuardians } from '@/lib/notifications/service';
import { invalid, date as validDate, text, time, uuid } from '@/lib/api/validate';

const forbidden = (message: string) => Object.assign(new Error(message), { code: '42501' });

const REMARKS_MAX = 250;
/** Remarks are trimmed and capped (the UI uses the same maxLength); a blank note is stored as NULL. */
const cleanRemarks = (value: unknown) => text(value, 'Remarks', { max: REMARKS_MAX, optional: true });
/** Optional HH:MM(:SS) time; empty means "not given". */
const optionalTime = (value: unknown, label: string) => (value === undefined || value === null || value === '' ? null : time(value, label));

/** Every record must carry one of the known statuses; nothing is silently turned into "present". */
function requireStatus(raw: string | null | undefined): AttendanceStatus {
    const status = normalizeStatus(raw);
    if (!status) invalid(`Unknown attendance status "${raw ?? ''}". Use one of: ${[...VALID_ATTENDANCE_STATUSES].join(', ')}.`);
    return status;
}

export type AttendanceStatus = 'present' | 'absent' | 'late' | 'half_day' | 'on_leave' | 'excused';

export const VALID_ATTENDANCE_STATUSES = new Set<string>([
    'present',
    'absent',
    'late',
    'half_day',
    'on_leave',
    'excused',
]);

export function normalizeStatus(raw: string | null | undefined): AttendanceStatus | null {
    if (!raw) return null;
    const s = raw.trim().toLowerCase();
    if (s === 'on_leave') return 'excused';
    return VALID_ATTENDANCE_STATUSES.has(s) ? (s as AttendanceStatus) : null;
}

export function isAttendedStatus(status: string | null | undefined): boolean {
    return status === 'present' || status === 'late' || status === 'half_day';
}

export function attendanceWeight(status: string | null | undefined): number {
    if (status === 'present' || status === 'late') return 1;
    if (status === 'half_day') return 0.5;
    return 0;
}

export function summarizeCounts(statuses: Array<string | null | undefined>) {
    let present = 0;
    let absent = 0;
    let late = 0;
    let halfDay = 0;
    let onLeave = 0;
    let notMarked = 0;

    for (const raw of statuses) {
        const s = normalizeStatus(raw);
        if (s === 'present') present++;
        else if (s === 'absent') absent++;
        else if (s === 'late') late++;
        else if (s === 'half_day') halfDay++;
        else if (s === 'excused' || s === 'on_leave') onLeave++;
        else notMarked++;
    }

    const totalMembers = statuses.length;
    const marked = totalMembers - notMarked;
    const weightedAttended = present + late + halfDay * 0.5;
    // An excused (approved) absence is neither attended nor missed: it is left out of the rate (QA DQ-4)
    const counted = marked - onLeave;
    const percentage = counted > 0 ? Math.round((weightedAttended / counted) * 100) : 0;

    return {
        totalMembers,
        present,
        absent,
        late,
        halfDay,
        onLeave,
        notMarked,
        marked,
        percentage,
    };
}

function getMonthRange(month: string): { from: string; to: string; dates: string[] } {
    const [yStr, mStr] = month.split('-');
    const year = Number(yStr);
    const mon = Number(mStr);
    const lastDay = new Date(Date.UTC(year, mon, 0)).getUTCDate();
    const pad = (n: number) => String(n).padStart(2, '0');
    const dates: string[] = [];
    for (let d = 1; d <= lastDay; d++) {
        dates.push(`${year}-${pad(mon)}-${pad(d)}`);
    }
    return {
        from: `${year}-${pad(mon)}-01`,
        to: `${year}-${pad(mon)}-${pad(lastDay)}`,
        dates,
    };
}

function getDateRangeList(from: string, to: string): string[] {
    const out: string[] = [];
    const cur = new Date(`${from}T00:00:00Z`);
    const end = new Date(`${to}T00:00:00Z`);
    while (cur <= end && out.length < 62) {
        out.push(cur.toISOString().slice(0, 10));
        cur.setUTCDate(cur.getUTCDate() + 1);
    }
    return out;
}

function isoWeekday(dateStr: string): number {
    const day = new Date(`${dateStr}T00:00:00Z`).getUTCDay();
    return day === 0 ? 7 : day; // 1=Mon .. 7=Sun
}

interface EligibleStudentRow {
    student_id: string;
    first_name: string;
    last_name: string;
    enrollment_number: string;
    photo_url: string | null;
    email: string | null;
    batch_id: string;
    batch_name: string;
    course_id: string;
    course_title: string;
    branch_id: string | null;
    branch_name: string | null;
    enrolled_at: string;
    subjects: Array<{ subjectId: string; name: string }>;
}

async function fetchEligibleStudents(
    context: AuthContext,
    filters: {
        branchId?: string | null;
        courseId?: string | null;
        batchId?: string | null;
        subjectId?: string | null;
        asOfDate?: string | null;
    }
): Promise<EligibleStudentRow[]> {
    const scope = await staffScope(context);
    const effectiveBranch =
        context.restrictedBranchId ??
        (filters.branchId && filters.branchId !== 'all' ? filters.branchId : null);

    const rows = await query<EligibleStudentRow>(
        `SELECT
            s.student_id,
            s.first_name,
            s.last_name,
            s.enrollment_number,
            COALESCE(s.profile->>'photoUrl', s.profile->>'avatarUrl') AS photo_url,
            s.email,
            b.batch_id,
            b.name AS batch_name,
            c.course_id,
            c.title AS course_title,
            b.branch_id,
            br.name AS branch_name,
            e.enrolled_at::date::text AS enrolled_at,
            COALESCE((
                SELECT jsonb_agg(jsonb_build_object('subjectId', cs.subject_id, 'name', cs.name) ORDER BY cs.name)
                FROM academics.enrollment_subjects es
                JOIN academics.course_subjects cs ON cs.subject_id = es.subject_id
                WHERE es.enrollment_id = e.enrollment_id AND es.status = 'active'
            ), '[]'::jsonb) AS subjects
         FROM academics.enrollments e
         JOIN academics.students s ON s.student_id = e.student_id AND s.tenant_id = e.tenant_id
         JOIN academics.batches b ON b.batch_id = e.batch_id AND b.tenant_id = e.tenant_id
         JOIN academics.courses c ON c.course_id = b.course_id AND c.tenant_id = b.tenant_id
         LEFT JOIN tenant.branches br ON br.branch_id = b.branch_id
         WHERE e.tenant_id = $1
           AND e.status IN ('enrolled', 'confirmed', 'active', 'approved')
           AND s.status NOT IN ('withdrawn')
           AND ($2::uuid IS NULL OR b.branch_id = $2::uuid)
           AND ($3::uuid IS NULL OR c.course_id = $3::uuid)
           AND ($4::uuid IS NULL OR b.batch_id = $4::uuid)
           AND ($5::date IS NULL OR e.enrolled_at::date <= $5::date)
           AND (
               $6::uuid IS NULL
               OR EXISTS (
                   SELECT 1 FROM academics.enrollment_subjects es2
                   WHERE es2.enrollment_id = e.enrollment_id
                     AND es2.subject_id = $6::uuid
                     AND es2.status = 'active'
               )
           )
         ORDER BY s.first_name, s.last_name, b.name`,
        [
            context.tenantId,
            effectiveBranch || null,
            filters.courseId && filters.courseId !== 'all' ? filters.courseId : null,
            filters.batchId && filters.batchId !== 'all' ? filters.batchId : null,
            filters.asOfDate || null,
            filters.subjectId && filters.subjectId !== 'all' ? filters.subjectId : null,
        ]
    );

    if (!scope) return rows;
    return rows.filter(r => scope.batchIds.includes(r.batch_id));
}

export async function getStudentDaily(
    context: AuthContext,
    params: {
        date: string;
        branchId?: string | null;
        courseId?: string | null;
        batchId?: string | null;
        subjectId?: string | null;
    }
) {
    await ensureAttendanceSchema();
    const eligible = await fetchEligibleStudents(context, {
        branchId: params.branchId,
        courseId: params.courseId,
        batchId: params.batchId,
        subjectId: params.subjectId,
        asOfDate: params.date,
    });

    const subjectFilter = params.subjectId && params.subjectId !== 'all' ? params.subjectId : null;
    const batchIds = [...new Set(eligible.map(e => e.batch_id))];
    const studentIds = [...new Set(eligible.map(e => e.student_id))];

    const records =
        batchIds.length > 0 && studentIds.length > 0
            ? await query<{
                  attendance_id: string;
                  batch_id: string;
                  student_id: string;
                  subject_id: string | null;
                  status: string;
                  remarks: string | null;
                  marked_by_name: string | null;
                  created_at: string;
              }>(
                  `SELECT ar.attendance_id, ar.batch_id, ar.student_id, ar.subject_id, ar.status, ar.remarks,
                          u.full_name AS marked_by_name, ar.created_at::text
                   FROM academics.attendance_records ar
                   LEFT JOIN identity_app.users u ON u.user_id = ar.recorded_by_actor_id
                   WHERE ar.tenant_id = $1
                     AND ar.session_date = $2::date
                     AND ar.batch_id = ANY($3::uuid[])
                     AND ar.student_id = ANY($4::uuid[])
                     AND (
                         ($5::uuid IS NULL AND ar.subject_id IS NULL)
                         OR ($5::uuid IS NOT NULL AND ar.subject_id = $5::uuid)
                     )`,
                  [context.tenantId, params.date, batchIds, studentIds, subjectFilter]
              )
            : [];

    // Overall attendance rate per student
    const rateRows =
        studentIds.length > 0
            ? await query<{ student_id: string; marked: number; weighted: string }>(
                  `SELECT student_id,
                          COUNT(*) FILTER (WHERE status NOT IN ('excused', 'on_leave'))::int AS marked,
                          COALESCE(SUM(CASE WHEN status IN ('present','late') THEN 1 WHEN status = 'half_day' THEN 0.5 ELSE 0 END), 0)::text AS weighted
                   FROM academics.attendance_records
                   WHERE tenant_id = $1 AND student_id = ANY($2::uuid[])
                   GROUP BY student_id`,
                  [context.tenantId, studentIds]
              )
            : [];

    const recordMap = new Map(records.map(r => [`${r.batch_id}:${r.student_id}`, r]));
    const rateMap = new Map(rateRows.map(r => [r.student_id, { marked: r.marked, weighted: Number(r.weighted) }]));

    // Absences the academy approved for this day, so the coach sees them while taking the roll (QA F7-14)
    const approved = new Map((await query<{ student_id: string; reason: string | null }>(
        `SELECT DISTINCT ON (student_id) student_id, reason FROM academics.absence_requests
         WHERE tenant_id = $1 AND student_id = ANY($2::uuid[]) AND absence_date = $3::date AND status = 'approved'`,
        [context.tenantId, studentIds, params.date])).map(r => [r.student_id, r.reason]));

    const rows = eligible.map(e => {
        const rec = recordMap.get(`${e.batch_id}:${e.student_id}`);
        const rateInfo = rateMap.get(e.student_id) ?? { marked: 0, weighted: 0 };
        return {
            studentId: e.student_id,
            name: `${e.first_name} ${e.last_name}`.trim(),
            enrollmentNumber: e.enrollment_number,
            photoUrl: e.photo_url,
            email: e.email,
            courseId: e.course_id,
            courseTitle: e.course_title,
            batchId: e.batch_id,
            batchName: e.batch_name,
            branchId: e.branch_id,
            branchName: e.branch_name,
            subjects: e.subjects,
            attendanceId: rec?.attendance_id ?? null,
            status: normalizeStatus(rec?.status),
            remarks: rec?.remarks ?? null,
            markedByName: rec?.marked_by_name ?? null,
            markedAt: rec?.created_at ?? null,
            sessionsMarked: rateInfo.marked,
            sessionsAttended: rateInfo.weighted,
            attendanceRate: rateInfo.marked > 0 ? Math.round((rateInfo.weighted / rateInfo.marked) * 100) : null,
            approvedAbsence: approved.has(e.student_id),
            approvedAbsenceReason: approved.get(e.student_id) ?? null,
        };
    });

    return {
        date: params.date,
        summary: summarizeCounts(rows.map(r => r.status)),
        students: rows,
    };
}

export async function getStudentWeekly(
    context: AuthContext,
    params: {
        from: string;
        to: string;
        branchId?: string | null;
        courseId?: string | null;
        batchId?: string | null;
        subjectId?: string | null;
    }
) {
    await ensureAttendanceSchema();
    const dates = getDateRangeList(params.from, params.to);
    const eligible = await fetchEligibleStudents(context, {
        branchId: params.branchId,
        courseId: params.courseId,
        batchId: params.batchId,
        subjectId: params.subjectId,
    });

    const batchIds = [...new Set(eligible.map(e => e.batch_id))];
    const studentIds = [...new Set(eligible.map(e => e.student_id))];
    const subjectFilter = params.subjectId && params.subjectId !== 'all' ? params.subjectId : null;

    const scheduleRows =
        batchIds.length > 0
            ? await query<{ batch_id: string; weekday: number }>(
                  `SELECT DISTINCT batch_id, weekday FROM academics.batch_schedules WHERE tenant_id = $1 AND batch_id = ANY($2::uuid[])`,
                  [context.tenantId, batchIds]
              )
            : [];

    const batchWeekdays = new Map<string, Set<number>>();
    for (const s of scheduleRows) {
        if (!batchWeekdays.has(s.batch_id)) batchWeekdays.set(s.batch_id, new Set());
        batchWeekdays.get(s.batch_id)!.add(s.weekday);
    }

    const records =
        batchIds.length > 0 && studentIds.length > 0
            ? await query<{
                  batch_id: string;
                  student_id: string;
                  session_date: string;
                  status: string;
                  remarks: string | null;
              }>(
                  `SELECT batch_id, student_id, session_date::text AS session_date, status, remarks
                   FROM academics.attendance_records
                   WHERE tenant_id = $1
                     AND session_date BETWEEN $2::date AND $3::date
                     AND batch_id = ANY($4::uuid[])
                     AND student_id = ANY($5::uuid[])
                     AND (
                         ($6::uuid IS NULL AND subject_id IS NULL)
                         OR ($6::uuid IS NOT NULL AND subject_id = $6::uuid)
                     )`,
                  [context.tenantId, params.from, params.to, batchIds, studentIds, subjectFilter]
              )
            : [];

    const recMap = new Map(records.map(r => [`${r.batch_id}:${r.student_id}:${r.session_date}`, r]));

    const days = dates.map(date => {
        const wd = isoWeekday(date);
        const isScheduled =
            batchIds.length === 0
                ? wd <= 6
                : batchIds.some(bid => {
                      const set = batchWeekdays.get(bid);
                      return set && set.size > 0 ? set.has(wd) : wd <= 6;
                  });
        return { date, weekday: wd, isScheduled };
    });

    const students = eligible.map(e => {
        const set = batchWeekdays.get(e.batch_id);
        const dayRecords: Record<string, { status: AttendanceStatus | null; isScheduled: boolean; remarks: string | null }> = {};
        const scheduledStatuses: Array<AttendanceStatus | null> = [];

        for (const d of days) {
            const rec = recMap.get(`${e.batch_id}:${e.student_id}:${d.date}`);
            const status = normalizeStatus(rec?.status);
            const enrolledYet = e.enrolled_at <= d.date;
            const isScheduled = enrolledYet && (set && set.size > 0 ? set.has(d.weekday) : d.weekday <= 6);
            dayRecords[d.date] = { status, isScheduled, remarks: rec?.remarks ?? null };
            if (isScheduled || status !== null) {
                scheduledStatuses.push(status);
            }
        }

        const summary = summarizeCounts(scheduledStatuses);
        return {
            studentId: e.student_id,
            name: `${e.first_name} ${e.last_name}`.trim(),
            enrollmentNumber: e.enrollment_number,
            photoUrl: e.photo_url,
            batchId: e.batch_id,
            batchName: e.batch_name,
            courseTitle: e.course_title,
            branchName: e.branch_name,
            days: dayRecords,
            summary,
        };
    });

    return { from: params.from, to: params.to, days, students };
}

export async function getStudentMonthly(
    context: AuthContext,
    params: {
        month: string;
        branchId?: string | null;
        courseId?: string | null;
        batchId?: string | null;
        subjectId?: string | null;
        studentId?: string | null;
    }
) {
    await ensureAttendanceSchema();
    const { from, to, dates } = getMonthRange(params.month);
    const subjectFilter = params.subjectId && params.subjectId !== 'all' ? params.subjectId : null;

    if (params.studentId) {
        const eligible = await fetchEligibleStudents(context, {
            branchId: params.branchId,
            courseId: params.courseId,
            batchId: params.batchId,
            subjectId: params.subjectId,
        });
        const studentEntries = eligible.filter(e => e.student_id === params.studentId);
        const studentRow = studentEntries[0];
        if (!studentRow) {
            return {
                mode: 'individual' as const,
                month: params.month,
                student: null,
                days: dates.map(date => ({ date, weekday: isoWeekday(date), isScheduled: false, records: [] })),
                summary: summarizeCounts([]),
            };
        }

        const batchIds = [...new Set(studentEntries.map(e => e.batch_id))];
        const scheduleRows = await query<{ batch_id: string; weekday: number }>(
            `SELECT DISTINCT batch_id, weekday FROM academics.batch_schedules WHERE tenant_id = $1 AND batch_id = ANY($2::uuid[])`,
            [context.tenantId, batchIds]
        );
        const scheduledWeekdays = new Set(scheduleRows.map(s => s.weekday));

        const records = await query<{
            attendance_id: string;
            session_date: string;
            batch_id: string;
            batch_name: string;
            course_title: string;
            subject_id: string | null;
            subject_name: string | null;
            status: string;
            remarks: string | null;
            marked_by_name: string | null;
            created_at: string;
        }>(
            `SELECT ar.attendance_id, ar.session_date::text AS session_date, ar.batch_id, b.name AS batch_name,
                    c.title AS course_title, ar.subject_id, cs.name AS subject_name, ar.status, ar.remarks,
                    u.full_name AS marked_by_name, ar.created_at::text
             FROM academics.attendance_records ar
             JOIN academics.batches b ON b.batch_id = ar.batch_id
             JOIN academics.courses c ON c.course_id = b.course_id
             LEFT JOIN academics.course_subjects cs ON cs.subject_id = ar.subject_id
             LEFT JOIN identity_app.users u ON u.user_id = ar.recorded_by_actor_id
             WHERE ar.tenant_id = $1
               AND ar.student_id = $2::uuid
               AND ar.session_date BETWEEN $3::date AND $4::date
               AND ($5::uuid IS NULL OR ar.subject_id = $5::uuid)
             ORDER BY ar.session_date, b.name`,
            [context.tenantId, params.studentId, from, to, subjectFilter]
        );

        const recByDate = new Map<string, typeof records>();
        for (const r of records) {
            if (!recByDate.has(r.session_date)) recByDate.set(r.session_date, []);
            recByDate.get(r.session_date)!.push(r);
        }

        const earliestEnrolled = studentEntries.map(e => e.enrolled_at).sort()[0];
        const summaryStatuses: Array<AttendanceStatus | null> = [];
        const days = dates.map(date => {
            const wd = isoWeekday(date);
            const enrolledYet = earliestEnrolled <= date;
            const isScheduled = enrolledYet && (scheduledWeekdays.size > 0 ? scheduledWeekdays.has(wd) : wd <= 6);
            const dayRecs = (recByDate.get(date) ?? []).map(r => ({
                attendanceId: r.attendance_id,
                batchId: r.batch_id,
                batchName: r.batch_name,
                courseTitle: r.course_title,
                subjectId: r.subject_id,
                subjectName: r.subject_name,
                status: normalizeStatus(r.status) ?? 'present',
                remarks: r.remarks,
                markedByName: r.marked_by_name,
                markedAt: r.created_at,
            }));

            if (dayRecs.length > 0) {
                for (const dr of dayRecs) summaryStatuses.push(dr.status);
            } else if (isScheduled && date <= new Date().toISOString().slice(0, 10)) {
                summaryStatuses.push(null);
            }

            return { date, weekday: wd, isScheduled, records: dayRecs };
        });

        const summary = summarizeCounts(summaryStatuses);
        return {
            mode: 'individual' as const,
            month: params.month,
            student: {
                studentId: studentRow.student_id,
                name: `${studentRow.first_name} ${studentRow.last_name}`.trim(),
                enrollmentNumber: studentRow.enrollment_number,
                photoUrl: studentRow.photo_url,
                branchName: studentRow.branch_name,
                courseTitle: [...new Set(studentEntries.map(e => e.course_title))].join(', '),
                batchName: [...new Set(studentEntries.map(e => e.batch_name))].join(', '),
                batchId: studentRow.batch_id,
                selectedSubjects: studentEntries.flatMap(e => e.subjects),
            },
            days,
            summary: {
                ...summary,
                totalScheduledSessions: summaryStatuses.length,
            },
        };
    }

    // Group Monthly Calendar
    const eligible = await fetchEligibleStudents(context, {
        branchId: params.branchId,
        courseId: params.courseId,
        batchId: params.batchId,
        subjectId: params.subjectId,
    });
    const batchIds = [...new Set(eligible.map(e => e.batch_id))];
    const studentIds = [...new Set(eligible.map(e => e.student_id))];

    const scheduleRows =
        batchIds.length > 0
            ? await query<{ weekday: number }>(
                  `SELECT DISTINCT weekday FROM academics.batch_schedules WHERE tenant_id = $1 AND batch_id = ANY($2::uuid[])`,
                  [context.tenantId, batchIds]
              )
            : [];
    const scheduledWeekdays = new Set(scheduleRows.map(s => s.weekday));

    const records =
        batchIds.length > 0 && studentIds.length > 0
            ? await query<{ session_date: string; status: string }>(
                  `SELECT session_date::text AS session_date, status
                   FROM academics.attendance_records
                   WHERE tenant_id = $1
                     AND session_date BETWEEN $2::date AND $3::date
                     AND batch_id = ANY($4::uuid[])
                     AND student_id = ANY($5::uuid[])
                     AND (
                         ($6::uuid IS NULL AND subject_id IS NULL)
                         OR ($6::uuid IS NOT NULL AND subject_id = $6::uuid)
                     )`,
                  [context.tenantId, from, to, batchIds, studentIds, subjectFilter]
              )
            : [];

    const byDate = new Map<string, string[]>();
    for (const r of records) {
        if (!byDate.has(r.session_date)) byDate.set(r.session_date, []);
        byDate.get(r.session_date)!.push(r.status);
    }

    const totalEligible = eligible.length;
    const days = dates.map(date => {
        const wd = isoWeekday(date);
        const isScheduled = scheduledWeekdays.size > 0 ? scheduledWeekdays.has(wd) : wd <= 6;
        const recs = byDate.get(date) ?? [];
        const counts = summarizeCounts(recs);
        const notMarked = Math.max(0, totalEligible - recs.length);
        return {
            date,
            weekday: wd,
            isScheduled,
            totalEligible,
            present: counts.present,
            absent: counts.absent,
            late: counts.late,
            halfDay: counts.halfDay,
            onLeave: counts.onLeave,
            notMarked,
        };
    });

    return {
        mode: 'group' as const,
        month: params.month,
        totalEligible,
        days,
    };
}

export async function getStaffDaily(
    context: AuthContext,
    params: { date: string; branchId?: string | null; department?: string | null }
) {
    await ensureAttendanceSchema();
    const effectiveBranch =
        context.restrictedBranchId ??
        (params.branchId && params.branchId !== 'all' ? params.branchId : null);

    const staffList = await callFn<
        Array<{
            membershipId: string;
            userId: string;
            fullName: string;
            email: string;
            phone: string;
            role: string;
            title: string;
            isActive: boolean;
            branchId: string | null;
            branchName: string | null;
            batches: string;
        }>
    >('tenant.fn_staff_list', context.tenantId, effectiveBranch);

    const activeStaff = (staffList ?? []).filter(s => s.isActive !== false);
    const existingRecords = await query<{
        attendance_id: string;
        user_id: string;
        status: string;
        check_in_time: string | null;
        check_out_time: string | null;
        remarks: string | null;
        marked_by_name: string | null;
        created_at: string;
    }>(
        `SELECT sar.attendance_id, sar.user_id, sar.status,
                sar.check_in_time::text, sar.check_out_time::text,
                sar.remarks, u.full_name AS marked_by_name, sar.created_at::text
         FROM tenant.staff_attendance_records sar
         LEFT JOIN identity_app.users u ON u.user_id = sar.recorded_by_actor_id
         WHERE sar.tenant_id = $1 AND sar.session_date = $2::date`,
        [context.tenantId, params.date]
    );

    const rates = await query<{ user_id: string; total: string; weighted: string }>(
        `SELECT user_id, COUNT(*) FILTER (WHERE status NOT IN ('excused', 'on_leave'))::text AS total,
                COALESCE(SUM(CASE WHEN status IN ('present','late') THEN 1 WHEN status = 'half_day' THEN 0.5 ELSE 0 END), 0)::text AS weighted
         FROM tenant.staff_attendance_records
         WHERE tenant_id = $1
         GROUP BY user_id`,
        [context.tenantId]
    );

    const recMap = new Map(existingRecords.map(r => [r.user_id, r]));
    const rateMap = new Map(rates.map(r => [r.user_id, { marked: Number(r.total), weighted: Number(r.weighted) }]));

    const staff = activeStaff.map(s => {
        const rec = recMap.get(s.userId);
        const rInfo = rateMap.get(s.userId) ?? { marked: 0, weighted: 0 };
        return {
            userId: s.userId,
            membershipId: s.membershipId,
            name: s.fullName,
            email: s.email,
            phone: s.phone,
            role: s.role,
            title: s.title || s.role,
            branchId: s.branchId,
            branchName: s.branchName || 'All Branches',
            batches: s.batches,
            attendanceId: rec?.attendance_id ?? null,
            status: normalizeStatus(rec?.status),
            checkInTime: rec?.check_in_time ? rec.check_in_time.slice(0, 5) : null,
            checkOutTime: rec?.check_out_time ? rec.check_out_time.slice(0, 5) : null,
            remarks: rec?.remarks ?? null,
            markedByName: rec?.marked_by_name ?? null,
            markedAt: rec?.created_at ?? null,
            sessionsMarked: rInfo.marked,
            sessionsAttended: rInfo.weighted,
            attendanceRate: rInfo.marked > 0 ? Math.round((rInfo.weighted / rInfo.marked) * 100) : null,
        };
    });

    return {
        sessionDate: params.date,
        branchId: effectiveBranch,
        summary: summarizeCounts(staff.map(s => s.status)),
        staff,
    };
}

export async function getStaffWeekly(
    context: AuthContext,
    params: { from: string; to: string; branchId?: string | null }
) {
    await ensureAttendanceSchema();
    const dates = getDateRangeList(params.from, params.to);
    const effectiveBranch =
        context.restrictedBranchId ??
        (params.branchId && params.branchId !== 'all' ? params.branchId : null);

    const staffList = await callFn<
        Array<{
            membershipId: string;
            userId: string;
            fullName: string;
            role: string;
            title: string;
            isActive: boolean;
            branchId: string | null;
            branchName: string | null;
        }>
    >('tenant.fn_staff_list', context.tenantId, effectiveBranch);

    const activeStaff = (staffList ?? []).filter(s => s.isActive !== false);
    const records = await query<{
        user_id: string;
        session_date: string;
        status: string;
        check_in_time: string | null;
        check_out_time: string | null;
        remarks: string | null;
    }>(
        `SELECT user_id, session_date::text AS session_date, status,
                check_in_time::text, check_out_time::text, remarks
         FROM tenant.staff_attendance_records
         WHERE tenant_id = $1 AND session_date BETWEEN $2::date AND $3::date`,
        [context.tenantId, params.from, params.to]
    );

    const recMap = new Map(records.map(r => [`${r.user_id}:${r.session_date}`, r]));
    const days = dates.map(date => {
        const wd = isoWeekday(date);
        return { date, weekday: wd, isScheduled: wd <= 6 };
    });

    const staff = activeStaff.map(s => {
        const dayRecords: Record<string, { status: AttendanceStatus | null; isScheduled: boolean; checkInTime: string | null; checkOutTime: string | null; remarks: string | null }> = {};
        const workingStatuses: Array<AttendanceStatus | null> = [];
        for (const d of days) {
            const rec = recMap.get(`${s.userId}:${d.date}`);
            const status = normalizeStatus(rec?.status);
            dayRecords[d.date] = {
                status,
                isScheduled: d.isScheduled,
                checkInTime: rec?.check_in_time ? rec.check_in_time.slice(0, 5) : null,
                checkOutTime: rec?.check_out_time ? rec.check_out_time.slice(0, 5) : null,
                remarks: rec?.remarks ?? null,
            };
            if (d.isScheduled || status !== null) workingStatuses.push(status);
        }
        return {
            userId: s.userId,
            membershipId: s.membershipId,
            name: s.fullName,
            role: s.role,
            title: s.title || s.role,
            branchName: s.branchName || 'All Branches',
            days: dayRecords,
            summary: summarizeCounts(workingStatuses),
        };
    });

    return { from: params.from, to: params.to, days, staff };
}

export async function getStaffMonthly(
    context: AuthContext,
    params: { month: string; branchId?: string | null; userId?: string | null }
) {
    await ensureAttendanceSchema();
    const { from, to, dates } = getMonthRange(params.month);
    const effectiveBranch =
        context.restrictedBranchId ??
        (params.branchId && params.branchId !== 'all' ? params.branchId : null);

    const staffList = await callFn<
        Array<{
            membershipId: string;
            userId: string;
            fullName: string;
            email: string;
            role: string;
            title: string;
            isActive: boolean;
            branchId: string | null;
            branchName: string | null;
        }>
    >('tenant.fn_staff_list', context.tenantId, effectiveBranch);

    const activeStaff = (staffList ?? []).filter(s => s.isActive !== false);

    if (params.userId) {
        const member = activeStaff.find(s => s.userId === params.userId) ?? null;
        const records = await query<{
            attendance_id: string;
            session_date: string;
            status: string;
            check_in_time: string | null;
            check_out_time: string | null;
            remarks: string | null;
            marked_by_name: string | null;
            created_at: string;
        }>(
            `SELECT sar.attendance_id, sar.session_date::text AS session_date, sar.status,
                    sar.check_in_time::text, sar.check_out_time::text, sar.remarks,
                    u.full_name AS marked_by_name, sar.created_at::text
             FROM tenant.staff_attendance_records sar
             LEFT JOIN identity_app.users u ON u.user_id = sar.recorded_by_actor_id
             WHERE sar.tenant_id = $1 AND sar.user_id = $2::uuid AND sar.session_date BETWEEN $3::date AND $4::date`,
            [context.tenantId, params.userId, from, to]
        );
        const recMap = new Map(records.map(r => [r.session_date, r]));
        const workingStatuses: Array<AttendanceStatus | null> = [];
        const today = new Date().toISOString().slice(0, 10);

        const days = dates.map(date => {
            const wd = isoWeekday(date);
            const isScheduled = wd <= 6;
            const rec = recMap.get(date);
            const status = normalizeStatus(rec?.status);
            if (status !== null) workingStatuses.push(status);
            else if (isScheduled && date <= today) workingStatuses.push(null);

            return {
                date,
                weekday: wd,
                isScheduled,
                record: rec
                    ? {
                          attendanceId: rec.attendance_id,
                          status: status ?? 'present',
                          checkInTime: rec.check_in_time ? rec.check_in_time.slice(0, 5) : null,
                          checkOutTime: rec.check_out_time ? rec.check_out_time.slice(0, 5) : null,
                          remarks: rec.remarks,
                          markedByName: rec.marked_by_name,
                          markedAt: rec.created_at,
                      }
                    : null,
            };
        });

        return {
            mode: 'individual' as const,
            month: params.month,
            staffMember: member
                ? {
                      userId: member.userId,
                      membershipId: member.membershipId,
                      name: member.fullName,
                      email: member.email,
                      role: member.role,
                      title: member.title || member.role,
                      branchName: member.branchName || 'All Branches',
                  }
                : null,
            days,
            summary: summarizeCounts(workingStatuses),
        };
    }

    const userIds = activeStaff.map(s => s.userId);
    const records =
        userIds.length > 0
            ? await query<{ session_date: string; status: string }>(
                  `SELECT session_date::text AS session_date, status
                   FROM tenant.staff_attendance_records
                   WHERE tenant_id = $1 AND user_id = ANY($2::uuid[]) AND session_date BETWEEN $3::date AND $4::date`,
                  [context.tenantId, userIds, from, to]
              )
            : [];

    const byDate = new Map<string, string[]>();
    for (const r of records) {
        if (!byDate.has(r.session_date)) byDate.set(r.session_date, []);
        byDate.get(r.session_date)!.push(r.status);
    }

    const totalEligible = activeStaff.length;
    const days = dates.map(date => {
        const wd = isoWeekday(date);
        const recs = byDate.get(date) ?? [];
        const counts = summarizeCounts(recs);
        return {
            date,
            weekday: wd,
            isScheduled: wd <= 6,
            totalEligible,
            present: counts.present,
            absent: counts.absent,
            late: counts.late,
            halfDay: counts.halfDay,
            onLeave: counts.onLeave,
            notMarked: Math.max(0, totalEligible - recs.length),
        };
    });

    return {
        mode: 'group' as const,
        month: params.month,
        totalEligible,
        days,
    };
}

export async function saveStudentAttendance(
    context: AuthContext,
    params: {
        batchId: string;
        sessionDate: string;
        subjectId?: string | null;
        records: Array<{ studentId: string; status: string; remarks?: string | null }>;
    }
) {
    await ensureAttendanceSchema();
    validDate(params.sessionDate, 'Session date');
    const today = await academyToday({ query }, context.tenantId);
    if (params.sessionDate > today) {
        invalid(`Attendance cannot be recorded for a future session (${params.sessionDate}).`);
    }
    if (!(await batchInScope(context, params.batchId))) {
        throw forbidden('This batch is not available to you.');
    }
    // No attendance before the batch began (QA BUG-A-04/S-08: a date 400 days back was accepted)
    const [batchStart] = await query<{ start_date: string | null }>(`SELECT start_date::text FROM academics.batches WHERE tenant_id = $1 AND batch_id = $2::uuid`, [context.tenantId, params.batchId]);
    if (batchStart?.start_date && params.sessionDate < batchStart.start_date) {
        invalid(`Attendance cannot be recorded before the batch started (${batchStart.start_date}).`);
    }
    const statuses = params.records.map(item => requireStatus(item.status));
    const remarksList = params.records.map(item => cleanRemarks(item.remarks));
    // No attendance for a day before the learner joined the batch: the enrollment date is part of the fee record, and an
    // earlier mark later blocks a course transfer. Same date rule as the fee-consumption check (B-13). Checked before saving.
    if (params.records.length > 0) {
        const joined = await query<{ name: string; enrolled_at: string | Date; timezone: string | null }>(
            `SELECT s.first_name || ' ' || s.last_name AS name, e.enrolled_at, o.timezone
             FROM academics.enrollments e
             JOIN academics.students s ON s.student_id = e.student_id
             JOIN tenant.organizations o ON o.tenant_id = e.tenant_id
             WHERE e.tenant_id = $1 AND e.batch_id = $2::uuid AND e.student_id::text = ANY($3::text[])
               AND e.status IN ('enrolled', 'confirmed', 'active', 'approved') AND e.enrolled_at IS NOT NULL`,
            [context.tenantId, params.batchId, params.records.map(r => String(r.studentId))]);
        for (const j of joined) {
            const day = dateIn(j.timezone, new Date(j.enrolled_at));
            if (params.sessionDate < day) invalid(`${j.name} joined this batch on ${day}; attendance cannot be recorded for ${params.sessionDate}.`);
        }
    }

    const subjectId = params.subjectId && params.subjectId !== 'all' ? params.subjectId : null;
    let savedCount = 0;
    const newlyAbsent: string[] = [];

    for (const [index, item] of params.records.entries()) {
        const status = statuses[index];
        const remarks = remarksList[index];
        const enrolled = await query<{ enrollment_id: string }>(
            `SELECT e.enrollment_id
             FROM academics.enrollments e
             WHERE e.tenant_id = $1 AND e.batch_id = $2::uuid AND e.student_id = $3::uuid
               AND e.status IN ('enrolled', 'confirmed', 'active', 'approved')
               -- A withdrawn student is not marked, even with an enrollment left open from before (QA retest #13)
               AND NOT EXISTS (SELECT 1 FROM academics.students ws WHERE ws.student_id = e.student_id AND ws.status = 'withdrawn')
               AND ($4::uuid IS NULL OR EXISTS (
                   SELECT 1 FROM academics.enrollment_subjects es
                   WHERE es.enrollment_id = e.enrollment_id AND es.subject_id = $4::uuid AND es.status = 'active'
               ))
             LIMIT 1`,
            [context.tenantId, params.batchId, item.studentId, subjectId]
        );
        if (enrolled.length === 0) {
            invalid(`Student ${item.studentId} is not enrolled in the selected batch/subject.`);
        }

        const existing = await query<{ attendance_id: string; status: string; remarks: string | null }>(
            `SELECT attendance_id, status, remarks
             FROM academics.attendance_records
             WHERE tenant_id = $1 AND batch_id = $2::uuid AND student_id = $3::uuid AND session_date = $4::date
               AND (($5::uuid IS NULL AND subject_id IS NULL) OR ($5::uuid IS NOT NULL AND subject_id = $5::uuid))
             LIMIT 1`,
            [context.tenantId, params.batchId, item.studentId, params.sessionDate, subjectId]
        );

        if (status === 'absent' && (existing.length === 0 || existing[0].status !== 'absent')) newlyAbsent.push(item.studentId);

        if (existing.length > 0) {
            await query(
                `UPDATE academics.attendance_records
                 SET status = $1, remarks = $2, recorded_by_actor_id = $3, updated_at = clock_timestamp()
                 WHERE attendance_id = $4::uuid AND tenant_id = $5`,
                [status, remarks, context.actorId, existing[0].attendance_id, context.tenantId]
            );
            if (existing[0].status !== status || (existing[0].remarks || null) !== remarks) {
                await query(
                    `INSERT INTO audit.compliance_logs (tenant_id, actor_id, action, entity_type, entity_id, correlation_id, details)
                     VALUES ($1, $2, 'attendance.updated', 'student', $3, gen_random_uuid()::text, $4::jsonb)`,
                    [
                        context.tenantId,
                        context.actorId,
                        item.studentId,
                        JSON.stringify({
                            batchId: params.batchId,
                            subjectId,
                            date: params.sessionDate,
                            previousStatus: existing[0].status,
                            newStatus: status,
                            previousRemarks: existing[0].remarks,
                            newRemarks: remarks,
                        }),
                    ]
                );
            }
        } else {
            await query(
                `INSERT INTO academics.attendance_records (
                    tenant_id, batch_id, subject_id, student_id, session_date, status, remarks, recorded_by_actor_id
                 ) VALUES ($1, $2::uuid, $3::uuid, $4::uuid, $5::date, $6, $7, $8)`,
                [
                    context.tenantId,
                    params.batchId,
                    subjectId,
                    item.studentId,
                    params.sessionDate,
                    status,
                    remarks,
                    context.actorId,
                ]
            );
        }
        savedCount++;
    }

    await query(
        `INSERT INTO audit.compliance_logs (tenant_id, actor_id, action, entity_type, entity_id, correlation_id, details)
         VALUES ($1, $2, 'attendance.marked_batch', 'batch', $3, gen_random_uuid()::text, $4::jsonb)`,
        [
            context.tenantId,
            context.actorId,
            params.batchId,
            JSON.stringify({ batchId: params.batchId, subjectId, date: params.sessionDate, count: savedCount }),
        ]
    );

    // Parents hear about an absence the same day (once per child, date and subject)
    for (const studentId of newlyAbsent) {
        await notifyGuardians({
            tenantId: context.tenantId, studentIds: [studentId], page: 'attendance',
            module: 'attendance', eventType: 'attendance.absent.parent', priority: 'high',
            title: 'Marked absent',
            message: `Your child was marked absent on ${params.sessionDate}. If this is wrong, please contact the academy.`,
            entityType: 'student', entityId: studentId, createdBy: context.actorId,
            dedupeKey: `parent:absent:${studentId}:${params.sessionDate}:${subjectId ?? 'all'}`,
        });
    }

    return { success: true, markedCount: savedCount, sessionDate: params.sessionDate };
}

export async function saveStaffAttendance(
    context: AuthContext,
    params: {
        sessionDate: string;
        records: Array<{
            userId: string;
            branchId?: string | null;
            status: string;
            checkInTime?: string | null;
            checkOutTime?: string | null;
            remarks?: string | null;
        }>;
    }
) {
    await ensureAttendanceSchema();
    validDate(params.sessionDate, 'Session date');
    const today = await academyToday({ query }, context.tenantId);
    if (params.sessionDate > today) {
        invalid(`Attendance cannot be recorded for a future date (${params.sessionDate}).`);
    }

    // Every record is checked before anything is written, so one bad row does not leave the day half-saved
    const checked = [];
    for (const r of params.records) {
        if (!r || typeof r !== 'object') invalid('Each staff attendance record must be an object.');
        if (!r.userId || !r.status) continue;
        const userId = uuid(r.userId, 'Staff member') as string;
        const status = requireStatus(r.status);
        const checkIn = optionalTime(r.checkInTime, 'Check-in time');
        const checkOut = optionalTime(r.checkOutTime, 'Check-out time');
        const remarks = cleanRemarks(r.remarks);

        // Only active staff memberships of this tenant (never Guardians) can be marked
        const members = await query<{ branch_id: string | null }>(
            `SELECT branch_id FROM tenant.memberships
             WHERE tenant_id = $1 AND user_id = $2::uuid AND is_active AND role <> 'Guardian'`,
            [context.tenantId, userId]
        );
        if (members.length === 0) invalid('Staff member not found.');
        // A branch-restricted user sees staff of their own branch and tenant-wide staff (as fn_staff_list does)
        const restricted = context.restrictedBranchId;
        const member = restricted ? members.find(m => !m.branch_id || m.branch_id === restricted) : members.find(m => m.branch_id) ?? members[0];
        if (!member) throw forbidden('This staff member is not in your branch.');

        // The branch comes from the staff member (or the user's own branch), never blindly from the body
        let branchId = member.branch_id ?? restricted ?? null;
        if (!branchId && r.branchId) {
            const requested = uuid(r.branchId, 'Branch') as string;
            const [branch] = await query<{ branch_id: string }>(
                `SELECT branch_id FROM tenant.branches WHERE tenant_id = $1 AND branch_id = $2::uuid`, [context.tenantId, requested]);
            if (!branch) invalid('Branch not found.');
            branchId = branch.branch_id;
        } else if (restricted && r.branchId && r.branchId !== restricted) {
            throw forbidden('You can only record attendance for your own branch.');
        }

        const existing = await query<{ status: string; remarks: string | null; check_in_time: string | null; check_out_time: string | null }>(
            `SELECT status, remarks, check_in_time::text, check_out_time::text
             FROM tenant.staff_attendance_records WHERE tenant_id = $1 AND user_id = $2::uuid AND session_date = $3::date`,
            [context.tenantId, userId, params.sessionDate]
        );
        // The upsert keeps a saved time when none is sent, so compare against what the row will end up with
        const finalIn = (checkIn ?? existing[0]?.check_in_time ?? null)?.slice(0, 5) ?? null;
        const finalOut = (checkOut ?? existing[0]?.check_out_time ?? null)?.slice(0, 5) ?? null;
        if (finalIn && finalOut && finalOut <= finalIn) invalid('Check-out time must be after check-in time.');
        checked.push({ userId, status, checkIn, checkOut, remarks, branchId, existing });
    }

    let savedCount = 0;
    for (const r of checked) {
        const { status, existing } = r;

        await query(
            `INSERT INTO tenant.staff_attendance_records (
                tenant_id, branch_id, user_id, session_date, status, check_in_time, check_out_time, remarks, recorded_by_actor_id
            ) VALUES ($1, $2, $3::uuid, $4::date, $5, $6::time, $7::time, $8, $9)
            ON CONFLICT (tenant_id, user_id, session_date)
            DO UPDATE SET
                status = EXCLUDED.status,
                check_in_time = COALESCE(EXCLUDED.check_in_time, tenant.staff_attendance_records.check_in_time),
                check_out_time = COALESCE(EXCLUDED.check_out_time, tenant.staff_attendance_records.check_out_time),
                remarks = EXCLUDED.remarks,
                recorded_by_actor_id = EXCLUDED.recorded_by_actor_id,
                updated_at = clock_timestamp()`,
            [
                context.tenantId,
                r.branchId,
                r.userId,
                params.sessionDate,
                status,
                r.checkIn,
                r.checkOut,
                r.remarks,
                context.actorId,
            ]
        );

        if (existing.length > 0 && existing[0].status !== status) {
            await query(
                `INSERT INTO audit.compliance_logs (tenant_id, actor_id, action, entity_type, entity_id, correlation_id, details)
                 VALUES ($1, $2, 'staff_attendance.updated', 'staff', $3, gen_random_uuid()::text, $4::jsonb)`,
                [
                    context.tenantId,
                    context.actorId,
                    r.userId,
                    JSON.stringify({
                        date: params.sessionDate,
                        previousStatus: existing[0].status,
                        newStatus: status,
                    }),
                ]
            );
        }
        savedCount++;
    }

    return { savedCount, sessionDate: params.sessionDate };
}

export async function getAttendanceAudit(
    context: AuthContext,
    params: { entityType: 'student' | 'staff'; entityId: string; date: string }
) {
    const rows = await query<{
        log_id: string;
        action: string;
        actor_name: string | null;
        details: Record<string, unknown>;
        created_at: string;
    }>(
        `SELECT cl.log_id, cl.action, u.full_name AS actor_name, cl.details, cl.created_at::text
         FROM audit.compliance_logs cl
         LEFT JOIN identity_app.users u ON u.user_id = cl.actor_id
         WHERE cl.tenant_id = $1
           AND cl.entity_type = $2
           AND cl.entity_id = $3
           AND cl.details->>'date' = $4
           AND cl.action IN ('attendance.updated', 'staff_attendance.updated', 'attendance.record_deleted')
         ORDER BY cl.created_at DESC
         LIMIT 20`,
        [context.tenantId, params.entityType, params.entityId, params.date]
    );
    return rows.map(r => ({
        logId: r.log_id,
        action: r.action,
        actorName: r.actor_name ?? 'System',
        details: r.details,
        createdAt: r.created_at,
    }));
}
