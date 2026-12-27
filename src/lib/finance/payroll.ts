import { query, withTransaction } from '@/lib/db/db';
import * as v from '@/lib/api/validate';
import { academyToday } from '@/lib/billing/course-period';
import { writeAudit, type Queryable } from '@/lib/billing/credit-ledger';
import { hasTwoDecimals, insertExpense, PAYMENT_METHODS, shiftYears } from '@/lib/finance/expenses';
import type { UserRole } from '@/lib/auth';

/**
 * Staff salaries (payroll).
 *
 * Salary structure: one current row per staff membership (tenant.staff_salaries, is_current); a change closes the old
 * row and adds a new one, so history is kept. Pay types: monthly (fixed), hourly / per_session (rate × units entered
 * on the payslip). Allowances and deductions are named amounts added to / taken from the gross.
 *
 * Payroll for a month: "generate" creates one pending payslip per staff member with a salary in effect that month;
 * a pending payslip can be adjusted, cancelled or paid. Paying records it as an expense (category Salaries) so the
 * expense tracker includes payroll; undoing a payment voids that expense.
 */

export const PAY_TYPES = ['monthly', 'hourly', 'per_session'] as const;
type Line = { name: string; amount: number };

const money = (value: unknown, label: string, opts: { min?: number; optional?: boolean } = {}) => {
    const n = v.num(value, label, { min: opts.min ?? 0, max: 99_999_999, optional: opts.optional });
    if (n !== null && !hasTwoDecimals(n)) v.invalid(`${label} can have at most 2 decimal places.`);
    return n;
};

/** [{ name, amount }] — names 1–60 chars, amounts > 0, at most 20 lines. */
function readLines(value: unknown, label: string): Line[] {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) v.invalid(`${label} must be a list.`);
    if (value.length > 20) v.invalid(`At most 20 ${label.toLowerCase()}s.`);
    return value.map((raw, i) => {
        const item = (raw ?? {}) as Record<string, unknown>;
        return { name: v.requiredText(item.name, `${label} ${i + 1} name`, { max: 60 }), amount: money(item.amount, `${label} ${i + 1} amount`, { min: 0.01 }) as number };
    });
}

const sum = (lines: Line[]) => Math.round(lines.reduce((s, l) => s + l.amount, 0) * 100) / 100;

export interface SalaryInput {
    payType: typeof PAY_TYPES[number]; baseAmount: number; allowances: Line[]; deductions: Line[];
    effectiveFrom: string; paymentMethod: string; notes: string | null;
}

/**
 * Validates a salary structure payload. `keepEffectiveFrom` is the current salary's effective date: it stays valid
 * however old it is, so an old salary can still be corrected (or saved unchanged) with its own date.
 */
export async function readSalary(tenantId: string, body: Record<string, unknown>, keepEffectiveFrom: string | null = null): Promise<SalaryInput> {
    const payType = (body.payType ?? 'monthly') as SalaryInput['payType'];
    if (!PAY_TYPES.includes(payType)) v.invalid('Pay type must be monthly, hourly or per_session.');
    const baseAmount = money(body.baseAmount, payType === 'monthly' ? 'Monthly salary' : payType === 'hourly' ? 'Hourly rate' : 'Rate per session', { min: 0.01 }) as number;
    const allowances = readLines(body.allowances, 'Allowance');
    const deductions = readLines(body.deductions, 'Deduction');
    if (payType === 'monthly' && sum(deductions) > baseAmount + sum(allowances)) v.invalid('Deductions cannot be more than the salary plus allowances.');
    const today = await academyToday({ query }, tenantId);
    const effectiveFrom = (v.date(body.effectiveFrom, 'Effective from', { optional: true }) ?? today) as string;
    if (effectiveFrom < shiftYears(today, -2) && effectiveFrom !== keepEffectiveFrom) v.invalid('Effective from cannot be more than 2 years ago.');
    if (effectiveFrom > shiftYears(today, 1)) v.invalid('Effective from cannot be more than a year ahead.');
    const paymentMethod = v.requiredText(body.paymentMethod ?? 'Bank Transfer', 'Payment method', { max: 30 });
    if (!(PAYMENT_METHODS as readonly string[]).includes(paymentMethod)) v.invalid(`Payment method must be one of: ${PAYMENT_METHODS.join(', ')}.`);
    const notes = v.text(body.notes, 'Notes', { max: 500, optional: true });
    return { payType, baseAmount, allowances, deductions, effectiveFrom, paymentMethod, notes };
}

