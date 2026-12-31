import { NextRequest } from 'next/server';
import { callFn, query } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import * as v from '@/lib/api/validate';
import { academyToday } from '@/lib/billing/course-period';
import { academyCategory } from '@/lib/activities/academy-type';
import { financeSchema } from '@/lib/finance/schema';

/**
 * Reports, Dashboards & Compliance Audit API — branch-scoped
 * Traceability: TDD Section 10.4, 20; PLT-009
 */
/**
 * Tournament figures for the dashboard cards: tournaments not yet ended (upcoming / in progress) and their entry fees
 * (the invoices the Entries step raises, idempotency key "tournament-entry-<event>-<student>"). Branch users see their
 * branch's tournaments plus academy-wide ones, and the fees of their branch's students.
 */
async function tournamentStats(tenantId: string, branchId: string | null) {
    const today = await academyToday({ query }, tenantId);
    const [events] = await query<{ upcoming: number; live: number; entries: number; completed: number }>(
        `SELECT count(*) FILTER (WHERE status = 'scheduled' AND event_date > $3::date)::int AS upcoming,
                count(*) FILTER (WHERE status = 'scheduled' AND event_date <= $3::date AND COALESCE(end_date, event_date) >= $3::date)::int AS live,
                COALESCE(sum((SELECT count(*) FROM activities.event_participants p WHERE p.event_id = e.event_id))
                    FILTER (WHERE status = 'scheduled' AND COALESCE(end_date, event_date) >= $3::date), 0)::int AS entries,
                count(*) FILTER (WHERE status = 'completed' AND date_trunc('year', event_date) = date_trunc('year', $3::date))::int AS completed
         FROM activities.events e
         WHERE e.tenant_id = $1 AND e.kind = 'tournament' AND ($2::uuid IS NULL OR e.branch_id IS NULL OR e.branch_id = $2::uuid)`,
        [tenantId, branchId, today]);
    const [fees] = await query<{ invoiced: string; collected: string; outstanding: string; unpaid: number }>(
        `SELECT COALESCE(sum(i.total_amount), 0)::text AS invoiced, COALESCE(sum(i.paid_amount), 0)::text AS collected,
                COALESCE(sum(GREATEST(i.balance_amount, 0)), 0)::text AS outstanding,
                count(*) FILTER (WHERE i.balance_amount > 0)::int AS unpaid
         FROM billing.invoices i LEFT JOIN academics.students s ON s.student_id = i.student_id
         WHERE i.tenant_id = $1 AND i.idempotency_key LIKE 'tournament-entry-%' AND i.status NOT IN ('void', 'cancelled', 'waived')
           AND ($2::uuid IS NULL OR s.branch_id = $2::uuid)`,
        [tenantId, branchId]);
    // Tournament Management (migration 043): drafts left out, registrations pending approval and upcoming matches.
    // Before the migration these columns do not exist and the extra figures stay 0.
    const [more] = await query<{ drafts_upcoming: number; drafts_live: number; pending: number; matches: number; participants: number }>(
        `SELECT count(*) FILTER (WHERE e.is_draft AND status = 'scheduled' AND event_date > $3::date)::int AS drafts_upcoming,
                count(*) FILTER (WHERE e.is_draft AND status = 'scheduled' AND event_date <= $3::date AND COALESCE(end_date, event_date) >= $3::date)::int AS drafts_live,
                (SELECT count(*)::int FROM activities.event_participants p JOIN activities.events t ON t.event_id = p.event_id
                 WHERE t.tenant_id = $1 AND t.kind = 'tournament' AND t.status = 'scheduled' AND p.entry_status = 'pending' AND ($2::uuid IS NULL OR t.branch_id IS NULL OR t.branch_id = $2::uuid)) AS pending,
                (SELECT count(*)::int FROM activities.events m JOIN activities.events t ON t.event_id = m.tournament_id
                 WHERE t.tenant_id = $1 AND m.status = 'scheduled' AND m.event_date >= $3::date AND NOT t.is_draft AND ($2::uuid IS NULL OR t.branch_id IS NULL OR t.branch_id = $2::uuid)) AS matches,
                (SELECT count(*)::int FROM activities.event_participants p JOIN activities.events t ON t.event_id = p.event_id
                 WHERE t.tenant_id = $1 AND t.kind = 'tournament' AND t.status = 'scheduled' AND NOT t.is_draft AND p.entry_status IN ('pending', 'approved') AND ($2::uuid IS NULL OR t.branch_id IS NULL OR t.branch_id = $2::uuid)) AS participants
         FROM activities.events e WHERE e.tenant_id = $1 AND e.kind = 'tournament' AND ($2::uuid IS NULL OR e.branch_id IS NULL OR e.branch_id = $2::uuid)`,
        [tenantId, branchId, today]).catch(() => [undefined]);
    return {
        upcoming: Math.max(0, (events?.upcoming ?? 0) - (more?.drafts_upcoming ?? 0)), inProgress: Math.max(0, (events?.live ?? 0) - (more?.drafts_live ?? 0)),
        entries: more ? more.participants : events?.entries ?? 0, completedThisYear: events?.completed ?? 0,
        pendingRegistrations: more?.pending ?? 0, upcomingMatches: more?.matches ?? 0,
        fees: { invoiced: Number(fees?.invoiced ?? 0), collected: Number(fees?.collected ?? 0), outstanding: Number(fees?.outstanding ?? 0), unpaidInvoices: fees?.unpaid ?? 0 },
    };
}

