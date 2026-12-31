import { query } from '@/lib/db/db';
import { can } from '@/lib/auth';
import type { RequestContext } from '@/lib/api/context';
import { invalid } from '@/lib/api/validate';
import { academyToday } from '@/lib/billing/course-period';
import { financeSchema } from '@/lib/finance/schema';

/**
 * The Finance Panel's figures, read from the tables that already hold each transaction (no copies):
 *   fees          billing.invoices / billing.payments (source from the invoice's charge key, see SOURCE_SQL)
 *   memberships   activities.memberships (payment_status = 'paid', paid_on)
 *   bookings      activities.facility_bookings (payment_status = 'paid', migration 047)
 *   refunds       billing.refunds (processed; contra-revenue, never an expense; migration 047)
 *   expenses      billing.expenses (approved, not void; salaries are the payroll rows, tournaments/events via event_id)
 *   salaries      billing.salary_payouts (paid ones are already expense rows, so they are counted once)
 *   credits       billing.credit_ledger (never revenue)
 * Money is collected when a payment is posted or reconciled; pending verification, rejected and failed are not.
 * Everything is limited to the caller's academy, and to one branch for branch users or a chosen branch view.
 */

export interface Period { from: string; to: string; today: string }

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const isDay = (s: string) => DAY.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
const r2 = (n: unknown) => Math.round(Number(n ?? 0) * 100) / 100;

/** Financial year (April–March) that a day falls in, by its starting calendar year. */
export const financialYearOf = (day: string) => { const [y, m] = day.split('-').map(Number); return m >= 4 ? y : y - 1; };
export const fyLabel = (start: number) => `${start}-${String((start + 1) % 100).padStart(2, '0')}`;

/** `fy=2026-27`, or `from` + `to` (YYYY-MM-DD, at most 5 years), else the whole current financial year (April–March). */
export async function readPeriod(tenantId: string, sp: URLSearchParams): Promise<Period> {
    const today = await academyToday({ query }, tenantId);
    const fy = sp.get('fy');
    const from = sp.get('from'), to = sp.get('to');
    if (fy) {
        const m = /^(\d{4})(?:-(\d{2}))?$/.exec(fy.trim());
        const start = m ? Number(m[1]) : NaN;
        if (!m || start < 2000 || start > 2100 || (m[2] && Number(m[2]) !== (start + 1) % 100)) invalid('Financial year must look like 2026-27.');
        return { from: `${start}-04-01`, to: `${start + 1}-03-31`, today };
    }
    if (from || to) {
        if (!from || !to) invalid('Choose both a start date and an end date.');
        if (!isDay(from) || !isDay(to)) invalid('Dates must be real dates (YYYY-MM-DD).');
        if (from > to) invalid('The start date must be on or before the end date.');
        if ((Date.parse(to) - Date.parse(from)) / 86400000 > 5 * 366) invalid('Choose a date range of at most 5 years.');
        return { from, to, today };
    }
    // No period chosen: the whole current financial year (April–March), as the Finance page asks for, so fees due later
    // in the year are listed too (they used to stop at today)
    const start = Number(financialYearOf(today));
    return { from: `${start}-04-01`, to: `${start + 1}-03-31`, today };
}

/** Where an invoice's money comes from: its charge key (one-off charges) or its enrollment (program / course fees). */
export const SOURCE_SQL = `CASE
    WHEN i.idempotency_key LIKE 'tournament-entry-%' THEN 'tournament_entry'
    WHEN i.idempotency_key LIKE 'event-entry-%' THEN 'event_entry'
    WHEN i.idempotency_key LIKE 'rental-%' THEN 'rental'
    WHEN i.idempotency_key LIKE 'welcome-kit-%' THEN 'welcome_kit'
    WHEN i.enrollment_id IS NOT NULL THEN 'program'
    ELSE 'other' END`;

/** Status a finance user expects: cancelled, waived, paid, overdue, partially_paid or pending (as of $today). */
const statusSql = (today: string) => `CASE
    WHEN i.status IN ('void', 'cancelled') OR COALESCE(i.overdue_status, '') = 'cancelled' THEN 'cancelled'
    WHEN COALESCE(i.overdue_status, '') = 'waived' THEN 'waived'
    WHEN i.balance_amount <= 0 THEN 'paid'
    WHEN i.due_date < ${today} THEN 'overdue'
    WHEN i.paid_amount > 0 THEN 'partially_paid'
    ELSE 'pending' END`;

