import { query } from '@/lib/db/db';
import { can } from '@/lib/auth';
import type { RequestContext } from '@/lib/api/context';
import { invalid } from '@/lib/api/validate';
import { financeSchema } from '@/lib/finance/schema';
import {
    base, r2, statusSql, NOT_ADVANCE, OPEN_INVOICE, STUDENT_BRANCH, PAID_ON, STUDENT_NAME, GUARDIAN, FEE_HEAD, SOURCE_SQL,
    collections, membershipRevenue, bookingRevenue, refundTotal, fyLabel, financialYearOf, type Period,
} from '@/lib/finance/ledger';

/** The Finance Panel's lists and reports (see ledger.ts for where each figure comes from). At most 1,000 rows each. */

/** A result row: named columns, with the status (and report period) every list filters or groups on. */
type Row = { status?: string; period?: string | number; advance?: boolean; [key: string]: unknown };

const LIMIT = 1000;
const INVOICE_STATUSES = ['pending', 'partially_paid', 'overdue', 'paid', 'waived', 'cancelled'];
const SOURCES = ['program', 'tournament_entry', 'event_entry', 'rental', 'welcome_kit', 'other'];
const like = (s: string | null) => (s ? `%${s.replace(/[\\%_]/g, c => `\\${c}`)}%` : null);
const searchOf = (sp: URLSearchParams) => { const s = (sp.get('search') ?? '').trim(); if (s.length > 100) invalid('Search is too long.'); return s || null; };

/** Fee and revenue records: every invoice (program fees and one-off charges) due (or issued) in the period. */
export async function feeLedger(context: RequestContext, p: Period, sp: URLSearchParams) {
    const status = sp.get('status'), source = sp.get('source');
    if (status && !INVOICE_STATUSES.includes(status)) invalid(`Status must be one of: ${INVOICE_STATUSES.join(', ')}.`);
    if (source && !SOURCES.includes(source)) invalid(`Source must be one of: ${SOURCES.join(', ')}.`);
    const dateBy = sp.get('dateBy') === 'issued' ? `(i.created_at AT TIME ZONE o.timezone)::date` : 'i.due_date';
    // Fee name (the invoice's description), e.g. one kind of "Other fee" such as an exam fee or a late fee
    const feeName = (sp.get('feeName') ?? '').trim();
    if (feeName.length > 100) invalid('Fee name is too long.');
    const rows = await query<Row>(
        `SELECT * FROM (
            SELECT i.invoice_id, i.invoice_number, (i.created_at AT TIME ZONE o.timezone)::date::text AS invoice_date, i.due_date::text AS due_date,
                   i.designation, s.student_id, ${STUDENT_NAME} AS student, ${GUARDIAN} AS guardian, br.name AS branch,
                   c.title AS course, b.name AS batch, ${FEE_HEAD} AS fee_head,
                   i.subtotal_amount::float8 AS subtotal, i.discount_amount::float8 AS discount, i.tax_amount::float8 AS tax,
                   i.total_amount::float8 AS total, i.paid_amount::float8 AS paid, i.balance_amount::float8 AS balance,
                   ${statusSql('$5::date')} AS status, ${SOURCE_SQL} AS source
            FROM billing.invoices i
            JOIN academics.students s ON s.student_id = i.student_id
            JOIN tenant.organizations o ON o.tenant_id = i.tenant_id
            LEFT JOIN tenant.branches br ON br.branch_id = s.branch_id
            LEFT JOIN academics.enrollments e ON e.enrollment_id = i.enrollment_id
            LEFT JOIN academics.batches b ON b.batch_id = e.batch_id
            LEFT JOIN academics.courses c ON c.course_id = b.course_id
            WHERE i.tenant_id = $1 AND ${dateBy} BETWEEN $2::date AND $3::date AND ${STUDENT_BRANCH} AND i.status <> 'draft'
         ) t
         WHERE ($6::text IS NULL OR t.status = $6) AND ($7::text IS NULL OR t.source = $7)
           AND ($8::text IS NULL OR t.student ILIKE $8 OR t.invoice_number ILIKE $8 OR COALESCE(t.guardian, '') ILIKE $8 OR t.designation ILIKE $8)
           AND ($9::text IS NULL OR t.designation ILIKE $9)
         ORDER BY t.due_date DESC, t.invoice_number DESC LIMIT ${LIMIT + 1}`,
        [...base(context, p), p.today, status, source, like(searchOf(sp)), like(feeName || null)]);
    // The names of the other fees of the period, offered as suggestions in the fee-name search
    const otherFeeNames = source === 'other' ? (await query<{ name: string }>(
        `SELECT DISTINCT btrim(i.designation) AS name FROM billing.invoices i
         JOIN academics.students s ON s.student_id = i.student_id JOIN tenant.organizations o ON o.tenant_id = i.tenant_id
         WHERE i.tenant_id = $1 AND ${dateBy} BETWEEN $2::date AND $3::date AND ${STUDENT_BRANCH} AND i.status <> 'draft'
           AND ${SOURCE_SQL} = 'other' AND btrim(i.designation) <> ''
         ORDER BY 1 LIMIT 100`, base(context, p))).map(r => r.name) : undefined;
    const list = rows.slice(0, LIMIT).map(r => ({ ...r, subtotal: r2(r.subtotal), discount: r2(r.discount), tax: r2(r.tax), total: r2(r.total), paid: r2(r.paid), balance: r2(r.balance) }));
    const open = list.filter(r => r.status !== 'cancelled' && r.status !== 'waived');
    return {
        rows: list, truncated: rows.length > LIMIT, ...(otherFeeNames ? { otherFeeNames } : {}),
        totals: { total: r2(open.reduce((a, r) => a + r.total, 0)), paid: r2(open.reduce((a, r) => a + r.paid, 0)), balance: r2(open.reduce((a, r) => a + r.balance, 0)), count: list.length },
    };
}