/** Effective date of a staff member's current salary, or null (no salary, or not a valid id: setSalary reports that). */
export async function currentEffectiveFrom(tenantId: string, membershipId: unknown): Promise<string | null> {
    const id = String(membershipId ?? '');
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return null;
    const [row] = await query<{ d: string }>(
        `SELECT effective_from::text AS d FROM tenant.staff_salaries WHERE tenant_id = $1 AND membership_id = $2 AND is_current`, [tenantId, id]);
    return row?.d ?? null;
}

/** Membership of a staff member of this academy (not a parent); throws 404 otherwise. */
export async function staffMembership(db: Queryable, tenantId: string, membershipId: unknown) {
    const id = v.uuid(membershipId, 'Staff member') as string;
    const [m] = await db.query<{ membership_id: string; user_id: string; branch_id: string | null; full_name: string; role: string }>(
        `SELECT m.membership_id, m.user_id, m.branch_id, u.full_name, m.role FROM tenant.memberships m JOIN identity_app.users u ON u.user_id = m.user_id
         WHERE m.tenant_id = $1 AND m.membership_id = $2 AND m.role <> 'Guardian'`, [tenantId, id]);
    if (!m) throw Object.assign(new Error('Staff member not found.'), { code: 'P0002' });
    return m;
}

/** Who is changing payroll: Finance may not change or pay their own salary, nor the academy admins'. */
export interface PayrollActor { id: string; role: UserRole }

export function assertMayManage(actor: PayrollActor, target: { user_id: string; role: string; full_name: string }) {
    if (actor.role === 'TenantAdmin') return;
    if (target.user_id === actor.id) {
        throw Object.assign(new Error('You cannot change or pay your own salary. Ask an academy admin.'), { code: '42501' });
    }
    if (target.role === 'TenantAdmin') {
        throw Object.assign(new Error(`Only an academy admin can change or pay ${target.full_name}'s salary.`), { code: '42501' });
    }
}

const sameLines = (a: Line[], b: Line[]) => JSON.stringify(a.map(l => [l.name, Number(l.amount)])) === JSON.stringify(b.map(l => [l.name, Number(l.amount)]));

/** Saves a new current salary structure for a staff member (the previous one is kept as history). Saving it unchanged adds nothing. */
export async function setSalary(db: Queryable, tenantId: string, actor: PayrollActor, membershipId: string, s: SalaryInput) {
    const actorId = actor.id;
    const m = await staffMembership(db, tenantId, membershipId);
    assertMayManage(actor, m);
    const [cur] = await db.query<{ salary_id: string; pay_type: string; base_amount: string; allowances: Line[]; deductions: Line[]; effective_from: string; payment_method: string; notes: string | null }>(
        `SELECT salary_id, pay_type, base_amount::text, allowances, deductions, effective_from::text, payment_method, notes
         FROM tenant.staff_salaries WHERE tenant_id = $1 AND membership_id = $2 AND is_current`, [tenantId, m.membership_id]);
    if (cur && cur.pay_type === s.payType && Number(cur.base_amount) === s.baseAmount && sameLines(cur.allowances, s.allowances)
        && sameLines(cur.deductions, s.deductions) && cur.effective_from === s.effectiveFrom && cur.payment_method === s.paymentMethod
        && (cur.notes ?? null) === s.notes) {
        return { salaryId: cur.salary_id, unchanged: true };
    }
    await db.query(`UPDATE tenant.staff_salaries SET is_current = FALSE WHERE tenant_id = $1 AND membership_id = $2 AND is_current`, [tenantId, m.membership_id]);
    const [row] = await db.query<{ salary_id: string }>(
        `INSERT INTO tenant.staff_salaries (tenant_id, membership_id, pay_type, base_amount, allowances, deductions, effective_from, payment_method, notes, created_by)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9, $10) RETURNING salary_id`,
        [tenantId, m.membership_id, s.payType, s.baseAmount, JSON.stringify(s.allowances), JSON.stringify(s.deductions), s.effectiveFrom, s.paymentMethod, s.notes, actorId]);
    await writeAudit(db, { tenantId, actorId, action: 'salary.set', entityType: 'membership', entityId: m.membership_id, details: { ...s, staff: m.full_name } });
    return { salaryId: row.salary_id, unchanged: false };
}

