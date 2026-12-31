import { NextRequest } from 'next/server';
import { randomUUID } from 'node:crypto';
import { callFn, query, withTransaction } from '@/lib/db/db';
import { authorize, type RequestContext } from '@/lib/api/context';
import { can } from '@/lib/auth';
import { ok, fail, problem } from '@/lib/api/respond';
import { requireGuardianInScope, staffScope, studentIdsInScope, studentIdsVisible } from '@/lib/api/scope';
import { scheduledTests } from '@/lib/portal-tests';
import { academyManagerIds, emitNotification } from '@/lib/notifications/service';
import { academyToday } from '@/lib/billing/course-period';
import { writeAudit } from '@/lib/billing/credit-ledger';
import { otherParentAcademies, wardProfiles, wardRefunds, wardSessions } from '@/lib/portal-extras';

type WardActivities = Record<'teams' | 'events' | 'memberships' | 'assessments' | 'equipment', unknown[]>;
const EMPTY_ACTIVITIES: WardActivities = { teams: [], events: [], memberships: [], assessments: [], equipment: [] };

/**
 * The children's sports / activity records for the portal (QA S-020): teams, upcoming and recent fixtures and
 * tournaments (entered, or played by their team), memberships, skill reports and equipment on loan.
 */
async function wardActivities(tenantId: string, wardIds: string[]) {
    const out = new Map<string, WardActivities>();
    if (wardIds.length === 0) return out;
    const get = (id: string) => {
        if (!out.has(id)) out.set(id, { teams: [], events: [], memberships: [], assessments: [], equipment: [] });
        return out.get(id)!;
    };
    const today = await academyToday({ query }, tenantId);
    const [teams, events, memberships, assessments, equipment] = await Promise.all([
        query<{ student_id: string; name: string; discipline: string | null; position: string | null; jersey_number: number | null; is_captain: boolean; coach: string | null }>(
            `SELECT tm.student_id, t.name, t.discipline, tm.position, tm.jersey_number, tm.is_captain, u.full_name AS coach
             FROM activities.team_members tm JOIN activities.teams t ON t.team_id = tm.team_id
             LEFT JOIN identity_app.users u ON u.user_id = t.coach_user_id
             WHERE t.tenant_id = $1 AND tm.student_id = ANY($2::uuid[]) AND t.is_active ORDER BY t.name`, [tenantId, wardIds]),
        query<{ student_id: string; event_id: string; kind: string; title: string; event_date: string; start_time: string | null; venue: string | null;
                status: string; opponent: string | null; our_score: string | null; opponent_score: string | null; result: string | null; my_result: string | null; winner: string | null; team_name: string | null; home_away: string | null; entry_status: string }>(
            `SELECT DISTINCT ON (x.student_id, e.event_id) x.student_id, e.event_id, e.kind, e.title, e.event_date::text, to_char(e.start_time, 'HH24:MI') AS start_time,
                    e.venue, e.status, e.opponent, e.our_score, e.opponent_score, e.result, x.my_result,
                    to_jsonb(e) ->> 'winner' AS winner, COALESCE(tm_team.name, to_jsonb(e) ->> 'team_name') AS team_name, e.home_away, x.entry_status
             FROM activities.events e
             LEFT JOIN activities.teams tm_team ON tm_team.team_id = e.team_id
             JOIN (SELECT ep.event_id, ep.student_id, ep.result AS my_result, COALESCE(to_jsonb(ep) ->> 'entry_status', 'approved') AS entry_status
                         FROM activities.event_participants ep
                         WHERE COALESCE(to_jsonb(ep) ->> 'entry_status', 'approved') NOT IN ('rejected', 'cancelled')
                   UNION ALL
                   SELECT ev.event_id, tm.student_id, NULL, 'approved' FROM activities.events ev JOIN activities.team_members tm ON tm.team_id = ev.team_id) x
               ON x.event_id = e.event_id
             WHERE e.tenant_id = $1 AND x.student_id = ANY($2::uuid[])
               AND e.event_date >= $3::date - 365 AND e.event_date <= $3::date + 90
             ORDER BY x.student_id, e.event_id`, [tenantId, wardIds, today]),
        query<{ student_id: string; plan_name: string; start_date: string; end_date: string; status: string; amount: string; days_left: number; payment_status: string | null; payment_method: string | null }>(
            `SELECT student_id, plan_name, start_date::text, end_date::text,
                    CASE WHEN status IN ('paused', 'cancelled') THEN status
                         WHEN end_date < $3::date THEN 'expired'
                         WHEN start_date > $3::date THEN 'upcoming'
                         WHEN end_date <= $3::date + 7 THEN 'expiring' ELSE 'active' END AS status,
                    amount::text, (end_date - $3::date) AS days_left, to_jsonb(m) ->> 'payment_status' AS payment_status, to_jsonb(m) ->> 'payment_method' AS payment_method
             FROM activities.memberships m WHERE tenant_id = $1 AND student_id = ANY($2::uuid[]) ORDER BY end_date DESC`, [tenantId, wardIds, today]),
        // The instructor's written feedback (remarks) and the next grade reach the parent too (QA E2E-2)
        query<{ student_id: string; title: string; kind: string; assessed_on: string; overall_score: string | null; current_level: string | null; target_level: string | null;
            result: string; scores: unknown; remarks: string | null; assessor: string | null }>(
            `SELECT a.student_id, a.title, a.kind, a.assessed_on::text, a.overall_score::text, a.current_level, a.target_level, a.result, a.scores,
                    NULLIF(btrim(a.remarks), '') AS remarks, u.full_name AS assessor
             FROM activities.assessments a LEFT JOIN identity_app.users u ON u.user_id = a.assessor_user_id
             WHERE a.tenant_id = $1 AND a.student_id = ANY($2::uuid[])
             ORDER BY a.assessed_on DESC, a.created_at DESC LIMIT 200`, [tenantId, wardIds]), // every kind: grade exams and practice reviews too (QA BUG-C01)
        query<{ student_id: string; name: string; quantity: number; issued_on: string; due_on: string | null }>(
            `SELECT x.student_id, i.name, x.quantity, x.issued_on::text, x.due_on::text
             FROM activities.inventory_issues x JOIN activities.inventory_items i ON i.item_id = x.item_id
             WHERE x.tenant_id = $1 AND x.student_id = ANY($2::uuid[]) AND x.status = 'issued' ORDER BY x.issued_on DESC`, [tenantId, wardIds]),
    ]);
    for (const r of teams) get(r.student_id).teams.push({ name: r.name, discipline: r.discipline, position: r.position, jerseyNumber: r.jersey_number, isCaptain: r.is_captain, coach: r.coach });
    for (const r of events.sort((a, b) => a.event_date.localeCompare(b.event_date))) get(r.student_id).events.push({
        eventId: r.event_id, kind: r.kind, title: r.title, date: r.event_date, startTime: r.start_time, venue: r.venue, status: r.status,
        opponent: r.opponent, score: r.our_score && r.opponent_score ? `${r.our_score} – ${r.opponent_score}` : null, result: r.result, myResult: r.my_result, winner: r.winner,
        teamName: r.team_name, homeAway: r.home_away, entryStatus: r.entry_status,
    });
    for (const r of memberships) get(r.student_id).memberships.push({ planName: r.plan_name, startDate: r.start_date, endDate: r.end_date, status: r.status, amount: Number(r.amount), daysLeft: r.days_left, paymentStatus: r.payment_status, paymentMethod: r.payment_method });
    for (const r of assessments) get(r.student_id).assessments.push({ kind: r.kind, title: r.title, date: r.assessed_on, overallScore: r.overall_score === null ? null : Number(r.overall_score), level: r.current_level, targetLevel: r.target_level, result: r.result, scores: r.scores, remarks: r.remarks, assessor: r.assessor });
    for (const r of equipment) get(r.student_id).equipment.push({ name: r.name, quantity: r.quantity, issuedOn: r.issued_on, dueOn: r.due_on });
    return out;
}
import * as v from '@/lib/api/validate';

