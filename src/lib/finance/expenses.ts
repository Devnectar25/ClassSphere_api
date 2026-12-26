import { query } from '@/lib/db/db';
import type { RequestContext } from '@/lib/api/context';
import * as v from '@/lib/api/validate';
import { academyToday } from '@/lib/billing/course-period';
import { writeAudit } from '@/lib/billing/credit-ledger';
import { can } from '@/lib/auth';

/** True when n has at most 2 decimal places (tolerant of float noise: 19.99 * 100 = 1998.9999999999998). */
export const hasTwoDecimals = (n: number) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6;

/** 'YYYY-MM-DD' moved by whole years (29 Feb → 1 Mar in a non-leap year). */
export function shiftYears(date: string, years: number): string {
    const d = new Date(`${date}T00:00:00Z`);
    d.setUTCFullYear(d.getUTCFullYear() + years);
    return d.toISOString().slice(0, 10);
}

/**
 * Expense tracker: what the academy spends, per branch or academy-wide.
 * Branch-restricted users (Branch Managers) only see and record expenses of their own branch.
 * Salary payments create expenses with source 'payroll'; those are changed through payroll, not here.
 */

export const EXPENSE_CATEGORIES = [
    'Rent', 'Utilities', 'Salaries', 'Equipment', 'Maintenance', 'Marketing', 'Travel', 'Supplies', 'Events', 'Software',
    'Taxes & Fees', 'Other',
] as const;

export const PAYMENT_METHODS = ['Cash', 'Bank Transfer', 'UPI', 'Card', 'Cheque', 'Other'] as const;

type Db = { query: <R = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<R[]> };

export interface ExpenseInput {
    category: string; title: string; amount: number; expenseDate: string; paymentMethod: string;
    vendor: string | null; reference: string | null; notes: string | null; branchId: string | null;
}

/** Validates an expense payload (all rules repeated from the UI). */
export async function readExpense(context: RequestContext, body: Record<string, unknown>): Promise<ExpenseInput> {
    // A standard category, or one typed in ("Other"); a typed name matching a standard one is stored under the standard name
    const typed = v.requiredText(body.category, 'Category', { min: 2, max: 60 }) as string;
    const category = EXPENSE_CATEGORIES.find(c => c.toLowerCase() === typed.toLowerCase()) ?? typed;
    const title = v.requiredText(body.title, 'Description', { min: 2, max: 160 });
    const amount = v.num(body.amount, 'Amount', { min: 0.01, max: 99_999_999 }) as number;
    if (!hasTwoDecimals(amount)) v.invalid('Amount can have at most 2 decimal places.');
    const expenseDate = v.date(body.expenseDate, 'Expense date') as string;
    const today = await academyToday({ query }, context.tenantId);
    if (expenseDate > today) v.invalid('Expense date cannot be in the future.');
    if (expenseDate < shiftYears(today, -5)) v.invalid('Expense date cannot be more than 5 years ago.');
    const paymentMethod = v.requiredText(body.paymentMethod ?? 'Cash', 'Payment method', { max: 30 });
    if (!(PAYMENT_METHODS as readonly string[]).includes(paymentMethod)) v.invalid(`Payment method must be one of: ${PAYMENT_METHODS.join(', ')}.`);
    const vendor = v.text(body.vendor, 'Paid to', { max: 120, optional: true });
    const reference = v.text(body.reference, 'Reference', { max: 80, optional: true });
    const notes = v.text(body.notes, 'Notes', { max: 1000, optional: true });
    // Branch Managers always record for their own branch
    let branchId = context.restrictedBranchId ?? (v.uuid(body.branchId, 'Branch', { optional: true }) as string | null);
    if (branchId) {
        const [b] = await query(`SELECT 1 FROM tenant.branches WHERE tenant_id = $1 AND branch_id = $2`, [context.tenantId, branchId]);
        if (!b) v.invalid('Branch not found.');
    } else branchId = null;
    return { category, title, amount, expenseDate, paymentMethod, vendor, reference, notes, branchId };
}

export async function insertExpense(db: Db, tenantId: string, actorId: string, e: ExpenseInput, source: 'manual' | 'payroll' = 'manual') {
    const [row] = await db.query<{ expense_id: string }>(
        `INSERT INTO billing.expenses (tenant_id, branch_id, category, title, amount, expense_date, payment_method, vendor, reference, notes, source, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING expense_id`,
        [tenantId, e.branchId, e.category, e.title, e.amount, e.expenseDate, e.paymentMethod, e.vendor, e.reference, e.notes, source, actorId]);
    await writeAudit(db, { tenantId, actorId, action: 'expense.created', entityType: 'expense', entityId: row.expense_id, details: { ...e, source } });
    return row.expense_id;
}

/** An expense the user may change: of the academy and, for branch users, of their branch. */
export async function expenseInScope(context: RequestContext, expenseId: unknown) {
    const id = v.uuid(expenseId, 'Expense') as string;
    const [row] = await query<{ expense_id: string; branch_id: string | null; source: string; is_void: boolean; amount: string; title: string }>(
        `SELECT expense_id, branch_id, source, is_void, amount::text, title FROM billing.expenses WHERE tenant_id = $1 AND expense_id = $2`,
        [context.tenantId, id]);
    if (!row || (context.restrictedBranchId && row.branch_id !== context.restrictedBranchId)
        || (row.source === 'payroll' && !can(context.actorRole, 'payroll.read'))) {
        throw Object.assign(new Error('Expense not found.'), { code: 'P0002' });
    }
    return row;
}