/** The event each academy type puts on, like a sports academy's tournaments; its entry fees use the key "event-entry-<event>-<student>". */
const SHOWCASE: Record<string, string> = { music: 'recital', dance: 'performance', creative: 'exhibition' };

/**
 * Dashboard cards for academy types without tournaments, in the same spirit as the tournament cards (real figures only):
 * music / dance / creative: their showcase event (recital, performance, exhibition) and its entry fees, plus grade exams
 * ahead, instruments on rent, costumes or kits issued, portfolio reviews. Branch users see their branch (academy-wide events
 * included) and their branch's students. Null for sports and karate (tournament cards) and tuition.
 */
async function categoryStats(tenantId: string, branchId: string | null) {
    const category = await academyCategory(tenantId);
    const today = await academyToday({ query }, tenantId);
    const kind = SHOWCASE[category];
    if (!kind) return null;
    const [ev] = await query<{ upcoming: number; live: number; entries: number; completed: number }>(
        `SELECT count(*) FILTER (WHERE status = 'scheduled' AND event_date > $3::date)::int AS upcoming,
                count(*) FILTER (WHERE status = 'scheduled' AND event_date <= $3::date AND COALESCE(end_date, event_date) >= $3::date)::int AS live,
                COALESCE(sum((SELECT count(*) FROM activities.event_participants p WHERE p.event_id = e.event_id))
                    FILTER (WHERE status = 'scheduled' AND COALESCE(end_date, event_date) >= $3::date), 0)::int AS entries,
                count(*) FILTER (WHERE status = 'completed' AND date_trunc('year', event_date) = date_trunc('year', $3::date))::int AS completed
         FROM activities.events e
         WHERE e.tenant_id = $1 AND e.kind = $4 AND ($2::uuid IS NULL OR e.branch_id IS NULL OR e.branch_id = $2::uuid)`,
        [tenantId, branchId, today, kind]);
    // Entry fees of this event kind; a music academy's instrument rental charges are counted with them
    const [fees] = await query<{ invoiced: string; collected: string; outstanding: string; unpaid: number }>(
        `SELECT COALESCE(sum(i.total_amount), 0)::text AS invoiced, COALESCE(sum(i.paid_amount), 0)::text AS collected,
                COALESCE(sum(GREATEST(i.balance_amount, 0)), 0)::text AS outstanding, count(*) FILTER (WHERE i.balance_amount > 0)::int AS unpaid
         FROM billing.invoices i LEFT JOIN academics.students s ON s.student_id = i.student_id
         WHERE i.tenant_id = $1 AND i.status NOT IN ('void', 'cancelled', 'waived') AND ($2::uuid IS NULL OR s.branch_id = $2::uuid)
           AND ((i.idempotency_key LIKE 'event-entry-%' AND EXISTS (SELECT 1 FROM activities.events e
                    WHERE e.tenant_id = i.tenant_id AND e.kind = $3 AND e.event_id::text = substring(i.idempotency_key FROM 13 FOR 36)))
                OR ($4 AND i.idempotency_key LIKE 'rental-%'))`,
        [tenantId, branchId, kind, category === 'music']);
    const [extra] = await query<{ exams_ahead: number; issued: number; reviews_month: number }>(
        `SELECT (SELECT count(*)::int FROM activities.assessments a LEFT JOIN academics.students s ON s.student_id = a.student_id
                 WHERE a.tenant_id = $1 AND a.kind = 'grade-exam' AND a.result = 'pending' AND a.assessed_on >= $3::date
                   AND ($2::uuid IS NULL OR s.branch_id = $2::uuid)) AS exams_ahead,
                (SELECT COALESCE(sum(x.quantity), 0)::int FROM activities.inventory_issues x JOIN activities.inventory_items it ON it.item_id = x.item_id
                 LEFT JOIN academics.students s ON s.student_id = x.student_id
                 WHERE x.tenant_id = $1 AND x.status = 'issued' AND it.kind = $4 AND ($2::uuid IS NULL OR s.branch_id = $2::uuid)) AS issued,
                (SELECT count(*)::int FROM activities.assessments a LEFT JOIN academics.students s ON s.student_id = a.student_id
                 WHERE a.tenant_id = $1 AND a.kind = 'portfolio' AND date_trunc('month', a.assessed_on) = date_trunc('month', $3::date)
                   AND ($2::uuid IS NULL OR s.branch_id = $2::uuid)) AS reviews_month`,
        [tenantId, branchId, today, ({ music: 'instrument', dance: 'costume', creative: 'kit' } as Record<string, string>)[category]]);
    return {
        category, kind,
        events: { upcoming: ev?.upcoming ?? 0, inProgress: ev?.live ?? 0, entries: ev?.entries ?? 0, completedThisYear: ev?.completed ?? 0 },
        fees: { invoiced: Number(fees?.invoiced ?? 0), collected: Number(fees?.collected ?? 0), outstanding: Number(fees?.outstanding ?? 0), unpaidInvoices: fees?.unpaid ?? 0 },
        gradeExamsAhead: extra?.exams_ahead ?? 0, itemsIssued: extra?.issued ?? 0, portfolioReviewsThisMonth: extra?.reviews_month ?? 0,
    };
}