/** Payments (every status) and online payment attempts that did not complete, in the period. */
export async function paymentLedger(context: RequestContext, p: Period, sp: URLSearchParams) {
    const schema = await financeSchema();
    const method = sp.get('method');
    if (method && method.length > 40) invalid('Payment method is too long.');
    const refunded = schema.refunds
        ? `(SELECT COALESCE(sum(r.amount), 0) FROM billing.refunds r WHERE r.payment_id = p.payment_id AND r.status = 'processed')::float8`
        : '0::float8';
    const rows = await query<Row>(
        `SELECT p.payment_id, p.receipt_number AS transaction_id, i.invoice_id, i.invoice_number, ${STUDENT_NAME} AS student, br.name AS branch,
                (p.created_at AT TIME ZONE o.timezone)::text AS paid_at, p.payment_method AS method, p.amount::float8 AS amount,
                p.payment_reference AS reference, p.gateway_payment_id, u.full_name AS received_by, ${refunded} AS refunded, NOT ${NOT_ADVANCE} AS advance,
                CASE WHEN p.status IN ('posted', 'reconciled') THEN 'successful' WHEN p.status = 'verification_pending' THEN 'pending_verification' ELSE p.status END AS status
         FROM billing.payments p
         JOIN billing.invoices i ON i.invoice_id = p.invoice_id
         JOIN academics.students s ON s.student_id = p.student_id
         JOIN tenant.organizations o ON o.tenant_id = p.tenant_id
         LEFT JOIN tenant.branches br ON br.branch_id = s.branch_id
         LEFT JOIN identity_app.users u ON u.user_id = p.recorded_by_actor_id
         WHERE p.tenant_id = $1 AND ${PAID_ON} BETWEEN $2::date AND $3::date AND ${STUDENT_BRANCH}
           AND ($5::text IS NULL OR p.payment_method = $5)
           AND ($6::text IS NULL OR ${STUDENT_NAME} ILIKE $6 OR i.invoice_number ILIKE $6 OR p.receipt_number ILIKE $6 OR p.payment_reference ILIKE $6)
         ORDER BY p.created_at DESC LIMIT ${LIMIT + 1}`,
        [...base(context, p), method, like(searchOf(sp))]);
    const attempts = await query<Row>(
        `SELECT po.order_id, i.invoice_number, ${STUDENT_NAME} AS student, po.amount::float8 AS amount, po.gateway,
                (po.created_at AT TIME ZONE o.timezone)::text AS created_at, CASE WHEN po.status = 'created' THEN 'pending' ELSE po.status END AS status,
                po.failure_reason AS error
         FROM billing.payment_orders po
         JOIN academics.students s ON s.student_id = po.student_id
         JOIN tenant.organizations o ON o.tenant_id = po.tenant_id
         LEFT JOIN billing.invoices i ON i.invoice_id = po.invoice_id
         WHERE po.tenant_id = $1 AND po.status <> 'paid' AND (po.created_at AT TIME ZONE o.timezone)::date BETWEEN $2::date AND $3::date AND ${STUDENT_BRANCH}
         ORDER BY po.created_at DESC LIMIT 200`, base(context, p));
    const list = rows.slice(0, LIMIT).map(r => ({ ...r, amount: r2(r.amount), refunded: r2(r.refunded) }));
    const ok = list.filter(r => r.status === 'successful' && !r.advance);
    return {
        rows: list, truncated: rows.length > LIMIT,
        attempts: attempts.map(a => ({ ...a, amount: r2(a.amount) })),
        totals: {
            successful: r2(ok.reduce((a, r) => a + r.amount, 0)),
            pendingVerification: r2(list.filter(r => r.status === 'pending_verification').reduce((a, r) => a + r.amount, 0)),
            rejected: r2(list.filter(r => r.status === 'rejected').reduce((a, r) => a + r.amount, 0)),
            refunded: r2(list.reduce((a, r) => a + r.refunded, 0)),
            advanceCredit: r2(list.filter(r => r.status === 'successful' && r.advance).reduce((a, r) => a + r.amount, 0)),
            count: list.length,
        },
    };
}