/** A payment beyond the course dues is held as credit (advance_payment), not revenue: kept out of collections. */
const NOT_ADVANCE = `NOT EXISTS (SELECT 1 FROM billing.credit_ledger cl WHERE cl.payment_id = p.payment_id AND cl.entry_type = 'advance_payment')`;
const OPEN_INVOICE = `i.status NOT IN ('void', 'cancelled', 'draft') AND COALESCE(i.overdue_status, '') NOT IN ('waived', 'cancelled')`;
const STUDENT_BRANCH = `($4::uuid IS NULL OR s.branch_id = $4::uuid)`;
const PAID_ON = `(p.created_at AT TIME ZONE o.timezone)::date`;
const STUDENT_NAME = `btrim(s.first_name || ' ' || s.last_name)`;
const GUARDIAN = `(SELECT btrim(g.first_name || ' ' || g.last_name) FROM academics.student_guardian_links l
    JOIN academics.guardians g ON g.guardian_id = l.guardian_id WHERE l.student_id = s.student_id ORDER BY l.is_primary DESC LIMIT 1)`;
const FEE_HEAD = `COALESCE((SELECT string_agg(DISTINCT COALESCE(fh.name, ii.description), ', ')
    FROM billing.invoice_items ii LEFT JOIN billing.fee_heads fh ON fh.fee_head_id = ii.fee_head_id
    WHERE ii.invoice_id = i.invoice_id AND ii.item_type IN ('fee_head', 'tuition') AND ii.amount > 0), i.designation)`;

const base = (context: RequestContext, p: Period) => [context.tenantId, p.from, p.to, context.branchId];

async function sums(sql: string, params: unknown[]) {
    const [row] = await query<{ amount: number; n: number }>(sql, params);
    return { amount: r2(row?.amount), count: Number(row?.n ?? 0) };
}

/** Successful payments in the period by source. */
async function collections(params: unknown[]) {
    const rows = await query<{ source: string; amount: number; n: number }>(
        `SELECT ${SOURCE_SQL} AS source, COALESCE(sum(p.amount), 0)::float8 AS amount, count(*)::int AS n
         FROM billing.payments p
         JOIN billing.invoices i ON i.invoice_id = p.invoice_id
         JOIN academics.students s ON s.student_id = p.student_id
         JOIN tenant.organizations o ON o.tenant_id = p.tenant_id
         WHERE p.tenant_id = $1 AND p.status IN ('posted', 'reconciled') AND ${PAID_ON} BETWEEN $2::date AND $3::date AND ${STUDENT_BRANCH} AND ${NOT_ADVANCE}
         GROUP BY 1`, params);
    return Object.fromEntries(rows.map(r => [r.source, { amount: r2(r.amount), count: r.n }])) as Record<string, { amount: number; count: number }>;
}

const membershipRevenue = (params: unknown[]) => sums(
    `SELECT COALESCE(sum(m.amount), 0)::float8 AS amount, count(*)::int AS n FROM activities.memberships m
     JOIN academics.students s ON s.student_id = m.student_id
     WHERE m.tenant_id = $1 AND m.payment_status = 'paid' AND m.paid_on BETWEEN $2::date AND $3::date AND ${STUDENT_BRANCH}`, params);

async function bookingRevenue(params: unknown[]) {
    if (!(await financeSchema()).bookingPayments) return { amount: 0, count: 0 };
    return sums(
        `SELECT COALESCE(sum(b.amount), 0)::float8 AS amount, count(*)::int AS n FROM activities.facility_bookings b
         JOIN activities.facilities f ON f.facility_id = b.facility_id
         WHERE b.tenant_id = $1 AND b.payment_status = 'paid' AND b.status <> 'cancelled' AND b.paid_on BETWEEN $2::date AND $3::date
           AND ($4::uuid IS NULL OR f.branch_id = $4::uuid)`, params);
}

async function refundTotal(params: unknown[]) {
    if (!(await financeSchema()).refunds) return { amount: 0, count: 0 };
    return sums(
        `SELECT COALESCE(sum(r.amount), 0)::float8 AS amount, count(*)::int AS n FROM billing.refunds r
         WHERE r.tenant_id = $1 AND r.status = 'processed' AND r.processed_on BETWEEN $2::date AND $3::date
           AND ($4::uuid IS NULL OR r.branch_id = $4::uuid)`, params);
}