/** A practice day: a real date, not in the future and at most a year back; hours above 0 and up to 24 (DB check). */
function checkPractice(date: unknown, hours: unknown, today: string) {
    const day = v.date(date, 'Practice date') as string;
    if (day > today) v.invalid('Practice can only be logged for today or earlier.');
    if ((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / 86_400_000 > 366) {
        v.invalid('Practice older than one year cannot be logged.');
    }
    const h = v.num(hours, 'Practice hours', { max: 24 }) as number;
    if (h <= 0) v.invalid('Practice hours must be more than 0.');
    if (Math.round(h * 10) !== h * 10) v.invalid('Practice hours can have at most one decimal place.');
    return { day, hours: h };
}

/**
 * One practice entry per child per day: saving a day that already has one updates its hours, drill and notes instead of
 * adding a second entry (saving the same week twice used to double it). Locked per child and day, so two quick saves
 * cannot both insert.
 */
async function savePracticeDay(tenantId: string, guardianId: string, studentId: string, day: string, hours: number, piece: string | null, notes: string | null, actorId: string) {
    return withTransaction(async tx => {
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`practice:${tenantId}:${studentId}:${day}`]);
        const [existing] = await tx.query<{ log_id: string }>(
            `SELECT log_id FROM engagement.practice_logs WHERE tenant_id = $1 AND student_id = $2 AND log_date = $3::date ORDER BY created_at LIMIT 1`,
            [tenantId, studentId, day]);
        if (existing) {
            await tx.query(`UPDATE engagement.practice_logs SET hours = $1, piece = $2, notes = $3, recorded_by_actor_id = $4 WHERE log_id = $5`,
                [hours, piece, notes, actorId, existing.log_id]);
            await tx.query(
                `INSERT INTO audit.compliance_logs (tenant_id, actor_id, action, entity_type, entity_id, correlation_id, details)
                 VALUES ($1, $2, 'practice.updated', 'student', $3, gen_random_uuid()::text, jsonb_build_object('date', $4::text, 'hours', $5::numeric, 'piece', $6::text))`,
                [tenantId, actorId, studentId, day, hours, piece]);
            return { updated: true };
        }
        await tx.query('SELECT engagement.fn_practice_log_create($1, $2, $3, $4::date, $5, $6, $7, $8)', [tenantId, guardianId, studentId, day, hours, piece, notes, actorId]);
        return { updated: false };
    });
}
const practiceTotal = async (tenantId: string, studentId: string) =>
    Number((await query<{ total: string | null }>(`SELECT SUM(hours)::text AS total FROM engagement.practice_logs WHERE tenant_id = $1 AND student_id = $2`, [tenantId, studentId]))[0]?.total ?? 0);

/** Drill / piece (column VARCHAR(255)) and notes of a practice log, within their limits. */
function practiceText(piece: unknown, notes: unknown) {
    return { piece: v.text(piece, 'Drill / piece', { max: 120, optional: true }), notes: v.text(notes, 'Notes', { max: 500, optional: true }) };
}

/** Home branch of a child, used to route a parent's action to the right branch staff. */
async function studentBranch(tenantId: string, studentId: string): Promise<string | null> {
    const [row] = await query<{ branch_id: string | null }>(`SELECT branch_id FROM academics.students WHERE tenant_id = $1 AND student_id = $2`, [tenantId, studentId]);
    return row?.branch_id ?? null;
}
import { listStudentIdCards, type StudentIdCardRecord } from '@/lib/academics/id-cards';
import {
    getStudentCourseFeeBreakdown,
    captureFeePaymentOrder,
    checkFeePaymentOrder,
    createFeePaymentOrder,
    declareManualPayment,
    failFeePaymentOrder,
    reconcileFeePaymentOrders,
    type StudentCourseBreakdown
} from '@/lib/billing/fee-installments';

/**
 * Parent & Student Self-Service Portal API
 * Traceability: TDD Section 8, 9; FRD Parent & Student Portal
 *
 * Guardians see their own household (resolved from their signed-in user). Staff with portal access
 * may preview any household of their academy with ?guardianId=…
 */
interface Household {
    guardianId: string;
    householdId?: string;
    academicSession?: string;
    guardianName?: string;
    guardianEmail?: string;
    organizationName?: string;
    academyType?: string;
    currency?: string;
    logoUrl?: string | null;
    notices?: Array<any>;
    achievementBoard?: Array<any>;
    advisoryRequests?: Array<{
        bookingId: string; studentId: string; studentName: string; mentorName: string | null;
        slotAt: string; topic: string; status: string; createdAt: string;
    }>;
    absenceRequests?: Array<{
        requestId: string; studentId: string; fromDate: string; toDate: string; reason: string;
        makeupRequested: boolean; status: string; createdAt: string;
    }>;
    wards: Array<{
        id: string;
        name: string;
        preferredName: string;
        balance: number;
        creditBalance?: number;
        enrollmentNumber?: string;
        courses?: StudentCourseBreakdown[];
        idCard?: StudentIdCardRecord | null;
        invoices: Array<{
            id: string;
            invoiceNumber: string;
            billingPeriod?: string;
            designation: string;
            subtitle?: string;
            amount: number;
            balance: number;
            status: string;
            overdue_status?: string;
            late_fee_amount?: number;
            days_overdue?: number;
            receipt_number?: string;
            payment_method?: string;
        }>;
        payments: Array<{
            paymentId: string;
            receiptNumber: string;
            paidAt: string;
            amount: number;
            paymentMethod: string;
            reference: string;
            status: string;
            invoiceNumber?: string;
            designation?: string;
        }>;
        [key: string]: any;
    }>;
}

// Guardians, or staff allowed to preview the portal
async function authorizePortal(req: NextRequest) {
    const context = await authorize(req, null);
    if (context instanceof Response || context.actorRole === 'Guardian' || context.isPlatformAdmin || can(context.actorRole, 'portal.read')) {
        return context;
    }
    return await authorize(req, 'portal.read');
}