/** One row per enrollment with an installment plan: schedule progress and what is still owed (as of today). */
export async function installmentLedger(context: RequestContext, p: Period, sp: URLSearchParams) {
    const status = sp.get('status');
    if (status && !['overdue', 'on_track', 'paid'].includes(status)) invalid('Status must be overdue, on_track or paid.');
    const rows = await query<Row>(
        `SELECT * FROM (
            SELECT e.enrollment_id, s.student_id, ${STUDENT_NAME} AS student, br.name AS branch, c.title AS course, b.name AS batch,
                   count(*)::int AS installments, count(*) FILTER (WHERE i.balance_amount <= 0)::int AS paid_count,
                   count(*) FILTER (WHERE i.balance_amount > 0)::int AS pending_count,
                   sum(i.total_amount)::float8 AS total_fee, sum(i.paid_amount)::float8 AS paid, sum(i.balance_amount)::float8 AS outstanding,
                   (min(i.due_date) FILTER (WHERE i.balance_amount > 0))::text AS next_due,
                   CASE WHEN sum(i.balance_amount) <= 0 THEN 'paid'
                        WHEN bool_or(i.balance_amount > 0 AND i.due_date < $5::date) THEN 'overdue' ELSE 'on_track' END AS status
            FROM billing.invoices i
            JOIN academics.enrollments e ON e.enrollment_id = i.enrollment_id
            JOIN academics.students s ON s.student_id = i.student_id
            LEFT JOIN tenant.branches br ON br.branch_id = s.branch_id
            LEFT JOIN academics.batches b ON b.batch_id = e.batch_id
            LEFT JOIN academics.courses c ON c.course_id = b.course_id
            WHERE i.tenant_id = $1 AND ${OPEN_INVOICE} AND ${STUDENT_BRANCH} AND $2::date <= $3::date
            GROUP BY e.enrollment_id, s.student_id, s.first_name, s.last_name, br.name, c.title, b.name
         ) t
         WHERE ($6::text IS NULL OR t.status = $6) AND ($7::text IS NULL OR t.student ILIKE $7 OR COALESCE(t.course, '') ILIKE $7)
         ORDER BY (t.status = 'overdue') DESC, t.next_due NULLS LAST, t.student LIMIT ${LIMIT}`,
        [...base(context, p), p.today, status, like(searchOf(sp))]);
    const list = rows.map(r => ({ ...r, total_fee: r2(r.total_fee), paid: r2(r.paid), outstanding: r2(r.outstanding) }));
    return { rows: list, totals: { outstanding: r2(list.reduce((a, r) => a + r.outstanding, 0)), overdue: list.filter(r => r.status === 'overdue').length, count: list.length } };
}

/** Credit ledger (never revenue): balance per learner and the latest entries. */
export async function creditLedger(context: RequestContext, p: Period, sp: URLSearchParams) {
    const search = like(searchOf(sp));
    const balances = await query<Row>(
        `SELECT s.student_id, ${STUDENT_NAME} AS student, br.name AS branch,
                COALESCE(sum(c.amount) FILTER (WHERE c.amount > 0), 0)::float8 AS generated,
                COALESCE(-sum(c.amount) FILTER (WHERE c.amount < 0), 0)::float8 AS consumed,
                (array_agg(c.balance_after ORDER BY c.seq DESC))[1]::float8 AS available, count(*)::int AS entries
         FROM billing.credit_ledger c JOIN academics.students s ON s.student_id = c.student_id LEFT JOIN tenant.branches br ON br.branch_id = s.branch_id
         WHERE c.tenant_id = $1 AND ${STUDENT_BRANCH} AND $2::date <= $3::date AND ($5::text IS NULL OR ${STUDENT_NAME} ILIKE $5)
         GROUP BY s.student_id, s.first_name, s.last_name, br.name ORDER BY available DESC, student LIMIT ${LIMIT}`,
        [...base(context, p), search]);
    const entries = await query<Row>(
        `SELECT c.entry_id, (c.created_at AT TIME ZONE o.timezone)::text AS at, ${STUDENT_NAME} AS student, c.entry_type, c.amount::float8 AS amount,
                c.balance_after::float8 AS balance_after, c.reason, i.invoice_number, u.full_name AS actor
         FROM billing.credit_ledger c JOIN academics.students s ON s.student_id = c.student_id JOIN tenant.organizations o ON o.tenant_id = c.tenant_id
         LEFT JOIN billing.invoices i ON i.invoice_id = c.invoice_id LEFT JOIN identity_app.users u ON u.user_id = c.actor_id
         WHERE c.tenant_id = $1 AND (c.created_at AT TIME ZONE o.timezone)::date BETWEEN $2::date AND $3::date AND ${STUDENT_BRANCH}
           AND ($5::text IS NULL OR ${STUDENT_NAME} ILIKE $5)
         ORDER BY c.seq DESC LIMIT 500`, [...base(context, p), search]);
    const list = balances.map(b => ({ ...b, generated: r2(b.generated), consumed: r2(b.consumed), available: r2(b.available) }));
    return {
        rows: list, entries: entries.map(e => ({ ...e, amount: r2(e.amount), balance_after: r2(e.balance_after) })),
        totals: { available: r2(list.reduce((a, r) => a + r.available, 0)), generated: r2(list.reduce((a, r) => a + r.generated, 0)), consumed: r2(list.reduce((a, r) => a + r.consumed, 0)) },
    };
}

