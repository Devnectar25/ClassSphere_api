import { NextRequest } from 'next/server';
import { query, withTransaction } from '@/lib/db/db';
import { financeSchema } from '@/lib/finance/schema';
import { emitNotification } from '@/lib/notifications/service';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import * as v from '@/lib/api/validate';
import { writeAudit } from '@/lib/billing/credit-ledger';
import { notifyExpense } from '@/lib/notifications/activity';
import { expenseInScope, insertExpense, listExpenses, readExpense } from '@/lib/finance/expenses';

/**
 * Expense tracker.
 * GET    → ?from=&to=&category=&branchId=&search=&includeVoid=true  { expenses[], summary, categories, paymentMethods }
 * POST   → { category, title, amount, expenseDate, paymentMethod?, vendor?, reference?, notes?, branchId? }
 * PUT    → { expenseId, ...same fields }                       (salary expenses are changed through payroll)
 * DELETE → ?expenseId=&reason=                                 voids the expense (kept for the audit trail)
 *          ?expenseId=&permanent=true                         deletes a manual expense (a copy stays in the audit log)
 * Branch Managers only see and record their own branch's expenses.
 */
export async function GET(req: NextRequest) {
    const context = await authorize(req, 'expenses.read');
    if (context instanceof Response) return context;
    try {
        const p = req.nextUrl.searchParams;
        const category = p.get('category');
        if (category && category.length > 60) return problem(context, req, 400, 'Validation Error', 'Unknown category.');
        const from = v.date(p.get('from'), 'From', { optional: true });
        const to = v.date(p.get('to'), 'To', { optional: true });
        if (from && to && to < from) return problem(context, req, 400, 'Validation Error', 'To date must be on or after the from date.');
        const branch = p.get('branchId');
        return ok(context, await listExpenses(context, {
            from, to, category: category && category !== 'all' ? category : null,
            branchId: branch && branch !== 'all' ? (v.uuid(branch, 'Branch') as string) : null,
            includeVoid: p.get('includeVoid') === 'true', search: v.text(p.get('search'), 'Search', { max: 80, optional: true }),
        }));
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function POST(req: NextRequest) {
    const context = await authorize(req, 'expenses.write');
    if (context instanceof Response) return context;
    try {
        const body = await req.json();
        const e = await readExpense(context, body);
        // The same expense twice (same branch, date, amount and description) is refused unless the user confirms it
        if (body.allowDuplicate !== true) {
            const [twin] = await query(
                `SELECT 1 FROM billing.expenses WHERE tenant_id = $1 AND branch_id IS NOT DISTINCT FROM $2::uuid AND expense_date = $3::date
                   AND amount = $4 AND lower(btrim(title)) = lower(btrim($5)) AND NOT is_void LIMIT 1`,
                [context.tenantId, e.branchId, e.expenseDate, e.amount, e.title]);
            if (twin) return problem(context, req, 409, 'Possible Duplicate', 'An expense with the same description, amount and date is already recorded. Save it again only if it is a separate expense.');
        }
        // An academy admin's expense counts at once; anyone else's waits for an admin or Finance to approve it
        const approval = context.isPlatformAdmin || context.actorRole === 'TenantAdmin' ? 'approved' : 'pending';
        const expenseId = await withTransaction(tx => insertExpense(tx, context.tenantId, context.actorId, e, 'manual', approval));
        await notifyExpense(context, expenseId, 'added');
        if (approval === 'pending' && (await financeSchema()).expenseApproval) {
            await emitNotification({
                tenantId: context.tenantId, branchId: e.branchId, module: 'expenses', eventType: 'expense.pending_approval', priority: 'high',
                title: 'Expense awaiting approval', message: `${e.title}: ${e.amount.toFixed(2)} needs approval.`,
                entityType: 'expense', entityId: expenseId, link: '/dashboard/finance?tab=approvals', createdBy: context.actorId, excludeActor: true,
            });
        }
        return ok(context, { expenseId, approvalStatus: (await financeSchema()).expenseApproval ? approval : 'approved' }, 201);
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function PUT(req: NextRequest) {
    const context = await authorize(req, 'expenses.write');
    if (context instanceof Response) return context;
    try {
        const body = await req.json();
        const current = await expenseInScope(context, body.expenseId);
        if (current.source === 'payroll') return problem(context, req, 409, 'Conflict', 'Salary payments are changed in Staff Salaries (undo the payment there).');
        if (current.is_void) return problem(context, req, 409, 'Conflict', 'A voided expense cannot be changed.');
        const e = await readExpense(context, body);
        const withApproval = (await financeSchema()).expenseApproval;
        // An edit by anyone but an academy admin needs approval again, so an approved amount cannot be changed unseen
        const approval = context.isPlatformAdmin || context.actorRole === 'TenantAdmin' ? 'approved' : 'pending';
        await withTransaction(async tx => {
            await tx.query(
                `UPDATE billing.expenses SET branch_id = $2, category = $3, title = $4, amount = $5, expense_date = $6, payment_method = $7,
                        vendor = $8, reference = $9, notes = $10, updated_at = clock_timestamp() WHERE expense_id = $1`,
                [current.expense_id, e.branchId, e.category, e.title, e.amount, e.expenseDate, e.paymentMethod, e.vendor, e.reference, e.notes]);
            if (withApproval) {
                await tx.query(
                    `UPDATE billing.expenses SET attachment_url = $2, approval_status = $3::varchar, rejection_reason = NULL,
                            approved_by = CASE WHEN $3::varchar = 'approved' THEN $4::uuid END, approved_at = CASE WHEN $3::varchar = 'approved' THEN clock_timestamp() END
                     WHERE expense_id = $1`, [current.expense_id, e.attachmentUrl, approval, context.actorId]);
            }
            await writeAudit(tx, { tenantId: context.tenantId, actorId: context.actorId, action: 'expense.updated', entityType: 'expense', entityId: current.expense_id, details: e });
        });
        await notifyExpense(context, current.expense_id, 'updated');
        return ok(context, { expenseId: current.expense_id });
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function DELETE(req: NextRequest) {
    const context = await authorize(req, 'expenses.write');
    if (context instanceof Response) return context;
    try {
        const current = await expenseInScope(context, req.nextUrl.searchParams.get('expenseId'));
        if (current.source === 'payroll') return problem(context, req, 409, 'Conflict', 'Salary payments are undone in Staff Salaries.');
        // ?permanent=true removes the expense (manual ones only); a full copy is kept in the audit log
        if (req.nextUrl.searchParams.get('permanent') === 'true') {
            const removed = await withTransaction(async tx => {
                const [row] = await tx.query<Record<string, unknown>>(
                    `DELETE FROM billing.expenses WHERE tenant_id = $1 AND expense_id = $2 AND source = 'manual'
                     RETURNING category, title, amount::text AS amount, expense_date::text AS "expenseDate", payment_method AS "paymentMethod", vendor, reference, notes, branch_id AS "branchId", is_void AS "isVoid"`,
                    [context.tenantId, current.expense_id]);
                if (!row) throw Object.assign(new Error('Expense not found.'), { code: 'P0002' });
                await writeAudit(tx, { tenantId: context.tenantId, actorId: context.actorId, action: 'expense.deleted', entityType: 'expense', entityId: current.expense_id, details: row });
                return row;
            });
            await notifyExpense(context, current.expense_id, 'deleted', { description: String(removed.title ?? ''), category: String(removed.category ?? ''), amount: String(removed.amount ?? '0'), branchId: (removed.branchId as string | null) ?? null });
            return ok(context, { expenseId: current.expense_id, deleted: true });
        }
        if (current.is_void) return problem(context, req, 409, 'Conflict', 'This expense is already void.');
        const reason = v.text(req.nextUrl.searchParams.get('reason'), 'Reason', { max: 200, optional: true });
        await withTransaction(async tx => {
            await tx.query(`UPDATE billing.expenses SET is_void = TRUE, void_reason = $2, updated_at = clock_timestamp() WHERE expense_id = $1`, [current.expense_id, reason]);
            await writeAudit(tx, { tenantId: context.tenantId, actorId: context.actorId, action: 'expense.voided', entityType: 'expense', entityId: current.expense_id, details: { reason } });
        });
        await notifyExpense(context, current.expense_id, 'voided');
        return ok(context, { expenseId: current.expense_id, isVoid: true });
    } catch (err) {
        return fail(err, context, req);
    }
}