/** Staff of the academy with their current salary (null when none is allocated yet). */
export async function listStructures(tenantId: string) {
    return query<Record<string, unknown>>(
        `SELECT m.membership_id AS "membershipId", m.user_id AS "userId", u.full_name AS "fullName", u.email, m.role, m.title, m.is_active AS "isActive",
                m.branch_id AS "branchId", b.name AS "branchName",
                CASE WHEN s.salary_id IS NULL THEN NULL ELSE jsonb_build_object(
                    'salaryId', s.salary_id, 'payType', s.pay_type, 'baseAmount', s.base_amount::float, 'allowances', s.allowances,
                    'deductions', s.deductions, 'effectiveFrom', s.effective_from::text, 'paymentMethod', s.payment_method, 'notes', s.notes) END AS salary
         FROM tenant.memberships m
         JOIN identity_app.users u ON u.user_id = m.user_id
         LEFT JOIN tenant.branches b ON b.branch_id = m.branch_id
         LEFT JOIN tenant.staff_salaries s ON s.membership_id = m.membership_id AND s.is_current
         WHERE m.tenant_id = $1 AND m.role <> 'Guardian'
         ORDER BY m.is_active DESC, u.full_name`, [tenantId]);
}

export async function salaryHistory(tenantId: string, membershipId: string) {
    return query<Record<string, unknown>>(
        `SELECT salary_id AS "salaryId", pay_type AS "payType", base_amount::float AS "baseAmount", allowances, deductions,
                effective_from::text AS "effectiveFrom", payment_method AS "paymentMethod", notes, is_current AS "isCurrent", created_at AS "createdAt"
         FROM tenant.staff_salaries WHERE tenant_id = $1 AND membership_id = $2 ORDER BY created_at DESC`, [tenantId, membershipId]);
}

/** "2026-12" → "2026-12-01"; validates the month. */
export function readMonth(value: unknown): string {
    const s = String(value ?? '').trim();
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(s)) v.invalid('Month must be YYYY-MM.');
    return `${s}-01`;
}

/** Amounts of a payslip from its structure: monthly = base; hourly / per session = base × units. */
function payslipAmounts(payType: string, base: number, units: number | null, allowances: Line[], deductions: Line[]) {
    const gross = payType === 'monthly' ? base : Math.round(base * (units ?? 0) * 100) / 100;
    const net = Math.round((gross + sum(allowances) - sum(deductions)) * 100) / 100;
    return { gross, net: Math.max(net, 0) };
}

/**
 * Creates pending payslips for every active staff member with a salary in effect in that month (existing ones are kept).
 * The salary used is the one in effect at the end of that month, so a past month keeps the salary of the time.
 */