async function loadHousehold(context: RequestContext, guardianId: string | null): Promise<Household> {
    let household: Household;
    // Staff preview only households of the students in their batches; with none, the sample household
    const students = await studentIdsInScope(context);
    if (context.actorRole !== 'Guardian' && guardianId) {
        v.uuid(guardianId, 'Parent');
        await requireGuardianInScope(context, guardianId);
    }
    if (context.actorRole !== 'Guardian' && !guardianId && context.restrictedBranchId && !students) {
        // Without a chosen parent, a branch manager starts at a family of their own branch (QA F7-02)
        const [own] = await query<{ guardian_id: string }>(
            `SELECT l.guardian_id FROM academics.student_guardian_links l JOIN academics.students s ON s.student_id = l.student_id
             WHERE s.tenant_id = $1 AND (s.branch_id = $2 OR EXISTS (SELECT 1 FROM academics.enrollments e JOIN academics.batches b ON b.batch_id = e.batch_id
                   WHERE e.student_id = s.student_id AND b.branch_id = $2)) ORDER BY l.guardian_id LIMIT 1`, [context.tenantId, context.restrictedBranchId]);
        if (!own) throw Object.assign(new Error('There is no parent in your branch to preview yet.'), { code: 'P0002' });
        guardianId = own.guardian_id;
    }
    if (students && !guardianId) {
        const [own] = await query<{ guardian_id: string }>(
            `SELECT l.guardian_id FROM academics.student_guardian_links l JOIN academics.guardians g ON g.guardian_id = l.guardian_id
             WHERE g.tenant_id = $1 AND l.student_id = ANY($2::uuid[]) ORDER BY g.user_id IS NULL, g.last_name, g.first_name LIMIT 1`, [context.tenantId, [...students]]);
        guardianId = own?.guardian_id ?? '00000000-0000-0000-0000-000000000000';
    }

    if (context.actorRole === 'Guardian') {
        household = await callFn<Household>('reporting.fn_guardian_household', context.tenantId, null, context.actorId);
    } else {
        try {
            household = await callFn<Household>('reporting.fn_guardian_household', context.tenantId, guardianId, null);
        } catch (err) {
            // A preview shows a real family only; never made-up sample data (QA F7-08)
            if (((err as Error)?.message ?? '').includes('Guardian household not found')) {
                throw Object.assign(new Error('There is no parent to preview yet. Add a parent with a linked student first.'), { code: 'P0002' });
            }
            throw err;
        }
    }

    // A branch manager's preview shows only the children of their branch (QA BUG-P-10: a sibling in another branch showed)
    const visible = context.actorRole === 'Guardian' ? null : (students ?? await studentIdsVisible(context));
    if (visible && household.guardianId !== 'preview-mode') {
        household.wards = household.wards.filter(w => visible.has(w.id));
        if (household.wards.length === 0) throw Object.assign(new Error('This household has no student in a batch assigned to you.'), { code: '42501' });
    }
    // A child who has left the academy shows as such, not with a stale standing (QA F7-06)
    if (household.wards.length > 0) {
        const left = await query<{ student_id: string; status: string }>(
            `SELECT student_id, status FROM academics.students WHERE tenant_id = $1 AND student_id = ANY($2::uuid[]) AND status IN ('withdrawn', 'completed')`,
            [context.tenantId, household.wards.map(w => w.id)]);
        for (const w of household.wards) {
            const gone = left.find(l => l.student_id === w.id);
            if (gone) w.standing = gone.status === 'withdrawn' ? 'Withdrawn' : 'Completed';
        }
    }
    const scope = await staffScope(context);

    // Enrich wards with structured course fee breakdowns and digital ID cards
    if (household && Array.isArray(household.wards)) {
        const realWardIds = household.wards.map(w => w.id).filter(id => id && id !== 'demo-ward-1');
        const cards = realWardIds.length > 0
            ? await listStudentIdCards(context.tenantId, { studentIds: realWardIds }).catch(() => [])
            : [];
        const cardByStudent = new Map<string, StudentIdCardRecord>();
        for (const c of cards) {
            if (!cardByStudent.has(c.studentId)) cardByStudent.set(c.studentId, c);
        }

        for (const ward of household.wards) {
            ward.idCard = cardByStudent.get(ward.id) ?? null;
            if (ward.id && ward.id !== 'demo-ward-1') {
                try {
                    const breakdown = await getStudentCourseFeeBreakdown(context.tenantId, ward.id);
                    // Charges with no course (entry fees, rentals, kits) are listed as "Other fees & charges", not as a course
                    const realCourses = breakdown.courses.filter(c => c.courseId !== 'general-dues');
                    ward.courses = scope ? realCourses.filter(c => c.batchId && scope.batchIds.includes(c.batchId)) : realCourses;
                    ward.balance = scope ? ward.courses.reduce((t, c) => t + c.balanceAmount, 0) : breakdown.totalBalance;
                    ward.creditBalance = breakdown.creditBalance;
                    ward.enrollmentNumber = breakdown.student.enrollmentNumber;
                    ward.academy = breakdown.academy;
                    // Same receipts as the Finance panel, from the payment records
                    ward.payments = (scope ? ward.courses : breakdown.courses).flatMap(c => c.payments)
                        .sort((a, b) => new Date(b.paidAt).getTime() - new Date(a.paidAt).getTime());
                    ward.enrollmentNumber = breakdown.student.enrollmentNumber;
                } catch (e) {
                    console.warn(`[Portal] Could not load course breakdown for ward ${ward.id}:`, (e as Error).message);
                }
            } else if (ward.id === 'demo-ward-1') {
                ward.courses = [
                    {
                        enrollmentId: null,
                        enrollmentStatus: null,
                        courseId: 'demo-c1',
                        courseTitle: 'Core Subject & Practice',
                        courseCode: 'CORE-101',
                        batchName: 'Batch A',
                        branchName: 'Main Branch',
                        totalFee: 5000,
                        paidAmount: 2500,
                        balanceAmount: 2500,
                        creditApplied: 0,
                        pendingVerification: 0,
                        feePlan: null,
                        feePlanPending: false,
                        reviewOutstanding: 0,
                        advanceCredit: 0,
                        status: 'partially_paid',
                        isFullyPaid: false,
                        finalInvoiceNumber: 'FINAL-INV-CORE101-DEMO',
                        installments: [
                            {
                                invoiceId: 'inv-demo-1',
                                invoiceNumber: 'INV-DEMO-001',
                                installmentNumber: 1,
                                designation: 'Installment 1 of 2: Core Subject Tuition',
                                dueDate: new Date().toISOString().slice(0, 10),
                                amount: 2500,
                                originalAmount: 2500,
                                creditApplied: 0,
                                carriedForward: 0,
                                scheduledAmount: 2500,
                                scheduledDueDate: new Date().toISOString().slice(0, 10),
                                carriedOutstanding: 0,
                                carriedIn: 0,
                                carriedOut: 0,
                                scheduleAdjustment: 0,
                                issuedAt: new Date().toISOString(),
                                failedAttempt: null,
                                pendingVerification: 0,
                                paidAmount: 2500,
                                balanceAmount: 0,
                                status: 'paid',
                                lateFeeAmount: 0,
                                daysOverdue: 0,
                                receiptNumber: 'REC-DEMO-001',
                                paymentMethod: 'UPI',
                                payments: [{ paymentId: 'pay-1', amount: 2500, receiptNumber: 'REC-DEMO-001', paymentMethod: 'UPI', reference: 'DEMO-TXN-001', status: 'posted', createdAt: new Date().toISOString(), recordedBy: null }]
                            },
                            {
                                invoiceId: 'inv-demo-2',
                                invoiceNumber: 'INV-DEMO-002',
                                installmentNumber: 2,
                                designation: 'Installment 2 of 2: Core Subject Tuition',
                                dueDate: new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10),
                                amount: 2500,
                                originalAmount: 2500,
                                creditApplied: 0,
                                carriedForward: 0,
                                scheduledAmount: 2500,
                                scheduledDueDate: new Date().toISOString().slice(0, 10),
                                carriedOutstanding: 0,
                                carriedIn: 0,
                                carriedOut: 0,
                                scheduleAdjustment: 0,
                                issuedAt: new Date().toISOString(),
                                failedAttempt: null,
                                pendingVerification: 0,
                                paidAmount: 0,
                                balanceAmount: 2500,
                                status: 'pending',
                                lateFeeAmount: 0,
                                daysOverdue: 0,
                                payments: []
                            }
                        ],
                        payments: [
                            {
                                paymentId: 'pay-1',
                                receiptNumber: 'REC-DEMO-001',
                                amount: 2500,
                                paymentMethod: 'UPI',
                                reference: 'DEMO-TXN-001',
                                status: 'posted',
                                paidAt: new Date().toISOString(),
                                invoiceNumber: 'INV-DEMO-001',
                                designation: 'Installment 1 of 2: Core Subject Tuition',
                                recordedBy: null
                            }
                        ]
                    }
                ];
                ward.balance = 2500;
            }
        }
    }

    return household;
}