/** Approved, not void expenses in the period, by group: salaries (payroll), tournament, events (performances…), other. */
async function expenseGroups(params: unknown[]) {
    const approved = (await financeSchema()).expenseApproval ? `AND e.approval_status = 'approved'` : '';
    const rows = await query<{ grp: string; amount: number; n: number }>(
        `SELECT CASE WHEN e.source = 'payroll' THEN 'salaries' WHEN ev.kind = 'tournament' THEN 'tournament'
                     WHEN ev.kind IS NOT NULL THEN 'events' ELSE 'other' END AS grp,
                COALESCE(sum(e.amount), 0)::float8 AS amount, count(*)::int AS n
         FROM billing.expenses e LEFT JOIN activities.events ev ON ev.event_id = e.event_id
         WHERE e.tenant_id = $1 AND NOT e.is_void ${approved} AND e.expense_date BETWEEN $2::date AND $3::date
           AND ($4::uuid IS NULL OR e.branch_id = $4::uuid)
         GROUP BY 1`, params);
    const g = Object.fromEntries(rows.map(r => [r.grp, r2(r.amount)])) as Record<string, number>;
    return { total: r2(rows.reduce((a, r) => a + Number(r.amount), 0)), salaries: g.salaries ?? 0, tournament: g.tournament ?? 0, events: g.events ?? 0, other: g.other ?? 0 };
}