export async function generatePayroll(tenantId: string, actorId: string, month: string) {
    const today = await academyToday({ query }, tenantId);
    if (month > `${today.slice(0, 7)}-01`) v.invalid('Payroll can only be generated for the current or a past month.');
    return withTransaction(async tx => {
        const staff = await tx.query<{ membership_id: string; branch_id: string | null; salary_id: string; pay_type: string; base_amount: string; allowances: Line[]; deductions: Line[] }>(
            `SELECT DISTINCT ON (m.membership_id) m.membership_id, m.branch_id, s.salary_id, s.pay_type, s.base_amount::text, s.allowances, s.deductions
             FROM tenant.memberships m JOIN tenant.staff_salaries s ON s.tenant_id = m.tenant_id AND s.membership_id = m.membership_id
             WHERE m.tenant_id = $1 AND m.is_active AND m.role <> 'Guardian'
               AND s.effective_from <= ($2::date + INTERVAL '1 month' - INTERVAL '1 day')::date
               AND NOT EXISTS (SELECT 1 FROM tenant.staff_salaries later
                               WHERE later.membership_id = s.membership_id AND later.created_at > s.created_at AND later.effective_from <= s.effective_from)
               AND NOT EXISTS (SELECT 1 FROM billing.salary_payouts p WHERE p.membership_id = m.membership_id AND p.period_month = $2::date AND p.status <> 'cancelled')
             ORDER BY m.membership_id, s.effective_from DESC, s.created_at DESC`,
            [tenantId, month]);
        for (const s of staff) {
            const { gross, net } = payslipAmounts(s.pay_type, Number(s.base_amount), null, s.allowances, s.deductions);
            await tx.query(
                `INSERT INTO billing.salary_payouts (tenant_id, membership_id, salary_id, branch_id, period_month, gross_amount, allowances, deductions, net_amount, created_by)
                 VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10)`,
                [tenantId, s.membership_id, s.salary_id, s.branch_id, month, gross, JSON.stringify(s.allowances), JSON.stringify(s.deductions), net, actorId]);
        }
        await writeAudit(tx, { tenantId, actorId, action: 'payroll.generated', entityType: 'payroll', entityId: month, details: { month, created: staff.length } });
        return { created: staff.length };
    });
}

export async function listPayouts(tenantId: string, month: string) {
    const rows = await query<Record<string, unknown>>(
        `SELECT p.payout_id AS "payoutId", p.membership_id AS "membershipId", m.user_id AS "userId", u.full_name AS "fullName", m.role, m.title, b.name AS "branchName",
                s.pay_type AS "payType", s.base_amount::float AS "baseAmount", p.units::float AS units, p.gross_amount::float AS "grossAmount",
                p.allowances, p.deductions, p.net_amount::float AS "netAmount", p.status, p.paid_on::text AS "paidOn",
                COALESCE(p.payment_method, s.payment_method) AS "paymentMethod", p.reference, p.notes, p.expense_id AS "expenseId",
                to_char(p.period_month, 'YYYY-MM') AS month
         FROM billing.salary_payouts p
         JOIN tenant.memberships m ON m.membership_id = p.membership_id
         JOIN identity_app.users u ON u.user_id = m.user_id
         LEFT JOIN tenant.branches b ON b.branch_id = p.branch_id
         LEFT JOIN tenant.staff_salaries s ON s.salary_id = p.salary_id
         WHERE p.tenant_id = $1 AND p.period_month = $2::date AND p.status <> 'cancelled'
         ORDER BY u.full_name`, [tenantId, month]);
    const total = (status?: string) => Math.round(rows.filter(r => !status || r.status === status).reduce((s, r) => s + Number(r.netAmount), 0) * 100) / 100;
    return { month: month.slice(0, 7), payouts: rows, summary: { count: rows.length, totalNet: total(), paid: total('paid'), pending: total('pending') } };
}