export async function GET(req: NextRequest) {
    const context = await authorizePortal(req);
    if (context instanceof Response) return context;
    try {
        const household = await loadHousehold(context, req.nextUrl.searchParams.get('guardianId'));
        const wardIds = household.wards.map(w => w.id).filter(id => id !== 'demo-ward-1');
        const tests = await scheduledTests(context.tenantId, wardIds);
        const logRows = wardIds.length > 0
            ? await query<{
                log_id: string; student_id: string; log_date: string; hours: number | string; piece: string | null; notes: string | null;
            }>(
                `SELECT log_id, student_id, log_date::text AS log_date, hours, piece, notes
                 FROM engagement.practice_logs
                 WHERE tenant_id = $1 AND student_id = ANY($2::uuid[])
                 ORDER BY log_date DESC, created_at DESC`,
                [context.tenantId, wardIds]
            )
            : [];
        const advisoryRows = wardIds.length > 0
            ? await query<{
                booking_id: string; student_id: string; student_name: string; mentor_name: string | null;
                slot_at: string; topic: string; status: string; created_at: string;
            }>(
                `SELECT ab.booking_id, ab.student_id,
                        concat_ws(' ', s.first_name, s.last_name) AS student_name,
                        mentor.full_name AS mentor_name,
                        ab.slot_at::text AS slot_at, ab.topic, ab.status, ab.created_at::text AS created_at
                 FROM engagement.advisory_bookings ab
                 JOIN academics.students s ON s.student_id = ab.student_id AND s.tenant_id = ab.tenant_id
                 JOIN academics.student_guardian_links l ON l.tenant_id = ab.tenant_id
                      AND l.student_id = ab.student_id AND l.guardian_id = $2
                 LEFT JOIN identity_app.users mentor ON mentor.user_id = ab.mentor_user_id
                 WHERE ab.tenant_id = $1 AND ab.student_id = ANY($3::uuid[])
                 ORDER BY ab.created_at DESC`,
                [context.tenantId, household.guardianId, wardIds]
            )
            : [];
        const absenceRows = wardIds.length > 0
            ? await query<{
                request_id: string; student_id: string; from_date: string; to_date: string; reason: string;
                makeup_requested: boolean; status: string; created_at: string;
            }>(
                `SELECT ar.request_group_id AS request_id, ar.student_id,
                        MIN(ar.absence_date)::text AS from_date, MAX(ar.absence_date)::text AS to_date,
                        MAX(ar.reason) AS reason, BOOL_OR(ar.makeup_requested) AS makeup_requested,
                        CASE
                            WHEN BOOL_AND(ar.status = 'submitted') THEN 'submitted'
                            WHEN BOOL_AND(ar.status = 'approved') THEN 'approved'
                            WHEN BOOL_AND(ar.status = 'rejected') THEN 'rejected'
                            ELSE 'mixed'
                        END AS status,
                        MIN(ar.created_at)::text AS created_at
                 FROM academics.absence_requests ar
                 JOIN academics.student_guardian_links l ON l.tenant_id = ar.tenant_id
                      AND l.student_id = ar.student_id AND l.guardian_id = $2
                 WHERE ar.tenant_id = $1 AND ar.student_id = ANY($3::uuid[])
                 GROUP BY ar.request_group_id, ar.student_id
                 ORDER BY MIN(ar.absence_date) DESC, MIN(ar.created_at) DESC`,
                [context.tenantId, household.guardianId, wardIds]
            )
            : [];
        household.absenceRequests = absenceRows.map(row => ({
            requestId: row.request_id,
            studentId: row.student_id,
            fromDate: row.from_date,
            toDate: row.to_date,
            reason: row.reason,
            makeupRequested: row.makeup_requested,
            status: row.status,
            createdAt: row.created_at,
        }));
        household.advisoryRequests = advisoryRows.map(row => ({
            bookingId: row.booking_id,
            studentId: row.student_id,
            studentName: row.student_name,
            mentorName: row.mentor_name,
            slotAt: row.slot_at,
            topic: row.topic,
            status: row.status,
            createdAt: row.created_at,
        }));
        const activities = await wardActivities(context.tenantId, wardIds);
        // A year of attendance for the weekly and monthly views (attendanceHistory keeps only the latest 30)
        const attendanceRows = wardIds.length === 0 ? [] : await query<{ student_id: string; date: string; batch: string; status: string; remarks: string | null }>(
            `SELECT ar.student_id, ar.session_date::text AS date, b.name AS batch, ar.status, ar.remarks
             FROM academics.attendance_records ar JOIN academics.batches b ON b.batch_id = ar.batch_id
             WHERE ar.tenant_id = $1 AND ar.student_id = ANY($2::uuid[]) AND ar.session_date >= $3::date - 366
             ORDER BY ar.session_date, b.name`, [context.tenantId, wardIds, await academyToday({ query }, context.tenantId)]);
        const portalToday = await academyToday({ query }, context.tenantId);
        // Attendance rate over all sessions: an excused (approved) absence is left out instead of counting as missed, and a
        // half day counts half, the same rule as the staff panel (QA DQ-4)
        const rateRows = wardIds.length === 0 ? [] : await query<{ student_id: string; counted: number; attended: string }>(
            `SELECT student_id, count(*) FILTER (WHERE status NOT IN ('excused', 'on_leave'))::int AS counted,
                    COALESCE(sum(CASE WHEN status IN ('present', 'late') THEN 1 WHEN status = 'half_day' THEN 0.5 ELSE 0 END), 0)::text AS attended
             FROM academics.attendance_records WHERE tenant_id = $1 AND student_id = ANY($2::uuid[]) GROUP BY student_id`, [context.tenantId, wardIds]);
        // Classes from the 1st of this month to the end of next month, for the timetable's month view (the other views
        // show today onwards)
        const [ty, tm] = portalToday.split('-').map(Number);
        const sessionDays = Math.round((Date.UTC(ty, tm + 1, 0) - Date.UTC(ty, tm - 1, 1)) / 86400000) + 1;
        const [profiles, sessions, refunds] = await Promise.all([
            wardProfiles(context.tenantId, wardIds, portalToday), wardSessions(context.tenantId, wardIds, `${portalToday.slice(0, 8)}01`, sessionDays), wardRefunds(context.tenantId, wardIds)]);
        const extra = household as unknown as Record<string, unknown>;
        extra.today = portalToday;
        extra.otherAcademies = context.actorRole === 'Guardian' ? await otherParentAcademies(context.actorId, context.tenantId) : [];
        for (const ward of household.wards) {
            const w = ward as unknown as Record<string, unknown>;
            w.profile = profiles.get(ward.id) ?? null;
            w.sessions = sessions.get(ward.id) ?? [];
            w.refunds = refunds.get(ward.id) ?? [];
            const rate = rateRows.find(r => r.student_id === ward.id);
            if (rate) (ward as unknown as Record<string, unknown>).attendanceRate = rate.counted > 0 ? Math.round((Number(rate.attended) / rate.counted) * 100) : 100;
            (ward as unknown as Record<string, unknown>).attendanceLog = attendanceRows
                .filter(r => r.student_id === ward.id).map(r => ({ date: r.date.slice(0, 10), batch: r.batch, status: r.status, remarks: r.remarks }));
            (ward as unknown as Record<string, unknown>).activities = activities.get(ward.id) ?? EMPTY_ACTIVITIES;
            ward.scheduledTests = tests.get(ward.id) ?? [];
            ward.practiceLogs = logRows
                .filter(l => l.student_id === ward.id)
                .map(l => ({
                    logId: l.log_id,
                    date: l.log_date,
                    hours: Number(l.hours) || 0,
                    piece: l.piece || null,
                    notes: l.notes || null,
                }));
        }
        // Photos of the achievements already shown (the household function returns no photos); visibility is unchanged
        type WithPhoto = { photoUrl?: string | null; bannerUrl?: string | null };
        const own = household.wards.flatMap(w => ((w as unknown as { distinctions?: Array<{ id: string } & WithPhoto> }).distinctions ?? []));
        const board = (household.achievementBoard ?? []) as Array<{ achievementId: string } & WithPhoto>;
        const achievementIds = [...new Set([...own.map(d => d.id), ...board.map(b => b.achievementId)].filter(Boolean))];
        if (achievementIds.length > 0) {
            const photoRows = await query<{ achievement_id: string; photo_file_key: string | null; banner_file_key: string | null }>(
                `SELECT achievement_id, photo_file_key, banner_file_key FROM engagement.achievements
                 WHERE tenant_id = $1 AND achievement_id::text = ANY($2::text[]) AND (photo_file_key IS NOT NULL OR banner_file_key IS NOT NULL)`,
                [context.tenantId, achievementIds]);
            const photos = new Map(photoRows.map(r => [r.achievement_id, r]));
            for (const d of own) { d.photoUrl = photos.get(d.id)?.photo_file_key ?? null; d.bannerUrl = photos.get(d.id)?.banner_file_key ?? null; }
            for (const b of board) { b.photoUrl = photos.get(b.achievementId)?.photo_file_key ?? null; b.bannerUrl = photos.get(b.achievementId)?.banner_file_key ?? null; }
        }
        // When each notice expires (it stops showing then), so the portal can say so
        const noticeList = (household.notices ?? []) as Array<{ noticeId?: string; expiresAt?: string | null }>;
        const noticeIds = noticeList.map(n => n.noticeId).filter((id): id is string => Boolean(id));
        if (noticeIds.length > 0) {
            const expiry = await query<{ notice_id: string; expires_at: string | null }>(
                `SELECT notice_id, to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS expires_at
                 FROM engagement.notices WHERE tenant_id = $1 AND notice_id::text = ANY($2::text[])`, [context.tenantId, noticeIds]);
            const expiresOf = new Map(expiry.map(r => [r.notice_id, r.expires_at]));
            for (const n of noticeList) if (n.noticeId) n.expiresAt = expiresOf.get(n.noticeId) ?? null;
        }
        return ok(context, household);
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function POST(req: NextRequest) {
    const context = await authorizePortal(req);
    if (context instanceof Response) return context;
    try {
        const body = await req.json();
        const { action, wardId } = body;
        // Requests, declarations and payments are the parent's own; staff previewing the portal may only look (QA F7-03)
        if (context.actorRole !== 'Guardian') {
            return problem(context, req, 403, 'Forbidden', 'The portal preview is read-only. The parent makes requests and payments from their own sign-in.');
        }
        const household = await loadHousehold(context, body.guardianId || null);
        const ward = household.wards.find(w => w.id === wardId);
        if (!ward) {
            return problem(context, req, 404, 'Not Found', 'Ward not found in this household.');
        }
        const args = [context.tenantId, household.guardianId, ward.id] as const;
        // Requests about training are for current students; fees and payments stay open after leaving (QA F7-06)
        if (['request_absence', 'book_advisory', 'submit_practice_log'].includes(action) && ['Withdrawn', 'Completed'].includes(String(ward.standing ?? ''))) {
            return problem(context, req, 400, 'Validation Error', `${ward.preferredName} is no longer training at the academy, so this request can't be made.`);
        }

        switch (action) {
            case 'submit_practice_log': {
                const practiceToday = await academyToday({ query }, context.tenantId);
                if (Array.isArray(body.entries)) {
                    // Days left blank are skipped; every day with hours must be valid
                    const valid = body.entries
                        .filter((e: any) => e && e.hours !== undefined && e.hours !== null && String(e.hours).trim() !== '' && Number(e.hours) !== 0)
                        .map((e: any) => {
                            const checked = checkPractice(e.date, e.hours, practiceToday);
                            return { date: checked.day, hours: checked.hours, ...practiceText(e?.piece || body.piece, e?.notes || body.notes) };
                        });
                    if (valid.length === 0) {
                        return problem(context, req, 400, 'Validation Error', 'Enter hours (> 0) for at least one day.');
                    }
                    // The same day twice in one request counts once (the last value wins)
                    const byDay = new Map(valid.map((entry: { date: string }) => [entry.date, entry]));
                    let sumHours = 0, updated = 0;
                    for (const entry of byDay.values() as Iterable<{ date: string; hours: number; piece: string | null; notes: string | null }>) {
                        sumHours += entry.hours;
                        if ((await savePracticeDay(...args, entry.date, entry.hours, entry.piece, entry.notes, context.actorId)).updated) updated++;
                    }
                    return ok(context, {
                        message: `Weekly practice of ${Math.round(sumHours * 10) / 10} hrs across ${byDay.size} day(s) saved for ${ward.preferredName}${updated ? ` (${updated} day${updated === 1 ? '' : 's'} updated, not added again)` : ''}.`,
                        totalHours: await practiceTotal(context.tenantId, ward.id), updatedDays: updated,
                    });
                }
                const { day, hours } = checkPractice(body.date, body.hours, practiceToday);
                const text = practiceText(body.piece, body.notes);
                const saved = await savePracticeDay(...args, day, hours, text.piece, text.notes, context.actorId);
                return ok(context, {
                    message: saved.updated ? `Practice for that day updated to ${hours} hrs for ${ward.preferredName}.` : `Practice session of ${hours} hrs logged for ${ward.preferredName}!`,
                    totalHours: await practiceTotal(context.tenantId, ward.id), updatedDays: saved.updated ? 1 : 0,
                });
            }
            case 'request_absence': {
                const fromDate = String(body.fromDate || body.date || '');
                const toDate = String(body.toDate || fromDate);
                const validDate = (value: string) => {
                    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
                    const parsed = new Date(`${value}T00:00:00.000Z`);
                    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
                };
                if (!fromDate || !toDate || !String(body.reason || '').trim()) {
                    return problem(context, req, 400, 'Validation Error', 'Choose the dates and give a reason.');
                }
                v.requiredText(body.reason, 'Reason', { min: 3, max: 300 });
                if (!validDate(fromDate) || !validDate(toDate) || toDate < fromDate) {
                    return problem(context, req, 400, 'Validation Error', 'Choose valid dates, with the end date on or after the start date.');
                }
                const startMs = Date.parse(`${fromDate}T00:00:00.000Z`);
                const endMs = Date.parse(`${toDate}T00:00:00.000Z`);
                const dayCount = Math.floor((endMs - startMs) / 86_400_000) + 1;
                if (dayCount > 31) {
                    return problem(context, req, 400, 'Validation Error', 'An absence request can cover up to 31 days at a time.');
                }
                // Absences are requested ahead of time, not for days already past
                if (fromDate < await academyToday({ query }, context.tenantId)) {
                    return problem(context, req, 400, 'Validation Error', 'Absence can only be requested for today or a future date.');
                }
                // One open or approved request per child and day
                const taken = await query<{ day: string }>(
                    `SELECT absence_date::text AS day FROM academics.absence_requests
                     WHERE tenant_id = $1 AND student_id = $2 AND absence_date BETWEEN $3::date AND $4::date
                       AND status NOT IN ('rejected', 'declined', 'cancelled')
                     ORDER BY absence_date LIMIT 1`,
                    [context.tenantId, ward.id, fromDate, toDate]);
                if (taken.length > 0) {
                    return problem(context, req, 409, 'Conflict', `An absence request for ${ward.preferredName} on ${taken[0].day} already exists.`);
                }
                const requests: unknown[] = [];
                const coachRows = await query<{ instructor_user_id: string }>(
                    `SELECT DISTINCT b.instructor_user_id
                     FROM academics.enrollments e
                     JOIN academics.batches b ON b.tenant_id = e.tenant_id AND b.batch_id = e.batch_id
                     WHERE e.tenant_id = $1 AND e.student_id = $2 AND e.status IN ('enrolled', 'confirmed', 'active', 'approved')
                       AND b.instructor_user_id IS NOT NULL`,
                    [context.tenantId, ward.id]
                );
                const coachIds = coachRows.map(row => row.instructor_user_id);
                const requestGroupId = randomUUID();
                for (let day = 0; day < dayCount; day++) {
                    const absenceDate = new Date(startMs + day * 86_400_000).toISOString().slice(0, 10);
                    const created = await callFn<{ requestId?: string; dateRequestId?: string }>('academics.fn_absence_request_create_grouped',
                        ...args, absenceDate, String(body.reason).trim(), Boolean(body.makeupRequested), context.actorId, requestGroupId);
                    requests.push(created);
                }
                const dateLabel = dayCount === 1 ? fromDate : `${fromDate} through ${toDate} (${dayCount} days)`;
                await emitNotification({
                    tenantId: context.tenantId,
                    module: 'attendance',
                    eventType: 'absence.submitted',
                    title: 'New absence request',
                    message: `${household.guardianName} requested an absence for ${ward.preferredName} ${dayCount === 1 ? `on ${fromDate}` : `from ${fromDate} through ${toDate}`}.`,
                    priority: 'normal',
                    entityType: 'absence_request',
                    entityId: requestGroupId,
                    link: '/dashboard/advisory-requests',
                    metadata: { studentId: ward.id, requestId: requestGroupId, fromDate, toDate, dayCount },
                    createdBy: context.actorId,
                    recipientUserIds: coachIds,
                });
                // The academy's admins see it too (in their bell), without duplicating it for the coaches
                const managers = (await academyManagerIds(context.tenantId, await studentBranch(context.tenantId, ward.id)))
                    .filter(id => !coachIds.includes(id));
                if (managers.length > 0) {
                    await emitNotification({
                        tenantId: context.tenantId, module: 'attendance', eventType: 'absence.submitted',
                        title: 'New absence request',
                        message: `${household.guardianName} requested an absence for ${ward.preferredName} ${dayCount === 1 ? `on ${fromDate}` : `from ${fromDate} through ${toDate}`}.`,
                        priority: 'normal', entityType: 'absence_request', entityId: requestGroupId, link: '/dashboard/advisory-requests',
                        metadata: { studentId: ward.id, requestId: requestGroupId, fromDate, toDate, dayCount },
                        createdBy: context.actorId, recipientUserIds: managers,
                    });
                }
                return ok(context, {
                    message: `Absence request for ${ward.preferredName} for ${dateLabel} sent to the academy.`,
                    requestId: requestGroupId,
                    requests,
                });
            }

            // Create Razorpay payment order for online payment; the amount is checked against the course dues
            case 'create_payment_order': {
                return ok(context, await createFeePaymentOrder({
                    tenantId: context.tenantId,
                    studentId: ward.id,
                    enrollmentId: body.enrollmentId || null,
                    invoiceId: body.invoiceId || null,
                    amount: Number(body.amount),
                    currency: household.currency || 'INR',
                    actorId: context.actorId,
                    autopay: body.autopay !== false,
                }));
            }

            // Polled while the checkout (QR) is open; without an order, recent attempts are checked once
            case 'payment_status': {
                const scope = { tenantId: context.tenantId, studentId: ward.id };
                if (!body.razorpayOrderId) return ok(context, { settled: await reconcileFeePaymentOrders(scope) });
                const { status, result } = await checkFeePaymentOrder({ ...scope, orderId: String(body.razorpayOrderId) });
                return ok(context, { status, message: result?.message ?? null });
            }

            case 'payment_failed': {
                await failFeePaymentOrder({
                    orderId: String(body.razorpayOrderId || ''),
                    reason: String(body.reason || 'Payment failed'),
                    portal: { tenantId: context.tenantId, studentId: ward.id },
                });
                return ok(context, { recorded: true });
            }

            // Online payments settle only through a captured gateway order; the stored order decides course and amount.
            // Bank / counter payments are declarations that Finance verifies.
            case 'pay_installment':
            case 'pay_invoice':
            case 'clear_course_balance': {
                const orderOrSubId = body.razorpayOrderId || body.razorpaySubscriptionId;
                if (orderOrSubId && body.razorpayPaymentId) {
                    const result = await captureFeePaymentOrder({
                        orderId: String(orderOrSubId),
                        paymentId: String(body.razorpayPaymentId),
                        paymentMethod: body.razorpaySubscriptionId ? 'Razorpay AutoPay' : 'Razorpay',
                        portal: {
                            tenantId: context.tenantId,
                            studentId: ward.id,
                            signature: String(body.razorpaySignature || ''),
                            subscriptionId: body.razorpaySubscriptionId ? String(body.razorpaySubscriptionId) : undefined,
                        },
                    });
                    if (!result) return problem(context, req, 404, 'Not Found', 'Payment order not found.');
                    await emitNotification({
                        tenantId: context.tenantId, module: 'payments', eventType: 'payment.online',
                        title: 'Online payment received',
                        message: `${household.guardianName} paid online for ${ward.preferredName}.`,
                        entityType: 'student', entityId: ward.id, link: '/dashboard/payments', createdBy: context.actorId,
                        dedupeKey: `payment:online:${String(body.razorpayPaymentId)}`,
                        recipientUserIds: await academyManagerIds(context.tenantId, await studentBranch(context.tenantId, ward.id), { includeFinance: true }),
                    });
                    return ok(context, result);
                }

                if (body.paymentMethod !== 'BankWire') {
                    return problem(context, req, 400, 'Validation Error', 'Online payments must be completed through the payment gateway.');
                }
                // Finance can only verify a transfer it can find: the bank reference (UTR) is required
                const reference = String(body.paymentReference ?? '').trim();
                if (!/^[A-Za-z0-9/-]{4,40}$/.test(reference)) {
                    return problem(context, req, 400, 'Validation Error', 'Enter the bank transfer reference / UTR number (4–40 letters or digits).');
                }
                const declared = await declareManualPayment({
                    tenantId: context.tenantId,
                    studentId: ward.id,
                    enrollmentId: body.enrollmentId || null,
                    invoiceId: body.invoiceId || null,
                    amount: Number(body.amount),
                    paymentMethod: 'BankWire',
                    paymentReference: body.paymentReference ? String(body.paymentReference).trim() : undefined,
                    idempotencyKey: context.idempotencyKey,
                    actorId: context.actorId,
                });
                // Finance must verify a declared bank transfer: tell them (and the admins) straight away
                await emitNotification({
                    tenantId: context.tenantId, module: 'payments', eventType: 'payment.declared', priority: 'high',
                    title: 'Bank transfer to verify',
                    message: `${household.guardianName} declared a bank transfer of ₹${Number(body.amount).toLocaleString('en-IN')} for ${ward.preferredName}. Please verify it.`,
                    entityType: 'student', entityId: ward.id, link: '/dashboard/payments', createdBy: context.actorId,
                    recipientUserIds: await academyManagerIds(context.tenantId, await studentBranch(context.tenantId, ward.id), { includeFinance: true }),
                });
                return ok(context, declared);
            }

            case 'claim_seats': {
                const result = await callFn<{ guaranteedSeats: number; title: string }>('engagement.fn_event_seats_claim',
                    ...args, body.eventId, context.actorId);
                return ok(context, { message: `${result.guaranteedSeats} patron seats claimed for ${result.title}.`, ...result });
            }
            case 'book_advisory': {
                if (!body.slotDate || !body.topic) {
                    return problem(context, req, 400, 'Validation Error', 'Choose a preferred time and enter a topic.');
                }
                if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(String(body.slotDate))) {
                    return problem(context, req, 400, 'Validation Error', 'Choose a valid date and time.');
                }
                const slotDay = v.date(body.slotDate, 'Advisory date') as string;
                if (slotDay < await academyToday({ query }, context.tenantId)) {
                    return problem(context, req, 400, 'Validation Error', 'Choose today or a future date for the advisory session.');
                }
                const topic = v.requiredText(body.topic, 'Topic', { min: 3, max: 300 });
                // The form's time is the academy's local time, not the database server's
                const [slot] = await query<{ at: string }>(
                    `SELECT ($1::timestamp AT TIME ZONE COALESCE(NULLIF(timezone, ''), 'Asia/Kolkata'))::text AS at FROM tenant.organizations WHERE tenant_id = $2`,
                    [body.slotDate, context.tenantId]);
                // One request per child and time: a second identical one is a double submit (QA F7-09)
                const [taken] = await query(
                    `SELECT 1 FROM engagement.advisory_bookings WHERE tenant_id = $1 AND student_id = $2 AND slot_at = $3::timestamptz AND status <> 'cancelled' LIMIT 1`,
                    [context.tenantId, ward.id, slot.at]);
                if (taken) return problem(context, req, 409, 'Conflict', `${ward.preferredName} already has an advisory request at this time.`);
                const result = await callFn<{ mentorName: string; bookingId?: string }>('engagement.fn_advisory_book',
                    ...args, slot.at, topic, context.actorId);
                await emitNotification({
                    tenantId: context.tenantId, module: 'advisory', eventType: 'advisory.requested',
                    title: 'New advisory request',
                    message: `${household.guardianName} requested an advisory session for ${ward.preferredName} on ${body.slotDate}: "${String(body.topic).slice(0, 120)}".`,
                    entityType: 'student', entityId: ward.id, link: '/dashboard/advisory-requests', createdBy: context.actorId,
                    // The admins, the BranchManager and the mentor the session was booked with
                    recipientUserIds: [
                        ...await academyManagerIds(context.tenantId, await studentBranch(context.tenantId, ward.id)),
                        ...(result.bookingId ? (await query<{ mentor_user_id: string | null }>(
                            `SELECT mentor_user_id FROM engagement.advisory_bookings WHERE tenant_id = $1 AND booking_id = $2`,
                            [context.tenantId, result.bookingId])).map(r => r.mentor_user_id).filter((id): id is string => Boolean(id)) : []),
                    ],
                });
                return ok(context, {
                    message: `Advisory consultation with ${result.mentorName} requested for ${body.slotDate}. Topic: "${body.topic}".`,
                    ...result,
                });
            }
            case 'request_profile_update': {
                // Parents ask; the academy changes the record (protected details are never edited from the portal)
                const fields = ['name', 'dateOfBirth', 'contact', 'address', 'medical', 'other'];
                const field = String(body.field ?? '');
                if (!fields.includes(field)) return problem(context, req, 400, 'Validation Error', `Choose what to correct: ${fields.join(', ')}.`);
                const details = v.requiredText(body.details, 'Details', { min: 5, max: 1000 });
                await writeAudit({ query }, { tenantId: context.tenantId, actorId: context.actorId, action: 'portal.profile_update_requested', entityType: 'student', entityId: ward.id, details: { field, details } });
                await emitNotification({
                    tenantId: context.tenantId, module: 'students', eventType: 'student.profile_update_requested', priority: 'normal',
                    title: 'Profile correction requested', message: `${household.guardianName} asks to update ${ward.preferredName}'s ${field === 'dateOfBirth' ? 'date of birth' : field}: "${details.slice(0, 160)}".`,
                    entityType: 'student', entityId: ward.id, link: `/dashboard/students?focus=${ward.id}`, createdBy: context.actorId,
                    recipientUserIds: await academyManagerIds(context.tenantId, await studentBranch(context.tenantId, ward.id)),
                });
                return ok(context, { message: 'Your request was sent to the academy. They will update the record and you will see it here.' });
            }
            case 'payment_query': {
                const message = v.requiredText(body.message, 'Message', { min: 5, max: 1000 });
                const invoiceId = v.uuid(body.invoiceId, 'Invoice', { optional: true });
                let invoiceNumber: string | null = null;
                if (invoiceId) {
                    const [inv] = await query<{ invoice_number: string }>(`SELECT invoice_number FROM billing.invoices WHERE tenant_id = $1 AND invoice_id = $2 AND student_id = $3`, [context.tenantId, invoiceId, ward.id]);
                    if (!inv) return problem(context, req, 404, 'Not Found', 'Invoice not found for this child.');
                    invoiceNumber = inv.invoice_number;
                }
                await writeAudit({ query }, { tenantId: context.tenantId, actorId: context.actorId, action: 'portal.payment_query', entityType: invoiceId ? 'invoice' : 'student', entityId: invoiceId ?? ward.id, details: { message } });
                await emitNotification({
                    tenantId: context.tenantId, module: 'payments', eventType: 'payment.query', priority: 'high',
                    title: 'Fee query from a parent', message: `${household.guardianName} (${ward.preferredName}${invoiceNumber ? `, ${invoiceNumber}` : ''}): "${message.slice(0, 200)}"`,
                    entityType: invoiceId ? 'invoice' : 'student', entityId: invoiceId ?? ward.id, link: '/dashboard/finance?tab=revenue', createdBy: context.actorId,
                    branchId: await studentBranch(context.tenantId, ward.id),
                });
                return ok(context, { message: 'Your query was sent to the academy\'s accounts team.' });
            }
            case 'cancel_request': {
                // A request the academy has not decided yet can be withdrawn by the parent
                if (body.kind === 'advisory') {
                    const id = v.uuid(body.requestId, 'Request') as string;
                    const [row] = await query<{ booking_id: string }>(
                        `UPDATE engagement.advisory_bookings SET status = 'cancelled' WHERE tenant_id = $1 AND booking_id = $2 AND student_id = $3 AND status = 'requested' RETURNING booking_id`,
                        [context.tenantId, id, ward.id]);
                    if (!row) return problem(context, req, 409, 'Conflict', 'Only a meeting request that is still waiting can be cancelled.');
                    await writeAudit({ query }, { tenantId: context.tenantId, actorId: context.actorId, action: 'portal.advisory_cancelled', entityType: 'advisory_booking', entityId: id, details: {} });
                    return ok(context, { cancelled: true, message: 'Meeting request cancelled.' });
                }
                if (body.kind === 'absence') {
                    const id = v.uuid(body.requestId, 'Request') as string;
                    const removed = await withTransaction(async tx => {
                        const rows = await tx.query<{ absence_date: string; status: string }>(
                            `SELECT absence_date::text, status FROM academics.absence_requests WHERE tenant_id = $1 AND request_group_id = $2 AND student_id = $3 FOR UPDATE`,
                            [context.tenantId, id, ward.id]);
                        if (rows.length === 0) throw Object.assign(new Error('Request not found.'), { status: 404 });
                        if (rows.some(r => r.status !== 'submitted')) throw Object.assign(new Error('The academy has already answered this request, so it can no longer be withdrawn.'), { status: 409 });
                        await tx.query(`DELETE FROM academics.absence_requests WHERE tenant_id = $1 AND request_group_id = $2 AND student_id = $3 AND status = 'submitted'`, [context.tenantId, id, ward.id]);
                        await writeAudit(tx, { tenantId: context.tenantId, actorId: context.actorId, action: 'portal.absence_withdrawn', entityType: 'student', entityId: ward.id, details: { requestGroupId: id, dates: rows.map(r => r.absence_date) } });
                        return rows.length;
                    });
                    // The same people who were told about the request: the child's instructors and the academy's managers (QA E2E-7)
                    const coaches = await query<{ instructor_user_id: string }>(
                        `SELECT DISTINCT b.instructor_user_id FROM academics.enrollments e
                         JOIN academics.batches b ON b.tenant_id = e.tenant_id AND b.batch_id = e.batch_id
                         WHERE e.tenant_id = $1 AND e.student_id = $2 AND e.status IN ('enrolled', 'confirmed', 'active', 'approved') AND b.instructor_user_id IS NOT NULL`,
                        [context.tenantId, ward.id]);
                    const told = [...new Set([...coaches.map(c => c.instructor_user_id), ...await academyManagerIds(context.tenantId, await studentBranch(context.tenantId, ward.id))])];
                    if (told.length > 0) {
                        await emitNotification({
                            tenantId: context.tenantId, module: 'attendance', eventType: 'absence.withdrawn',
                            title: 'Absence request withdrawn', message: `${household.guardianName} withdrew the absence request for ${ward.preferredName} (${removed} day${removed === 1 ? '' : 's'}).`,
                            entityType: 'absence_request', entityId: id, link: '/dashboard/advisory-requests', createdBy: context.actorId,
                            recipientUserIds: told,
                        });
                    }
                    return ok(context, { cancelled: true, message: 'Absence request withdrawn.' });
                }
                return problem(context, req, 400, 'Validation Error', 'kind must be absence or advisory.');
            }
            default:
                return problem(context, req, 400, 'Validation Error', `Unrecognized action '${action}'.`);
        }
    } catch (err) {
        return fail(err, context, req);
    }
}