/** Adds the months with no spending (total 0) between the first and last month of the range, so the chart has no gaps. */
function fillMonths(rows: { month: string; total: number }[], from: string | null, to: string | null) {
    const last = to?.slice(0, 7) ?? rows[rows.length - 1]?.month;
    const months = (k: string) => Number(k.slice(0, 4)) * 12 + Number(k.slice(5, 7));
    // A very long range (e.g. a custom 'from' years back) starts at the first month with spending instead
    let first = from?.slice(0, 7) ?? rows[0]?.month;
    if (first && last && months(last) - months(first) > 60) first = rows[0]?.month ?? last;
    if (!first || !last || first > last) return rows;
    const totals = new Map(rows.map(r => [r.month, r.total]));
    const out: { month: string; total: number }[] = [];
    let [y, m] = first.split('-').map(Number);
    while (out.length < 120) {
        const key = `${y}-${String(m).padStart(2, '0')}`;
        out.push({ month: key, total: totals.get(key) ?? 0 });
        if (key >= last) break;
        if (++m > 12) { m = 1; y++; }
    }
    return out;
}

export interface ExpenseFilters { from: string | null; to: string | null; category: string | null; branchId: string | null; includeVoid: boolean; search: string | null }

export async function listExpenses(context: RequestContext, f: ExpenseFilters) {
    const branch = context.restrictedBranchId ?? f.branchId;
    // Salary payments reveal individual pay: only payroll users (admins, Finance) see them
    const seesPayroll = can(context.actorRole, 'payroll.read');
    // Search is literal: % and _ are matched as characters, not wildcards
    const search = f.search ? f.search.replace(/[\\%_]/g, ch => `\\${ch}`) : null;
    // $1–$5 are shared by the list, the charts and the period cards; $6–$8 (dates, voided) only by the list and charts
    const scope = `e.tenant_id = $1 AND ($2::uuid IS NULL OR e.branch_id = $2::uuid) AND ($3::text IS NULL OR e.category = $3)
        AND ($4::text IS NULL OR e.title ILIKE '%' || $4 || '%' OR e.vendor ILIKE '%' || $4 || '%' OR e.reference ILIKE '%' || $4 || '%')
        AND ($5 OR e.source <> 'payroll')`;
    const scopeParams = [context.tenantId, branch, f.category, search, seesPayroll];
    const where = `${scope} AND ($6::date IS NULL OR e.expense_date >= $6::date) AND ($7::date IS NULL OR e.expense_date <= $7::date)
        AND ($8 OR NOT e.is_void)`;
    const params = [...scopeParams, f.from, f.to, f.includeVoid];
    const rows = await query<Record<string, unknown>>(
        `SELECT e.expense_id AS "expenseId", e.branch_id AS "branchId", b.name AS "branchName", e.category, e.title, e.amount::float AS amount,
                e.expense_date::text AS "expenseDate", e.payment_method AS "paymentMethod", e.vendor, e.reference, e.notes, e.source,
                e.is_void AS "isVoid", e.void_reason AS "voidReason", u.full_name AS "createdByName", e.created_at AS "createdAt"
         FROM billing.expenses e
         LEFT JOIN tenant.branches b ON b.branch_id = e.branch_id
         LEFT JOIN identity_app.users u ON u.user_id = e.created_by
         WHERE ${where}
         ORDER BY e.expense_date DESC, e.created_at DESC LIMIT 1000`, params);
    const byCategory = await query<{ category: string; total: number; count: number }>(
        `SELECT e.category, SUM(e.amount)::float AS total, COUNT(*)::int AS count FROM billing.expenses e
         WHERE ${where} AND NOT e.is_void GROUP BY e.category ORDER BY total DESC`, params);
    const byMonth = await query<{ month: string; total: number }>(
        `SELECT to_char(date_trunc('month', e.expense_date), 'YYYY-MM') AS month, SUM(e.amount)::float AS total FROM billing.expenses e
         WHERE ${where} AND NOT e.is_void GROUP BY 1 ORDER BY 1`, params);
    const today = await academyToday({ query }, context.tenantId);
    // Period cards follow every filter except the date range (they are fixed periods) and "show voided"
    const [totals] = await query<{ this_month: number; last_month: number; this_year: number }>(
        `SELECT COALESCE(SUM(e.amount) FILTER (WHERE date_trunc('month', e.expense_date) = date_trunc('month', $6::date)), 0)::float AS this_month,
                COALESCE(SUM(e.amount) FILTER (WHERE date_trunc('month', e.expense_date) = date_trunc('month', $6::date) - INTERVAL '1 month'), 0)::float AS last_month,
                COALESCE(SUM(e.amount) FILTER (WHERE date_trunc('year', e.expense_date) = date_trunc('year', $6::date)), 0)::float AS this_year
         FROM billing.expenses e WHERE ${scope} AND NOT e.is_void`,
        [...scopeParams, today]);
    // Typed categories already in use, so they can be filtered on and picked again
    const custom = await query<{ category: string }>(
        `SELECT DISTINCT category FROM billing.expenses WHERE tenant_id = $1 AND NOT is_void AND NOT (category = ANY($2::text[])) ORDER BY category`, [context.tenantId, [...EXPENSE_CATEGORIES]]);
    const filteredTotal = byCategory.reduce((sum, c) => sum + Number(c.total), 0);
    return {
        expenses: rows,
        summary: { total: Math.round(filteredTotal * 100) / 100, count: byCategory.reduce((n, c) => n + c.count, 0), byCategory, byMonth: fillMonths(byMonth, f.from, f.to ?? (f.from ? today : null)),
            thisMonth: totals.this_month, lastMonth: totals.last_month, thisYear: totals.this_year },
        categories: [...EXPENSE_CATEGORIES, ...custom.map(c => c.category)], paymentMethods: PAYMENT_METHODS,
    };
}