async function payoutRow(tx: Queryable, tenantId: string, payoutId: unknown) {
    const id = v.uuid(payoutId, 'Payslip') as string;
    const [p] = await tx.query<{ payout_id: string; membership_id: string; branch_id: string | null; status: string; period_month: string; pay_type: string | null;
        base_amount: string | null; units: string | null; allowances: Line[]; deductions: Line[]; net_amount: string; expense_id: string | null; full_name: string; user_id: string; role: string }>(
        `SELECT p.payout_id, p.membership_id, p.branch_id, p.status, p.period_month::text, s.pay_type, s.base_amount::text, p.units::text,
                p.allowances, p.deductions, p.net_amount::text, p.expense_id, u.full_name, m.user_id, m.role
         FROM billing.salary_payouts p
         JOIN tenant.memberships m ON m.membership_id = p.membership_id JOIN identity_app.users u ON u.user_id = m.user_id
         LEFT JOIN tenant.staff_salaries s ON s.salary_id = p.salary_id
         WHERE p.tenant_id = $1 AND p.payout_id = $2 FOR UPDATE OF p`, [tenantId, id]);
    if (!p) throw Object.assign(new Error('Payslip not found.'), { code: 'P0002' });
    return p;
}

/** Changes a pending payslip: units (hourly / per session), allowances, deductions, notes. */
export async function adjustPayout(tenantId: string, actor: PayrollActor, body: Record<string, unknown>) {
    const actorId = actor.id;
    return withTransaction(async tx => {
        const p = await payoutRow(tx, tenantId, body.payoutId);
        assertMayManage(actor, p);
        if (p.status !== 'pending') v.invalid('Only a pending payslip can be changed.');
        const units = p.pay_type === 'monthly' ? null
            : (v.num(body.units ?? p.units, p.pay_type === 'hourly' ? 'Hours' : 'Sessions', { min: 0, max: 1000, optional: true }));
        if (units !== null && !hasTwoDecimals(units)) v.invalid('Units can have at most 2 decimal places.');
        const allowances = body.allowances === undefined ? p.allowances : readLines(body.allowances, 'Allowance');
        const deductions = body.deductions === undefined ? p.deductions : readLines(body.deductions, 'Deduction');
        const { gross, net } = payslipAmounts(p.pay_type ?? 'monthly', Number(p.base_amount ?? 0), units, allowances, deductions);
        if (gross + sum(allowances) - sum(deductions) < 0) {
            v.invalid(p.pay_type && p.pay_type !== 'monthly'
                ? `Deductions (${sum(deductions)}) are more than the pay for these ${p.pay_type === 'hourly' ? 'hours' : 'sessions'} plus allowances (${Math.round((gross + sum(allowances)) * 100) / 100}). Enter the ${p.pay_type === 'hourly' ? 'hours' : 'sessions'} worked or reduce the deductions.`
                : 'Deductions cannot be more than the gross pay plus allowances.');
        }
        const notes = body.notes === undefined ? undefined : v.text(body.notes, 'Notes', { max: 500, optional: true });
        await tx.query(
            `UPDATE billing.salary_payouts SET units = $2, allowances = $3::jsonb, deductions = $4::jsonb, gross_amount = $5, net_amount = $6,
                    notes = CASE WHEN $7 THEN $8 ELSE notes END, updated_at = clock_timestamp() WHERE payout_id = $1`,
            [p.payout_id, units, JSON.stringify(allowances), JSON.stringify(deductions), gross, net, notes !== undefined, notes ?? null]);
        await writeAudit(tx, { tenantId, actorId, action: 'payroll.adjusted', entityType: 'salary_payout', entityId: p.payout_id, details: { units, allowances, deductions, gross, net } });
        return { payoutId: p.payout_id, grossAmount: gross, netAmount: net };
    });
}