/** The latest audit entries that belong to one branch: its students, their payments and invoices, or entries naming the branch. Never salaries. */
async function branchActivity(tenantId: string, branchId: string) {
    const rows = await query<{ action: string; entity_type: string; details: unknown; created_at: string }>(
        `SELECT a.action, a.entity_type, a.details, a.created_at FROM audit.compliance_logs a
         WHERE a.tenant_id = $1 AND a.action NOT ILIKE 'payroll.%' AND a.action NOT ILIKE 'salary%' AND a.entity_type NOT IN ('salary_payout', 'salary', 'payroll', 'expense', 'membership')
           AND (a.details->>'branchId' = $2::text
                OR (a.entity_type = 'student' AND EXISTS (SELECT 1 FROM academics.students s WHERE s.student_id::text = a.entity_id AND s.branch_id = $2::uuid))
                OR (a.entity_type = 'payment' AND EXISTS (SELECT 1 FROM billing.payments p JOIN academics.students s ON s.student_id = p.student_id WHERE p.payment_id::text = a.entity_id AND s.branch_id = $2::uuid))
                OR (a.entity_type = 'invoice' AND EXISTS (SELECT 1 FROM billing.invoices i JOIN academics.students s ON s.student_id = i.student_id WHERE i.invoice_id::text = a.entity_id AND s.branch_id = $2::uuid)))
         ORDER BY a.created_at DESC LIMIT 6`, [tenantId, branchId]);
    return rows.map(r => ({ action: r.action, entityType: r.entity_type, details: r.details, createdAt: r.created_at }));
}