/** Refund requests and refunds in the period (by request date). */
export async function refundLedger(context: RequestContext, p: Period, sp: URLSearchParams) {
    if (!(await financeSchema()).refunds) return { rows: [], totals: { processed: 0, open: 0, count: 0 }, unavailable: true };
    const status = sp.get('status');
    if (status && !['requested', 'approved', 'rejected', 'processed'].includes(status)) invalid('Status must be requested, approved, rejected or processed.');
    const rows = await query<Row>(
        `SELECT r.refund_id, r.refund_number, ${STUDENT_NAME} AS student, i.invoice_number, p.receipt_number AS transaction_id, p.payment_method,
                p.amount::float8 AS payment_amount, r.amount::float8 AS amount, r.reason, r.status,
                (r.requested_at AT TIME ZONE o.timezone)::text AS requested_at, rq.full_name AS requested_by,
                (r.decided_at AT TIME ZONE o.timezone)::text AS decided_at, dc.full_name AS decided_by, r.decision_note,
                r.refund_method, r.refund_reference, r.processed_on::text AS processed_on, r.requested_by AS requested_by_id
         FROM billing.refunds r
         JOIN billing.payments p ON p.payment_id = r.payment_id
         JOIN billing.invoices i ON i.invoice_id = r.invoice_id
         JOIN academics.students s ON s.student_id = r.student_id
         JOIN tenant.organizations o ON o.tenant_id = r.tenant_id
         LEFT JOIN identity_app.users rq ON rq.user_id = r.requested_by
         LEFT JOIN identity_app.users dc ON dc.user_id = r.decided_by
         WHERE r.tenant_id = $1 AND (r.requested_at AT TIME ZONE o.timezone)::date BETWEEN $2::date AND $3::date
           AND ($4::uuid IS NULL OR r.branch_id = $4::uuid) AND ($5::text IS NULL OR r.status = $5)
           AND ($6::text IS NULL OR ${STUDENT_NAME} ILIKE $6 OR r.refund_number ILIKE $6 OR i.invoice_number ILIKE $6)
         ORDER BY r.requested_at DESC LIMIT ${LIMIT}`,
        [...base(context, p), status, like(searchOf(sp))]);
    const list = rows.map(r => ({ ...r, amount: r2(r.amount), payment_amount: r2(r.payment_amount) }));
    return {
        rows: list,
        totals: {
            processed: r2(list.filter(r => r.status === 'processed').reduce((a, r) => a + r.amount, 0)),
            open: r2(list.filter(r => r.status === 'requested' || r.status === 'approved').reduce((a, r) => a + r.amount, 0)),
            count: list.length,
        },
    };
}

// ---------------------------------------------------------------------------------------------------------------------
// Reports: { title, columns, rows, totals } so the panel shows and exports (CSV, Excel, PDF) every report the same way
// ---------------------------------------------------------------------------------------------------------------------

type Column = { key: string; label: string; type: 'text' | 'money' | 'number' | 'date' };
export const REPORTS = ['daily_collection', 'monthly_collection', 'yearly_revenue', 'branch_revenue', 'academy_revenue', 'program_revenue',
    'fee_collection', 'pending_fees', 'overdue_fees', 'expenses', 'salaries', 'refunds', 'profit_loss', 'payment_methods'] as const;
const SOURCE_LABEL: Record<string, string> = {
    program: 'Program / course fees', tournament_entry: 'Tournament entry fees', event_entry: 'Event and performance entry fees',
    rental: 'Rental charges', welcome_kit: 'Welcome kits', other: 'Other fees',
};
const money = (key: string, label: string): Column => ({ key, label, type: 'money' });
const textCol = (key: string, label: string): Column => ({ key, label, type: 'text' });
const sumOf = (rows: Row[], keys: string[]) => Object.fromEntries(keys.map(k => [k, r2(rows.reduce((a, r) => a + Number(r[k] ?? 0), 0))]));

function money2(rows: Row[], keys: string[]): Row[] {
    return rows.map(r => ({ ...r, ...Object.fromEntries(keys.map(k => [k, r2(r[k])])) }));
}