/** The dashboard: every figure of the Finance Panel overview. */
export async function financeSummary(context: RequestContext, p: Period) {
    const params = base(context, p);
    const schema = await financeSchema();
    const payroll = context.isPlatformAdmin || can(context.actorRole, 'payroll.read');
    const [bysource, memberships, bookings, refunds, expenses] = await Promise.all([
        collections(params), membershipRevenue(params), bookingRevenue(params), refundTotal(params), expenseGroups(params)]);
    const fees = r2(Object.values(bysource).reduce((a, s) => a + s.amount, 0));
    const totalRevenue = r2(fees + memberships.amount + bookings.amount);
    const netRevenue = r2(totalRevenue - refunds.amount);

    const [dues] = await query<{ pending: number; pending_n: number; overdue: number; overdue_n: number }>(
        `SELECT COALESCE(sum(i.balance_amount) FILTER (WHERE i.due_date >= $5::date), 0)::float8 AS pending,
                count(*) FILTER (WHERE i.due_date >= $5::date)::int AS pending_n,
                COALESCE(sum(i.balance_amount) FILTER (WHERE i.due_date < $5::date), 0)::float8 AS overdue,
                count(*) FILTER (WHERE i.due_date < $5::date)::int AS overdue_n
         FROM billing.invoices i JOIN academics.students s ON s.student_id = i.student_id
         WHERE i.tenant_id = $1 AND ${OPEN_INVOICE} AND i.balance_amount > 0 AND ${STUDENT_BRANCH} AND $2::date <= $3::date`,
        [...params, p.today]);
    const [credit] = await query<{ available: number; generated: number; consumed: number }>(
        `SELECT COALESCE((SELECT sum(x.balance_after) FROM (SELECT DISTINCT ON (c.student_id) c.student_id, c.balance_after
                    FROM billing.credit_ledger c WHERE c.tenant_id = $1 ORDER BY c.student_id, c.seq DESC) x
                    JOIN academics.students s ON s.student_id = x.student_id WHERE ${STUDENT_BRANCH}), 0)::float8 AS available,
                COALESCE(sum(c.amount) FILTER (WHERE c.amount > 0), 0)::float8 AS generated,
                COALESCE(-sum(c.amount) FILTER (WHERE c.amount < 0), 0)::float8 AS consumed
         FROM billing.credit_ledger c JOIN academics.students s ON s.student_id = c.student_id
         JOIN tenant.organizations o ON o.tenant_id = c.tenant_id
         WHERE c.tenant_id = $1 AND (c.created_at AT TIME ZONE o.timezone)::date BETWEEN $2::date AND $3::date AND ${STUDENT_BRANCH}`, params);

    const approvals = {
        paymentVerification: await sums(
            `SELECT COALESCE(sum(p.amount), 0)::float8 AS amount, count(*)::int AS n FROM billing.payments p
             JOIN academics.students s ON s.student_id = p.student_id
             WHERE p.tenant_id = $1 AND p.status = 'verification_pending' AND ${STUDENT_BRANCH} AND $2::date <= $3::date`, params),
        expenses: schema.expenseApproval ? await sums(
            `SELECT COALESCE(sum(e.amount), 0)::float8 AS amount, count(*)::int AS n FROM billing.expenses e
             WHERE e.tenant_id = $1 AND NOT e.is_void AND e.approval_status = 'pending' AND ($4::uuid IS NULL OR e.branch_id = $4::uuid) AND $2::date <= $3::date`, params) : { amount: 0, count: 0 },
        refunds: schema.refunds ? await sums(
            `SELECT COALESCE(sum(r.amount), 0)::float8 AS amount, count(*)::int AS n FROM billing.refunds r
             WHERE r.tenant_id = $1 AND r.status IN ('requested', 'approved') AND ($4::uuid IS NULL OR r.branch_id = $4::uuid) AND $2::date <= $3::date`, params) : { amount: 0, count: 0 },
        salaries: payroll ? await sums(
            `SELECT COALESCE(sum(sp.net_amount), 0)::float8 AS amount, count(*)::int AS n FROM billing.salary_payouts sp
             WHERE sp.tenant_id = $1 AND sp.status = 'pending' AND ($4::uuid IS NULL OR sp.branch_id = $4::uuid) AND $2::date <= $3::date`, params) : null,
    };

    const recent = await query<{ kind: string; at: string; amount: number; party: string | null; method: string | null; reference: string | null; status: string; invoice_number: string | null }>(
        `SELECT * FROM (
            (SELECT 'payment' AS kind, p.created_at AS at, p.amount::float8 AS amount, ${STUDENT_NAME} AS party, p.payment_method AS method,
                    p.receipt_number AS reference, p.status, i.invoice_number
             FROM billing.payments p JOIN billing.invoices i ON i.invoice_id = p.invoice_id JOIN academics.students s ON s.student_id = p.student_id
             WHERE p.tenant_id = $1 AND ${STUDENT_BRANCH} AND $2::date <= $3::date ORDER BY p.created_at DESC LIMIT 12)
            ${schema.refunds ? `UNION ALL
            (SELECT 'refund', r.processed_at, r.amount::float8, ${STUDENT_NAME}, r.refund_method, r.refund_number, r.status, i.invoice_number
             FROM billing.refunds r JOIN billing.invoices i ON i.invoice_id = r.invoice_id JOIN academics.students s ON s.student_id = r.student_id
             WHERE r.tenant_id = $1 AND r.status = 'processed' AND ($4::uuid IS NULL OR r.branch_id = $4::uuid) ORDER BY r.processed_at DESC LIMIT 12)` : ''}
            UNION ALL
            (SELECT 'expense', e.created_at, e.amount::float8, COALESCE(e.vendor, e.title), e.payment_method, e.reference,
                    ${schema.expenseApproval ? 'e.approval_status' : `'approved'`}, NULL
             FROM billing.expenses e
             WHERE e.tenant_id = $1 AND NOT e.is_void AND ($4::uuid IS NULL OR e.branch_id = $4::uuid) ${payroll ? '' : `AND e.source <> 'payroll'`}
             ORDER BY e.created_at DESC LIMIT 12)
         ) t ORDER BY at DESC LIMIT 12`, params);

    const upcoming = await query<{ invoice_id: string; invoice_number: string; student: string; designation: string; due_date: string; balance: number }>(
        `SELECT i.invoice_id, i.invoice_number, ${STUDENT_NAME} AS student, i.designation, i.due_date::text AS due_date, i.balance_amount::float8 AS balance
         FROM billing.invoices i JOIN academics.students s ON s.student_id = i.student_id
         WHERE i.tenant_id = $1 AND ${OPEN_INVOICE} AND i.balance_amount > 0 AND i.due_date BETWEEN $5::date AND ($5::date + 30)
           AND ${STUDENT_BRANCH} AND $2::date <= $3::date
         ORDER BY i.due_date, i.invoice_number LIMIT 10`, [...params, p.today]);


    return {
        period: { from: p.from, to: p.to, today: p.today },
        revenue: {
            total: totalRevenue,
            feesCollected: fees,
            bySource: bysource,
            memberships: memberships.amount,
            facilityBookings: bookings.amount,
            refunds: refunds.amount,
            net: netRevenue,
        },
        dues: { pending: r2(dues.pending), pendingCount: dues.pending_n, overdue: r2(dues.overdue), overdueCount: dues.overdue_n },
        expenses: { total: expenses.total, salaries: payroll ? expenses.salaries : null, tournament: expenses.tournament, events: expenses.events, other: r2(expenses.other + (payroll ? 0 : expenses.salaries)) },
        netIncome: r2(netRevenue - expenses.total),
        credits: { available: r2(credit.available), generated: r2(credit.generated), consumed: r2(credit.consumed) },
        approvals,
        recent: recent.map(t => ({ ...t, amount: r2(t.amount) })),
        upcoming: upcoming.map(u => ({ ...u, balance: r2(u.balance) })),
        schema,
    };
}

export { base, r2, statusSql, NOT_ADVANCE, OPEN_INVOICE, STUDENT_BRANCH, PAID_ON, STUDENT_NAME, GUARDIAN, FEE_HEAD, collections, membershipRevenue, bookingRevenue, refundTotal, expenseGroups };
