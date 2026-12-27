import { NextRequest } from 'next/server';
import { query, withTransaction } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import {
    adjustPayout, cancelOrUndo, currentEffectiveFrom, generatePayroll, listPayouts, listStructures, payPayouts, readMonth, readSalary, salaryHistory, setSalary, staffMembership,
} from '@/lib/finance/payroll';
import { emitNotification } from '@/lib/notifications/service';

/**
 * Staff salary distribution (payroll). Academy admins and Finance only (payroll.read / payroll.write).
 * GET  → ?view=structures                         staff with their current salary (null = not allocated)
 *        ?view=history&membershipId=               salary changes of one staff member
 *        ?view=payroll&month=YYYY-MM                payslips of a month with totals
 * PUT  → { action: 'set_salary', membershipId, payType, baseAmount, allowances?, deductions?, effectiveFrom?, paymentMethod?, notes? }
 *        { action: 'adjust', payoutId, units?, allowances?, deductions?, notes? }
 *        { action: 'pay', payoutIds[] | payoutId, paidOn?, paymentMethod?, reference? }
 *        { action: 'cancel' | 'undo_payment', payoutId }
 * POST → { action: 'generate', month: 'YYYY-MM' }  pending payslips for everyone with a salary that month
 */
export async function GET(req: NextRequest) {
    const context = await authorize(req, 'payroll.read');
    if (context instanceof Response) return context;
    try {
        const p = req.nextUrl.searchParams;
        const view = p.get('view') ?? 'structures';
        if (view === 'structures') return ok(context, await listStructures(context.tenantId));
        if (view === 'history') {
            const m = await staffMembership({ query }, context.tenantId, p.get('membershipId'));
            return ok(context, await salaryHistory(context.tenantId, m.membership_id));
        }
        if (view === 'payroll') return ok(context, await listPayouts(context.tenantId, readMonth(p.get('month'))));
        return problem(context, req, 400, 'Validation Error', 'view must be structures, history or payroll.');
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function POST(req: NextRequest) {
    const context = await authorize(req, 'payroll.write');
    if (context instanceof Response) return context;
    try {
        const body = await req.json();
        if (body?.action !== 'generate') return problem(context, req, 400, 'Validation Error', "action must be 'generate'.");
        const month = readMonth(body.month);
        const generated = await generatePayroll(context.tenantId, context.actorId, month);
        if (generated.created > 0) {
            const label = new Date(`${month.slice(0, 7)}-01T00:00:00Z`).toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });
            await emitNotification({
                tenantId: context.tenantId, module: 'payroll', eventType: 'payroll.generated', title: 'Payroll generated',
                message: `Payroll for ${label} has been generated for ${generated.created} staff member${generated.created === 1 ? '' : 's'}.`,
                entityType: 'payroll', link: '/dashboard/salaries', createdBy: context.actorId,
            });
        }
        return ok(context, generated, 201);
    } catch (err) {
        return fail(err, context, req);
    }
}

/** Formats a salary amount in the academy's currency (INR when unknown). */
async function academyMoney(tenantId: string, amount: number) {
    const [org] = await query<{ currency: string }>(`SELECT currency FROM tenant.organizations WHERE tenant_id = $1`, [tenantId]);
    try {
        return new Intl.NumberFormat('en-IN', { style: 'currency', currency: org?.currency || 'INR' }).format(amount);
    } catch {
        return `${org?.currency ?? 'INR'} ${amount.toLocaleString('en-IN')}`;
    }
}

export async function PUT(req: NextRequest) {
    const context = await authorize(req, 'payroll.write');
    if (context instanceof Response) return context;
    const actor = { id: context.actorId, role: context.actorRole };
    try {
        const body = await req.json();
        switch (body?.action) {
            case 'set_salary': {
                const salary = await readSalary(context.tenantId, body, await currentEffectiveFrom(context.tenantId, body.membershipId));
                return ok(context, await withTransaction(tx => setSalary(tx, context.tenantId, actor, String(body.membershipId ?? ''), salary)));
            }
            case 'adjust':
                return ok(context, await adjustPayout(context.tenantId, actor, body));
            case 'pay': {
                const result = await payPayouts(context.tenantId, actor, body);
                // Each paid staff member is told their salary was credited (their own notification only)
                const ids: unknown[] = Array.isArray(body.payoutIds) ? body.payoutIds : [body.payoutId];
                const rows = await query<{ user_id: string; net: string; month: string }>(
                    `SELECT m.user_id, p.net_amount::text AS net, to_char(p.period_month, 'Mon YYYY') AS month
                     FROM billing.salary_payouts p JOIN tenant.memberships m ON m.membership_id = p.membership_id
                     WHERE p.tenant_id = $1 AND p.payout_id::text = ANY($2::text[]) AND p.status = 'paid'`, [context.tenantId, ids.map(String)]);
                if (rows.length > 0) {
                    await emitNotification({
                        tenantId: context.tenantId, module: 'payroll', eventType: 'payroll.paid', title: 'Salaries paid',
                        message: rows.length === 1
                            ? `A salary for ${rows[0].month} (${await academyMoney(context.tenantId, Number(rows[0].net))}) has been paid.`
                            : `${rows.length} salaries for ${rows[0].month} have been paid.`,
                        entityType: 'payroll', link: '/dashboard/salaries', createdBy: context.actorId,
                    });
                }
                for (const r of rows) {
                    await emitNotification({
                        tenantId: context.tenantId, module: 'fees', eventType: 'salary.paid', title: 'Salary paid',
                        message: `Your salary for ${r.month} (${await academyMoney(context.tenantId, Number(r.net))}) has been paid.`,
                        entityType: 'salary_payout', createdBy: context.actorId, recipientUserIds: [r.user_id],
                    });
                }
                return ok(context, result);
            }
            case 'cancel':
            case 'undo_payment':
                return ok(context, await cancelOrUndo(context.tenantId, actor, body, body.action));
            default:
                return problem(context, req, 400, 'Validation Error', 'action must be set_salary, adjust, pay, cancel or undo_payment.');
        }
    } catch (err) {
        return fail(err, context, req);
    }
}