/** Successful payments minus processed refunds, grouped by a payment-date expression. */
async function collectionBy(context: RequestContext, p: Period, expr: string, refundExpr: string) {
    const schema = await financeSchema();
    const rows = await query<Row>(
        `WITH paid AS (
            SELECT ${expr} AS k, count(*)::int AS payments, sum(p.amount)::float8 AS collected
            FROM billing.payments p JOIN academics.students s ON s.student_id = p.student_id JOIN tenant.organizations o ON o.tenant_id = p.tenant_id
            WHERE p.tenant_id = $1 AND p.status IN ('posted', 'reconciled') AND ${PAID_ON} BETWEEN $2::date AND $3::date AND ${STUDENT_BRANCH} AND ${NOT_ADVANCE}
            GROUP BY 1),
         back AS (${schema.refunds
            ? `SELECT ${refundExpr} AS k, sum(r.amount)::float8 AS refunds FROM billing.refunds r
               WHERE r.tenant_id = $1 AND r.status = 'processed' AND r.processed_on BETWEEN $2::date AND $3::date AND ($4::uuid IS NULL OR r.branch_id = $4::uuid) GROUP BY 1`
            : `SELECT NULL::text AS k, 0::float8 AS refunds WHERE false`})
         SELECT COALESCE(paid.k, back.k) AS period, COALESCE(paid.payments, 0) AS payments, COALESCE(paid.collected, 0)::float8 AS collected,
                COALESCE(back.refunds, 0)::float8 AS refunds, (COALESCE(paid.collected, 0) - COALESCE(back.refunds, 0))::float8 AS net
         FROM paid FULL JOIN back ON back.k = paid.k ORDER BY 1`, base(context, p));
    return money2(rows, ['collected', 'refunds', 'net']);
}