export async function GET(req: NextRequest) {
    const searchParams = req.nextUrl.searchParams;
    const reportType = searchParams.get('type') || 'aging';
    const permission = reportType === 'platform' ? 'platform' : reportType === 'audit' ? 'audit.read' : 'reports.read';
    // Platform operators may search the audit trail across academies without opening one
    const platformAudit = reportType === 'audit' && await authorize(req, 'platform');
    const context = platformAudit && !(platformAudit instanceof Response) ? platformAudit : await authorize(req, permission);
    if (context instanceof Response) return context;

    try {
        switch (reportType) {
            case 'audit': {
                // Whole numbers only: parseInt('abc') gave NaN and a 500; a limit above 200 is still capped as before
                const limit = v.num(searchParams.get('limit') || '50', 'Limit', { min: 0, integer: true }) as number;
                const offset = v.num(searchParams.get('offset') || '0', 'Offset', { min: 0, max: 1_000_000, integer: true }) as number;
                return ok(context, await callFn('reporting.fn_audit_search',
                    context.tenantId || null,
                    v.text(searchParams.get('action'), 'Action', { max: 100, optional: true }),
                    Math.min(limit, 200),
                    offset));
            }
            case 'platform':
                return ok(context, await callFn('reporting.fn_platform_metrics'));
            case 'dashboard': {
                const summary = await callFn<Record<string, unknown>>('reporting.fn_dashboard_summary', context.tenantId, context.branchId);
                // A branch manager sees only their branch's activity: the summary's audit feed is academy-wide (QA BUG-R-04/A-07)
                if (context.restrictedBranchId) summary.recentActivity = await branchActivity(context.tenantId, context.restrictedBranchId);
                // "New this month" counts students who joined this month and are still active, like the Active students figure
                // beside it (QA O-14: a withdrawn student made it +9 against 8 active)
                const stats = summary.stats as Record<string, unknown> | undefined;
                if (stats) {
                    const [fresh] = await query<{ n: number }>(
                        `SELECT count(*)::int AS n FROM academics.students s JOIN tenant.organizations o ON o.tenant_id = s.tenant_id
                         WHERE s.tenant_id = $1 AND s.status = 'active' AND ($2::uuid IS NULL OR s.branch_id = $2::uuid)
                           AND (s.created_at AT TIME ZONE o.timezone)::date >= date_trunc('month', (now() AT TIME ZONE o.timezone))::date`,
                        [context.tenantId, context.branchId]);
                    stats.newStudentsThisMonth = fresh?.n ?? 0;
                }
                return ok(context, { ...summary, tournaments: await tournamentStats(context.tenantId, context.branchId),
                    categoryCards: await categoryStats(context.tenantId, context.branchId) });
            }
            case 'activities':
                // Memberships, matches, events, facilities, inventory and assessments (category modules)
                return ok(context, await callFn('activities.fn_activity_summary', context.tenantId, context.branchId));
            case 'collection': {
                const report = await callFn<{ monthlyCollection?: Array<{ month: string; refunds: number }>; summary?: { totalRefunds: number } }>(
                    'reporting.fn_collection_report', context.tenantId, context.branchId);
                // Refunds paid back through the Finance panel (billing.refunds, status processed) count as refunds here too, as
                // on the Finance page (QA O-3: the report showed ₹0 and did not reduce net collection)
                if ((await financeSchema()).refunds && report?.summary) {
                    const refunds = await query<{ month: string; recent: boolean; amount: string }>(
                        `SELECT to_char(date_trunc('month', r.processed_at), 'Mon') AS month,
                                date_trunc('month', r.processed_at) >= date_trunc('month', now()) - INTERVAL '5 months' AS recent, SUM(r.amount)::text AS amount
                         FROM billing.refunds r LEFT JOIN academics.students s ON s.student_id = r.student_id
                         WHERE r.tenant_id = $1 AND r.status = 'processed' AND r.processed_at IS NOT NULL
                           AND ($2::uuid IS NULL OR COALESCE(r.branch_id, s.branch_id) = $2::uuid)
                         GROUP BY 1, 2`, [context.tenantId, context.branchId]);
                    for (const r of refunds) {
                        report.summary.totalRefunds = Math.round((Number(report.summary.totalRefunds) + Number(r.amount)) * 100) / 100;
                        const m = r.recent ? report.monthlyCollection?.find(x => x.month === r.month) : undefined;
                        if (m) m.refunds = Math.round((Number(m.refunds) + Number(r.amount)) * 100) / 100;
                    }
                }
                return ok(context, report);
            }
            case 'aging':
                return ok(context, await callFn('reporting.fn_fee_aging', context.tenantId, context.branchId));
            case 'attendance': {
                const rows = await query<{
                    batch_id: string;
                    batch_name: string;
                    course_title: string;
                    present: number;
                    absent: number;
                    late: number;
                    excused: number;
                    total: number;
                }>(
                    `SELECT b.batch_id,
                            b.name AS batch_name,
                            c.title AS course_title,
                            COUNT(*) FILTER (WHERE ar.status = 'present')::int AS present,
                            COUNT(*) FILTER (WHERE ar.status = 'absent')::int AS absent,
                            COUNT(*) FILTER (WHERE ar.status = 'late')::int AS late,
                            COUNT(*) FILTER (WHERE ar.status = 'excused')::int AS excused,
                            COUNT(ar.attendance_id)::int AS total
                     FROM academics.batches b
                     JOIN academics.courses c ON c.course_id = b.course_id
                     LEFT JOIN academics.attendance_records ar ON ar.batch_id = b.batch_id AND ar.tenant_id = b.tenant_id
                     WHERE b.tenant_id = $1
                       AND ($2::uuid IS NULL OR b.branch_id = $2::uuid)
                     GROUP BY b.batch_id, b.name, c.title
                     ORDER BY b.name`,
                    [context.tenantId, context.branchId]
                );
                return ok(context, rows.map(r => ({
                    batchId: r.batch_id,
                    batchName: r.batch_name,
                    courseTitle: r.course_title,
                    present: r.present,
                    absent: r.absent,
                    late: r.late,
                    excused: r.excused,
                    total: r.total,
                    rate: r.total > 0 ? Math.round(((r.present + r.late) / r.total) * 100) : 0,
                })));
            }
            case 'fee_heads': {
                const rows = await query<{
                    fee_head_id: string | null;
                    code: string;
                    name: string;
                    billed_amount: string;
                    collected_amount: string;
                    outstanding_amount: string;
                    invoice_count: number;
                }>(
                    // Every billed line by fee head. Monthly-cycle invoices have no item lines, so they count as Tuition; charge lines
                    // without a named fee head are named by what they are (QA O-19: a "FEE_HEAD / Fee Head" row, and cycle tuition missing)
                    `WITH lines AS (
                        SELECT i.invoice_id, i.total_amount, i.paid_amount, i.balance_amount, ii.amount, ii.fee_head_id, ii.item_type, COALESCE(i.idempotency_key, '') AS charge_key
                        FROM billing.invoice_items ii
                        JOIN billing.invoices i ON i.invoice_id = ii.invoice_id
                        JOIN academics.students s ON s.student_id = i.student_id
                        WHERE ii.tenant_id = $1 AND i.status NOT IN ('void', 'cancelled', 'waived') AND ii.item_type NOT IN ('credit_adjustment') AND ii.amount > 0
                          AND ($2::uuid IS NULL OR s.branch_id = $2::uuid)
                        UNION ALL
                        SELECT i.invoice_id, i.total_amount, i.paid_amount, i.balance_amount, i.total_amount, NULL, 'tuition', COALESCE(i.idempotency_key, '')
                        FROM billing.invoices i
                        JOIN academics.students s ON s.student_id = i.student_id
                        WHERE i.tenant_id = $1 AND i.status NOT IN ('void', 'cancelled', 'waived') AND i.total_amount > 0
                          AND NOT EXISTS (SELECT 1 FROM billing.invoice_items x WHERE x.invoice_id = i.invoice_id)
                          AND ($2::uuid IS NULL OR s.branch_id = $2::uuid)
                    ), named AS (
                        SELECT l.*, fh.fee_head_id AS head_id,
                               COALESCE(fh.code, CASE WHEN l.charge_key LIKE 'rental-%' THEN 'RENTAL' WHEN l.charge_key LIKE 'event-entry-%' THEN 'EVENT_ENTRY'
                                   WHEN l.charge_key LIKE 'tournament-entry-%' THEN 'TOURNAMENT_ENTRY' WHEN l.charge_key LIKE 'welcome-kit-%' THEN 'WELCOME_KIT'
                                   WHEN l.item_type = 'tuition' THEN 'TUITION' WHEN l.item_type = 'fee_head' THEN 'OTHER' ELSE upper(l.item_type) END) AS code,
                               COALESCE(fh.name, CASE WHEN l.charge_key LIKE 'rental-%' THEN 'Instrument / rental charges' WHEN l.charge_key LIKE 'event-entry-%' THEN 'Performance & event entries'
                                   WHEN l.charge_key LIKE 'tournament-entry-%' THEN 'Tournament entries' WHEN l.charge_key LIKE 'welcome-kit-%' THEN 'Welcome kits'
                                   WHEN l.item_type = 'tuition' THEN 'Tuition' WHEN l.item_type = 'fee_head' THEN 'Other fees' ELSE initcap(replace(l.item_type, '_', ' ')) END) AS name
                        FROM lines l LEFT JOIN billing.fee_heads fh ON fh.fee_head_id = l.fee_head_id
                    )
                    SELECT head_id AS fee_head_id, code, name,
                           COALESCE(SUM(amount), 0)::text AS billed_amount,
                           COALESCE(SUM(CASE WHEN total_amount > 0 THEN ROUND(amount * (paid_amount / total_amount), 2) ELSE 0 END), 0)::text AS collected_amount,
                           COALESCE(SUM(CASE WHEN total_amount > 0 THEN ROUND(amount * (balance_amount / total_amount), 2) ELSE 0 END), 0)::text AS outstanding_amount,
                           COUNT(DISTINCT invoice_id)::int AS invoice_count
                    FROM named
                    GROUP BY head_id, code, name
                    ORDER BY COALESCE(SUM(amount), 0) DESC`,
                    [context.tenantId, context.branchId]
                );
                return ok(context, rows.map(r => ({
                    feeHeadId: r.fee_head_id,
                    code: r.code,
                    name: r.name,
                    billedAmount: Number(r.billed_amount),
                    collectedAmount: Number(r.collected_amount),
                    outstandingAmount: Number(r.outstanding_amount),
                    invoiceCount: r.invoice_count,
                })));
            }
            case 'courses': {
                const rows = await query<{
                    course_id: string;
                    title: string;
                    code: string | null;
                    enrollments: number;
                    billed_amount: string;
                    collected_amount: string;
                    outstanding_amount: string;
                }>(
                    `SELECT c.course_id, c.title, c.code,
                            COUNT(DISTINCT e.enrollment_id)::int AS enrollments,
                            COALESCE(SUM(i.total_amount) FILTER (WHERE i.status NOT IN ('void', 'cancelled', 'waived')), 0)::text AS billed_amount,
                            COALESCE(SUM(i.paid_amount) FILTER (WHERE i.status NOT IN ('void', 'cancelled', 'waived')), 0)::text AS collected_amount,
                            COALESCE(SUM(i.balance_amount) FILTER (WHERE i.status NOT IN ('void', 'cancelled', 'waived')), 0)::text AS outstanding_amount
                     FROM academics.courses c
                     LEFT JOIN academics.batches b ON b.course_id = c.course_id
                     -- A branch manager counts only the enrollments of their branch: a batch there, or an academy-wide batch
                     -- of a learner whose home branch it is (QA B-04: another branch's money was shown)
                     LEFT JOIN academics.enrollments e ON e.batch_id = b.batch_id
                       AND ($2::uuid IS NULL OR b.branch_id = $2::uuid OR (b.branch_id IS NULL AND EXISTS (
                           SELECT 1 FROM academics.students s WHERE s.student_id = e.student_id AND s.branch_id = $2::uuid)))
                     LEFT JOIN billing.invoices i ON i.enrollment_id = e.enrollment_id
                     WHERE c.tenant_id = $1
                       AND ($2::uuid IS NULL OR c.branch_id IS NULL OR c.branch_id = $2::uuid
                            OR EXISTS (SELECT 1 FROM academics.batches bb WHERE bb.course_id = c.course_id AND bb.branch_id = $2::uuid))
                     GROUP BY c.course_id, c.title, c.code
                     ORDER BY c.title`,
                    [context.tenantId, context.branchId]
                );
                return ok(context, rows.map(r => ({
                    courseId: r.course_id,
                    title: r.title,
                    code: r.code,
                    enrollments: r.enrollments,
                    billedAmount: Number(r.billed_amount),
                    collectedAmount: Number(r.collected_amount),
                    outstandingAmount: Number(r.outstanding_amount),
                })));
            }
            case 'branches': {
                const rows = await query<{
                    branch_id: string;
                    name: string;
                    students: number;
                    billed_amount: string;
                    collected_amount: string;
                    outstanding_amount: string;
                }>(
                    `SELECT br.branch_id, br.name,
                            COUNT(DISTINCT s.student_id)::int AS students,
                            COALESCE(SUM(i.total_amount) FILTER (WHERE i.status NOT IN ('void', 'cancelled', 'waived')), 0)::text AS billed_amount,
                            COALESCE(SUM(i.paid_amount) FILTER (WHERE i.status NOT IN ('void', 'cancelled', 'waived')), 0)::text AS collected_amount,
                            COALESCE(SUM(i.balance_amount) FILTER (WHERE i.status NOT IN ('void', 'cancelled', 'waived')), 0)::text AS outstanding_amount
                     FROM tenant.branches br
                     LEFT JOIN academics.students s ON s.branch_id = br.branch_id AND s.tenant_id = br.tenant_id
                     LEFT JOIN billing.invoices i ON i.student_id = s.student_id AND i.tenant_id = br.tenant_id
                     WHERE br.tenant_id = $1
                       AND ($2::uuid IS NULL OR br.branch_id = $2::uuid)
                     GROUP BY br.branch_id, br.name
                     ORDER BY br.name`,
                    [context.tenantId, context.branchId]
                );
                return ok(context, rows.map(r => ({
                    branchId: r.branch_id,
                    name: r.name,
                    students: r.students,
                    billedAmount: Number(r.billed_amount),
                    collectedAmount: Number(r.collected_amount),
                    outstandingAmount: Number(r.outstanding_amount),
                })));
            }
            case 'installments': {
                const rows = await query<{
                    invoice_id: string;
                    invoice_number: string;
                    student_name: string;
                    installment_number: number;
                    due_date: string;
                    total_amount: string;
                    paid_amount: string;
                    balance_amount: string;
                    status: string;
                }>(
                    `SELECT i.invoice_id, i.invoice_number,
                            s.first_name || ' ' || s.last_name AS student_name,
                            COALESCE(i.installment_number, 1) AS installment_number,
                            i.due_date::text,
                            i.total_amount::text, i.paid_amount::text, i.balance_amount::text, i.status
                     FROM billing.invoices i
                     JOIN academics.students s ON s.student_id = i.student_id
                     WHERE i.tenant_id = $1
                       AND i.enrollment_plan_id IS NOT NULL
                       AND i.status NOT IN ('void', 'cancelled', 'waived')
                       AND ($2::uuid IS NULL OR s.branch_id = $2::uuid)
                     ORDER BY i.due_date DESC, i.invoice_number DESC
                     LIMIT 200`,
                    [context.tenantId, context.branchId]
                );
                return ok(context, rows.map(r => ({
                    invoiceId: r.invoice_id,
                    invoiceNumber: r.invoice_number,
                    studentName: r.student_name,
                    installmentNumber: r.installment_number,
                    dueDate: r.due_date,
                    totalAmount: Number(r.total_amount),
                    paidAmount: Number(r.paid_amount),
                    balanceAmount: Number(r.balance_amount),
                    status: r.status,
                })));
            }
            case 'subjects': {
                const rows = await query<{
                    subject_id: string;
                    subject_name: string;
                    subject_fee: string;
                    course_id: string;
                    course_title: string;
                    course_code: string;
                    active_enrollments: number;
                    withdrawn_enrollments: number;
                    billed_amount: string;
                    collected_amount: string;
                    outstanding_amount: string;
                }>(
                    `SELECT cs.subject_id,
                            cs.name AS subject_name,
                            COALESCE(cs.fee_amount, 0)::text AS subject_fee,
                            c.course_id,
                            c.title AS course_title,
                            c.code AS course_code,
                            COALESCE(n.active_enrollments, 0)::int AS active_enrollments,
                            COALESCE(n.withdrawn_enrollments, 0)::int AS withdrawn_enrollments,
                            COALESCE(m.billed, 0)::text AS billed_amount,
                            COALESCE(m.collected, 0)::text AS collected_amount,
                            COALESCE(m.outstanding, 0)::text AS outstanding_amount
                     FROM academics.course_subjects cs
                     JOIN academics.courses c ON c.course_id = cs.course_id
                     -- Counts and money are worked out separately (one join multiplied the money by the number of
                     -- enrollments) and, for a branch manager, only for enrollments of their branch (QA B-04)
                     LEFT JOIN LATERAL (
                         SELECT COUNT(DISTINCT es.enrollment_id) FILTER (WHERE es.status = 'active') AS active_enrollments,
                                COUNT(DISTINCT es.enrollment_id) FILTER (WHERE es.status = 'withdrawn') AS withdrawn_enrollments
                         FROM academics.enrollment_subjects es
                         JOIN academics.enrollments e ON e.enrollment_id = es.enrollment_id
                         LEFT JOIN academics.batches b ON b.batch_id = e.batch_id
                         LEFT JOIN academics.students s ON s.student_id = e.student_id
                         WHERE es.subject_id = cs.subject_id AND es.tenant_id = cs.tenant_id
                           AND ($2::uuid IS NULL OR b.branch_id = $2::uuid OR (b.branch_id IS NULL AND s.branch_id = $2::uuid))
                     ) n ON TRUE
                     LEFT JOIN LATERAL (
                         SELECT SUM(ii.amount) AS billed,
                                SUM(CASE WHEN i.total_amount > 0 THEN ROUND(ii.amount * (i.paid_amount / i.total_amount), 2) ELSE 0 END) AS collected,
                                SUM(CASE WHEN i.total_amount > 0 THEN ROUND(ii.amount * (i.balance_amount / i.total_amount), 2) ELSE 0 END) AS outstanding
                         FROM billing.invoice_items ii
                         JOIN billing.invoices i ON i.invoice_id = ii.invoice_id AND i.status <> 'void'
                         LEFT JOIN academics.enrollments e ON e.enrollment_id = i.enrollment_id
                         LEFT JOIN academics.batches b ON b.batch_id = e.batch_id
                         LEFT JOIN academics.students s ON s.student_id = i.student_id
                         WHERE ii.subject_id = cs.subject_id AND ii.tenant_id = cs.tenant_id
                           AND ($2::uuid IS NULL OR b.branch_id = $2::uuid OR (b.branch_id IS NULL AND s.branch_id = $2::uuid))
                     ) m ON TRUE
                     WHERE cs.tenant_id = $1
                       AND ($2::uuid IS NULL OR c.branch_id IS NULL OR c.branch_id = $2::uuid
                            OR EXISTS (SELECT 1 FROM academics.batches bb WHERE bb.course_id = c.course_id AND bb.branch_id = $2::uuid))
                     ORDER BY c.title, cs.sort_order, cs.name`,
                    [context.tenantId, context.branchId]
                );
                return ok(context, rows.map(r => ({
                    subjectId: r.subject_id,
                    subjectName: r.subject_name,
                    subjectFee: Number(r.subject_fee),
                    courseId: r.course_id,
                    courseTitle: r.course_title,
                    courseCode: r.course_code,
                    activeEnrollments: r.active_enrollments,
                    withdrawnEnrollments: r.withdrawn_enrollments,
                    billedAmount: Number(r.billed_amount),
                    collectedAmount: Number(r.collected_amount),
                    outstandingAmount: Number(r.outstanding_amount),
                })));
            }
            default:
                return problem(context, req, 400, 'Validation Error', `Unknown report type '${reportType}'.`);
        }
    } catch (err) {
        return fail(err, context, req);
    }
}