/** Pays pending payslips: marks them paid and records each as a Salaries expense. */
export async function payPayouts(tenantId: string, actor: PayrollActor, body: Record<string, unknown>) {
    const actorId = actor.id;
    const ids = Array.isArray(body.payoutIds) ? body.payoutIds : [body.payoutId];
    if (ids.length === 0 || ids.length > 500) v.invalid('Choose 1–500 payslips to pay.');
    const today = await academyToday({ query }, tenantId);
    const paidOn = (v.date(body.paidOn, 'Paid on', { optional: true }) ?? today) as string;
    if (paidOn > today) v.invalid('Paid on cannot be in the future.');
    const method = v.requiredText(body.paymentMethod ?? 'Bank Transfer', 'Payment method', { max: 30 });
    if (!(PAYMENT_METHODS as readonly string[]).includes(method)) v.invalid(`Payment method must be one of: ${PAYMENT_METHODS.join(', ')}.`);
    const reference = v.text(body.reference, 'Reference', { max: 80, optional: true });
    return withTransaction(async tx => {
        const paid: string[] = [];
        for (const raw of ids) {
            const p = await payoutRow(tx, tenantId, raw);
            assertMayManage(actor, p);
            if (p.status !== 'pending') v.invalid(`${p.full_name}'s payslip is already ${p.status}.`);
            if (p.pay_type && p.pay_type !== 'monthly' && !(Number(p.units) > 0)) v.invalid(`Enter the ${p.pay_type === 'hourly' ? 'hours' : 'sessions'} for ${p.full_name} before paying.`);
            if (!(Number(p.net_amount) > 0)) v.invalid(`${p.full_name}'s net pay is 0, so there is nothing to pay. Adjust the payslip or cancel it.`);
            if (paidOn < p.period_month) v.invalid(`${p.full_name}: paid on cannot be before the payroll month.`);
            const label = new Date(`${p.period_month}T00:00:00Z`).toLocaleDateString('en-IN', { month: 'short', year: 'numeric', timeZone: 'UTC' });
            const expenseId = await insertExpense(tx, tenantId, actorId, {
                category: 'Salaries', title: `Salary – ${p.full_name} – ${label}`, amount: Number(p.net_amount), expenseDate: paidOn,
                paymentMethod: method, vendor: p.full_name, reference, notes: null, branchId: p.branch_id,
            }, 'payroll');
            await tx.query(
                `UPDATE billing.salary_payouts SET status = 'paid', paid_on = $2, payment_method = $3, reference = $4, expense_id = $5, updated_at = clock_timestamp()
                 WHERE payout_id = $1`, [p.payout_id, paidOn, method, reference, expenseId]);
            await writeAudit(tx, { tenantId, actorId, action: 'payroll.paid', entityType: 'salary_payout', entityId: p.payout_id, details: { net: Number(p.net_amount), paidOn, method } });
            paid.push(p.payout_id);
        }
        return { paid: paid.length };
    });
}

/** Cancels a pending payslip, or undoes a payment (its expense is voided and the payslip is pending again). */
export async function cancelOrUndo(tenantId: string, actor: PayrollActor, body: Record<string, unknown>, action: 'cancel' | 'undo_payment') {
    const actorId = actor.id;
    return withTransaction(async tx => {
        const p = await payoutRow(tx, tenantId, body.payoutId);
        assertMayManage(actor, p);
        if (action === 'cancel') {
            if (p.status !== 'pending') v.invalid('Only a pending payslip can be cancelled. Undo the payment first.');
            await tx.query(`UPDATE billing.salary_payouts SET status = 'cancelled', updated_at = clock_timestamp() WHERE payout_id = $1`, [p.payout_id]);
        } else {
            if (p.status !== 'paid') v.invalid('Only a paid payslip can be undone.');
            if (p.expense_id) {
                await tx.query(`UPDATE billing.expenses SET is_void = TRUE, void_reason = 'Salary payment undone', updated_at = clock_timestamp() WHERE expense_id = $1`, [p.expense_id]);
            }
            await tx.query(`UPDATE billing.salary_payouts SET status = 'pending', paid_on = NULL, reference = NULL, expense_id = NULL, updated_at = clock_timestamp() WHERE payout_id = $1`, [p.payout_id]);
        }
        await writeAudit(tx, { tenantId, actorId, action: `payroll.${action}`, entityType: 'salary_payout', entityId: p.payout_id, details: {} });
        return { payoutId: p.payout_id, status: action === 'cancel' ? 'cancelled' : 'pending' };
    });
}