export async function financeReport(context: RequestContext, p: Period, sp: URLSearchParams) {
    const type = sp.get('type') as (typeof REPORTS)[number];
    if (!REPORTS.includes(type)) invalid(`Report must be one of: ${REPORTS.join(', ')}.`);
    const params = base(context, p);
    const schema = await financeSchema();
    const approved = schema.expenseApproval ? `AND e.approval_status = 'approved'` : '';
    const collectedCols: Column[] = [{ key: 'payments', label: 'Payments', type: 'number' }, money('collected', 'Collected'), money('refunds', 'Refunds'), money('net', 'Net collection')];

    if (type === 'daily_collection' || type === 'monthly_collection') {
        const daily = type === 'daily_collection';
        const rows = await collectionBy(context, p, daily ? `${PAID_ON}::text` : `to_char(${PAID_ON}, 'YYYY-MM')`, daily ? `r.processed_on::text` : `to_char(r.processed_on, 'YYYY-MM')`);
        return { title: daily ? 'Daily collection' : 'Monthly collection', columns: [{ key: 'period', label: daily ? 'Date' : 'Month', type: daily ? 'date' : 'text' } as Column, ...collectedCols], rows, totals: { period: 'Total', payments: rows.reduce((a, r) => a + Number(r.payments), 0), ...sumOf(rows, ['collected', 'refunds', 'net']) } };
    }
    if (type === 'yearly_revenue') {
        const fy = (col: string) => `(CASE WHEN extract(month FROM ${col}) >= 4 THEN extract(year FROM ${col}) ELSE extract(year FROM ${col}) - 1 END)::int`;
        const rows = await collectionBy(context, p, fy(PAID_ON), fy('r.processed_on'));
        const ms = await query<{ k: number; amount: number }>(
            `SELECT ${fy('m.paid_on')} AS k, sum(m.amount)::float8 AS amount FROM activities.memberships m JOIN academics.students s ON s.student_id = m.student_id
             WHERE m.tenant_id = $1 AND m.payment_status = 'paid' AND m.paid_on BETWEEN $2::date AND $3::date AND ${STUDENT_BRANCH} GROUP BY 1`, params);
        const byYear = new Map(rows.map(r => [Number(r.period), { ...r, memberships: 0 } as Row]));
        for (const m of ms) byYear.set(m.k, { ...(byYear.get(m.k) ?? { period: m.k, payments: 0, collected: 0, refunds: 0, net: 0 }), memberships: r2(m.amount) } as Row);
        const list = [...byYear.values()].sort((a, b) => Number(a.period) - Number(b.period))
            .map(r => ({ ...r, period: fyLabel(Number(r.period)), net: r2(Number(r.collected) + Number(r.memberships) - Number(r.refunds)) } as Row));
        return { title: 'Yearly revenue (financial years, April–March)', columns: [textCol('period', 'Financial year'), money('collected', 'Fees collected'), money('memberships', 'Memberships'), money('refunds', 'Refunds'), money('net', 'Net revenue')], rows: list, totals: { period: 'Total', ...sumOf(list, ['collected', 'memberships', 'refunds', 'net']) } };
    }
    if (type === 'branch_revenue') {
        const rows = await query<Row>(
            `SELECT COALESCE(br.name, 'No branch') AS branch,
                    COALESCE((SELECT sum(p.amount) FROM billing.payments p JOIN academics.students s ON s.student_id = p.student_id JOIN tenant.organizations o ON o.tenant_id = p.tenant_id
                              WHERE p.tenant_id = $1 AND p.status IN ('posted', 'reconciled') AND ${PAID_ON} BETWEEN $2::date AND $3::date AND s.branch_id IS NOT DISTINCT FROM br.branch_id AND ${NOT_ADVANCE}), 0)::float8 AS collected,
                    COALESCE((SELECT sum(m.amount) FROM activities.memberships m JOIN academics.students s ON s.student_id = m.student_id
                              WHERE m.tenant_id = $1 AND m.payment_status = 'paid' AND m.paid_on BETWEEN $2::date AND $3::date AND s.branch_id IS NOT DISTINCT FROM br.branch_id), 0)::float8 AS memberships,
                    ${schema.refunds ? `COALESCE((SELECT sum(r.amount) FROM billing.refunds r WHERE r.tenant_id = $1 AND r.status = 'processed' AND r.processed_on BETWEEN $2::date AND $3::date AND r.branch_id IS NOT DISTINCT FROM br.branch_id), 0)::float8` : '0::float8'} AS refunds,
                    COALESCE((SELECT sum(e.amount) FROM billing.expenses e WHERE e.tenant_id = $1 AND NOT e.is_void ${approved} AND e.expense_date BETWEEN $2::date AND $3::date AND e.branch_id IS NOT DISTINCT FROM br.branch_id), 0)::float8 AS expenses
             FROM (SELECT branch_id, name FROM tenant.branches WHERE tenant_id = $1 AND ($4::uuid IS NULL OR branch_id = $4::uuid)
                   UNION ALL SELECT NULL::uuid, NULL WHERE $4::uuid IS NULL) br
             ORDER BY br.name NULLS LAST`, params);
        const list = money2(rows, ['collected', 'memberships', 'refunds', 'expenses']).map(r => ({ ...r, net: r2(Number(r.collected) + Number(r.memberships) - Number(r.refunds) - Number(r.expenses)) } as Row))
            .filter(r => r.branch !== 'No branch' || Number(r.collected) || Number(r.memberships) || Number(r.refunds) || Number(r.expenses));
        return { title: 'Branch-wise revenue', columns: [textCol('branch', 'Branch'), money('collected', 'Fees collected'), money('memberships', 'Memberships'), money('refunds', 'Refunds'), money('expenses', 'Expenses'), money('net', 'Net income')], rows: list, totals: { branch: 'Total', ...sumOf(list, ['collected', 'memberships', 'refunds', 'expenses', 'net']) } };
    }
    if (type === 'academy_revenue') {
        const [org] = await query<{ name: string; academy_type: string }>(`SELECT name, academy_type FROM tenant.organizations WHERE tenant_id = $1`, [context.tenantId]);
        const bysource = await collections(params);
        const fees = r2(Object.values(bysource).reduce((a, s) => a + s.amount, 0));
        const [ms, bk, rf] = await Promise.all([membershipRevenue(params), bookingRevenue(params), refundTotal(params)]);
        const row = { academy: org?.name ?? '', academy_type: org?.academy_type ?? '', collected: fees, memberships: ms.amount, bookings: bk.amount, refunds: rf.amount, net: r2(fees + ms.amount + bk.amount - rf.amount) };
        return { title: 'Academy-wise revenue', columns: [textCol('academy', 'Academy'), textCol('academy_type', 'Academy type'), money('collected', 'Fees collected'), money('memberships', 'Memberships'), money('bookings', 'Facility bookings'), money('refunds', 'Refunds'), money('net', 'Net revenue')], rows: [row], totals: null };
    }
    if (type === 'program_revenue' || type === 'fee_collection') {
        const program = type === 'program_revenue';
        const key = program ? `COALESCE(c.title, CASE ${SOURCE_SQL} WHEN 'program' THEN 'Program (no course)' ELSE 'One-off charges' END)` : SOURCE_SQL;
        const rows = await query<Row>(
            `SELECT ${key} AS name, count(DISTINCT i.invoice_id)::int AS invoices, sum(i.total_amount)::float8 AS invoiced,
                    COALESCE(sum((SELECT sum(p.amount) FROM billing.payments p WHERE p.invoice_id = i.invoice_id AND p.status IN ('posted', 'reconciled') AND ${NOT_ADVANCE})), 0)::float8 AS collected,
                    sum(i.balance_amount)::float8 AS outstanding
             FROM billing.invoices i JOIN academics.students s ON s.student_id = i.student_id
             LEFT JOIN academics.enrollments e ON e.enrollment_id = i.enrollment_id LEFT JOIN academics.batches b ON b.batch_id = e.batch_id
             LEFT JOIN academics.courses c ON c.course_id = b.course_id
             WHERE i.tenant_id = $1 AND ${OPEN_INVOICE} AND i.due_date BETWEEN $2::date AND $3::date AND ${STUDENT_BRANCH}
             GROUP BY 1 ORDER BY invoiced DESC`, params);
        const list = money2(rows, ['invoiced', 'collected', 'outstanding']).map(r => (program ? r : { ...r, name: SOURCE_LABEL[String(r.name)] ?? r.name }));
        return { title: program ? 'Course / program-wise revenue (invoices due in the period)' : 'Fee collection by fee source (invoices due in the period)', columns: [textCol('name', program ? 'Course / program' : 'Fee source'), { key: 'invoices', label: 'Invoices', type: 'number' } as Column, money('invoiced', 'Invoiced'), money('collected', 'Collected'), money('outstanding', 'Outstanding')], rows: list, totals: { name: 'Total', invoices: list.reduce((a, r) => a + Number(r.invoices), 0), ...sumOf(list, ['invoiced', 'collected', 'outstanding']) } };
    }
    if (type === 'pending_fees' || type === 'overdue_fees') {
        const overdue = type === 'overdue_fees';
        const rows = await query<Row>(
            `SELECT i.invoice_number, ${STUDENT_NAME} AS student, ${GUARDIAN} AS guardian, br.name AS branch, i.designation, i.due_date::text AS due_date,
                    ($5::date - i.due_date) AS days_overdue, i.total_amount::float8 AS total, i.paid_amount::float8 AS paid, i.balance_amount::float8 AS balance
             FROM billing.invoices i JOIN academics.students s ON s.student_id = i.student_id LEFT JOIN tenant.branches br ON br.branch_id = s.branch_id
             WHERE i.tenant_id = $1 AND ${OPEN_INVOICE} AND i.balance_amount > 0 AND ${STUDENT_BRANCH}
               AND ${overdue ? 'i.due_date < $5::date' : 'i.due_date >= $5::date AND i.due_date <= $3::date'} AND $2::date <= $3::date
             ORDER BY i.due_date, student LIMIT ${LIMIT}`, [...params, p.today]);
        const list = money2(rows, ['total', 'paid', 'balance']);
        const cols: Column[] = [textCol('invoice_number', 'Invoice'), textCol('student', 'Student'), textCol('guardian', 'Guardian'), textCol('branch', 'Branch'), textCol('designation', 'Fee'), { key: 'due_date', label: 'Due date', type: 'date' }];
        if (overdue) cols.push({ key: 'days_overdue', label: 'Days overdue', type: 'number' });
        return { title: overdue ? 'Overdue fees (as of today)' : 'Pending fees (due from today to the end of the period)', columns: [...cols, money('total', 'Total'), money('paid', 'Paid'), money('balance', 'Outstanding')], rows: list, totals: { invoice_number: 'Total', ...sumOf(list, ['total', 'paid', 'balance']) } };
    }
    if (type === 'expenses') {
        const payroll = context.isPlatformAdmin || can(context.actorRole, 'payroll.read');
        const rows = await query<Row>(
            `SELECT e.category, count(*)::int AS entries,
                    COALESCE(sum(e.amount) FILTER (WHERE ${schema.expenseApproval ? `e.approval_status = 'approved'` : 'true'}), 0)::float8 AS approved,
                    COALESCE(sum(e.amount) FILTER (WHERE ${schema.expenseApproval ? `e.approval_status = 'pending'` : 'false'}), 0)::float8 AS pending
             FROM billing.expenses e WHERE e.tenant_id = $1 AND NOT e.is_void AND e.expense_date BETWEEN $2::date AND $3::date AND ($4::uuid IS NULL OR e.branch_id = $4::uuid)
               ${payroll ? '' : `AND e.source <> 'payroll'`}
             GROUP BY 1 ORDER BY approved DESC`, params);
        const list = money2(rows, ['approved', 'pending']);
        return { title: 'Expense report (approved expenses count as costs)', columns: [textCol('category', 'Category'), { key: 'entries', label: 'Entries', type: 'number' } as Column, money('approved', 'Approved'), money('pending', 'Awaiting approval')], rows: list, totals: { category: 'Total', entries: list.reduce((a, r) => a + Number(r.entries), 0), ...sumOf(list, ['approved', 'pending']) } };
    }
    if (type === 'salaries') {
        if (!context.isPlatformAdmin && !can(context.actorRole, 'payroll.read')) throw Object.assign(new Error('Salary reports are visible to academy admins and Finance only.'), { status: 403 });
        const rows = await query<Row>(
            `SELECT u.full_name AS staff, m.role, br.name AS branch, to_char(sp.period_month, 'YYYY-MM') AS month, sp.gross_amount::float8 AS gross,
                    COALESCE((SELECT sum((a->>'amount')::numeric) FROM jsonb_array_elements(sp.allowances) a), 0)::float8 AS allowances,
                    COALESCE((SELECT sum((d->>'amount')::numeric) FROM jsonb_array_elements(sp.deductions) d), 0)::float8 AS deductions,
                    sp.net_amount::float8 AS net, sp.status, sp.paid_on::text AS paid_on, sp.payment_method AS method
             FROM billing.salary_payouts sp JOIN tenant.memberships m ON m.membership_id = sp.membership_id JOIN identity_app.users u ON u.user_id = m.user_id
             LEFT JOIN tenant.branches br ON br.branch_id = sp.branch_id
             WHERE sp.tenant_id = $1 AND sp.status <> 'cancelled' AND sp.period_month BETWEEN date_trunc('month', $2::date)::date AND $3::date AND ($4::uuid IS NULL OR sp.branch_id = $4::uuid)
             ORDER BY sp.period_month DESC, staff`, params);
        const list = money2(rows, ['gross', 'allowances', 'deductions', 'net']);
        return { title: 'Staff salary report (paid salaries are the salary expenses)', columns: [textCol('staff', 'Staff'), textCol('role', 'Role'), textCol('branch', 'Branch'), textCol('month', 'Month'), money('gross', 'Gross'), money('allowances', 'Allowances'), money('deductions', 'Deductions'), money('net', 'Net salary'), textCol('status', 'Status'), { key: 'paid_on', label: 'Paid on', type: 'date' } as Column, textCol('method', 'Method')], rows: list, totals: { staff: 'Total', ...sumOf(list, ['gross', 'allowances', 'deductions', 'net']), paid: r2(list.filter(r => r.status === 'paid').reduce((a, r) => a + Number(r.net), 0)) } };
    }
    if (type === 'refunds') {
        const data = await refundLedger(context, p, new URLSearchParams());
        return { title: 'Refund report', columns: [textCol('refund_number', 'Refund'), textCol('student', 'Student'), textCol('invoice_number', 'Invoice'), textCol('transaction_id', 'Transaction'), money('amount', 'Amount'), textCol('reason', 'Reason'), textCol('status', 'Status'), { key: 'requested_at', label: 'Requested', type: 'date' } as Column, { key: 'processed_on', label: 'Processed', type: 'date' } as Column], rows: data.rows, totals: { refund_number: 'Processed', amount: data.totals.processed } };
    }
    if (type === 'payment_methods') {
        const rows = await query<Row>(
            `SELECT p.payment_method AS method, count(*)::int AS payments, sum(p.amount)::float8 AS amount
             FROM billing.payments p JOIN academics.students s ON s.student_id = p.student_id JOIN tenant.organizations o ON o.tenant_id = p.tenant_id
             WHERE p.tenant_id = $1 AND p.status IN ('posted', 'reconciled') AND ${PAID_ON} BETWEEN $2::date AND $3::date AND ${STUDENT_BRANCH} AND ${NOT_ADVANCE}
             GROUP BY 1 ORDER BY amount DESC`, params);
        const list = money2(rows, ['amount']);
        return { title: 'Payment method summary (successful payments)', columns: [textCol('method', 'Method'), { key: 'payments', label: 'Payments', type: 'number' } as Column, money('amount', 'Amount')], rows: list, totals: { method: 'Total', payments: list.reduce((a, r) => a + Number(r.payments), 0), ...sumOf(list, ['amount']) } };
    }
    // profit_loss
    const bysource = await collections(params);
    const [ms, bk, rf] = await Promise.all([membershipRevenue(params), bookingRevenue(params), refundTotal(params)]);
    const payroll = context.isPlatformAdmin || can(context.actorRole, 'payroll.read');
    const cats = await query<{ category: string; amount: number }>(
        `SELECT CASE WHEN e.source = 'payroll' ${payroll ? '' : 'AND false'} THEN 'Staff salaries' ELSE e.category END AS category, sum(e.amount)::float8 AS amount
         FROM billing.expenses e WHERE e.tenant_id = $1 AND NOT e.is_void ${approved} AND e.expense_date BETWEEN $2::date AND $3::date AND ($4::uuid IS NULL OR e.branch_id = $4::uuid)
         GROUP BY 1 ORDER BY amount DESC`, params);
    const lines: Row[] = [];
    let revenue = 0;
    for (const s of ['program', 'tournament_entry', 'event_entry', 'rental', 'welcome_kit', 'other']) {
        const a = bysource[s]?.amount ?? 0;
        if (a) { lines.push({ section: 'Revenue', line: SOURCE_LABEL[s], amount: a }); revenue += a; }
    }
    if (ms.amount) { lines.push({ section: 'Revenue', line: 'Memberships', amount: ms.amount }); revenue += ms.amount; }
    if (bk.amount) { lines.push({ section: 'Revenue', line: 'Facility bookings', amount: bk.amount }); revenue += bk.amount; }
    lines.push({ section: 'Revenue', line: 'Total revenue', amount: r2(revenue) });
    lines.push({ section: 'Revenue', line: 'Less: refunds', amount: -rf.amount });
    const netRevenue = r2(revenue - rf.amount);
    lines.push({ section: 'Revenue', line: 'Net revenue', amount: netRevenue });
    let costs = 0;
    for (const c of cats) { lines.push({ section: 'Expenses', line: c.category, amount: r2(c.amount) }); costs += Number(c.amount); }
    lines.push({ section: 'Expenses', line: 'Total expenses', amount: r2(costs) });
    lines.push({ section: 'Result', line: 'Net income', amount: r2(netRevenue - costs) });
    return { title: `Profit and loss summary (${p.from} to ${p.to}, FY ${fyLabel(financialYearOf(p.from))})`, columns: [textCol('section', 'Section'), textCol('line', 'Line'), money('amount', 'Amount')], rows: lines, totals: null };
}
