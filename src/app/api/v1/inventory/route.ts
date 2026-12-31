import { NextRequest } from 'next/server';
import { callFn, query } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { notifyIssue, notifyItem, readItem } from '@/lib/notifications/activity';
import { ok, fail, problem } from '@/lib/api/respond';
import { requireStudentInScope } from '@/lib/api/scope';
import { branchForWrite, readObject, requireRecordInScope, scopeActivityRows } from '@/lib/activities/scope';
import { requireKindInAcademy, requireRecordKindInAcademy } from '@/lib/activities/academy-type';
import { raiseChargeInvoice } from '@/lib/billing/charge-invoice';
import { notifyGuardians } from '@/lib/notifications/service';
import { invalid } from '@/lib/api/validate';

const KINDS = ['equipment', 'uniform', 'costume', 'instrument', 'kit'];
const CLOSE_ACTIONS = ['return', 'lost', 'damaged'];

/** The unit cost with the database's real limit in the message (QA BUG-C16: a negative cost said "99,999,999"). */
function checkUnitCost(body: Record<string, unknown>) {
    const cost = body.unitCost;
    if (cost === undefined || cost === null || cost === '') return;
    const n = Number(cost);
    if (!Number.isFinite(n) || n < 0 || n > 10_000_000) invalid('Unit cost must be between 0 and 1,00,00,000.');
    if (Math.round(n * 100) !== n * 100) invalid('Unit cost can have at most 2 decimals.');
}

/** Optional rental charge when an instrument is rented to a learner: 0 – 1,00,000, at most 2 decimals. */
function rentalCharge(body: Record<string, unknown>): number {
    const fee = body.rentalFee;
    if (fee === undefined || fee === null || fee === '') return 0;
    const n = Number(fee);
    if (!Number.isFinite(n) || n < 0 || n > 100_000) invalid('Rental charge must be between 0 and 1,00,000.');
    if (Math.round(n * 100) !== n * 100) invalid('Rental charge can have at most 2 decimals.');
    return n;
}

/**
 * Inventory API — equipment, uniforms, costumes, instruments and kits, issued to and returned by students or staff.
 * GET    → ?kind=equipment   items with issued / available quantities, open issues, and the last 50 closed ones (history)
 * POST   → { kind, name, totalQuantity, category?, sizeSpec?, unitCost?, condition?, branchId? }
 *          { action: 'issue', itemId, studentId | staffUserId, quantity?, dueOn?, notes? }
 * PUT    → { itemId, ...fields }  or  { action: 'return' | 'lost' | 'damaged', issueId, quantity? } (default: all of it)
 * DELETE → ?itemId=
 */
export async function GET(req: NextRequest) {
    const context = await authorize(req, 'academics.read');
    if (context instanceof Response) return context;
    try {
        const kind = req.nextUrl.searchParams.get('kind');
        if (kind && !KINDS.includes(kind)) return problem(context, req, 400, 'Validation Error', 'Unknown inventory type.');
        await requireKindInAcademy(context, 'inventory', kind);
        const rows = await callFn<Array<Record<string, unknown>>>('activities.fn_inventory_list', context.tenantId, context.branchId, kind || null);
        return ok(context, await scopeActivityRows(context, rows));
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function POST(req: NextRequest) {
    const context = await authorize(req, 'students.write');
    if (context instanceof Response) return context;
    try {
        const body = await readObject(req);
        if (body?.action === 'issue') {
            await requireRecordInScope(context, 'item', body.itemId);
            await requireRecordKindInAcademy(context, 'item', body.itemId);
            if (!body.studentId === !body.staffUserId) return problem(context, req, 400, 'Validation Error', 'Choose who receives the item.');
            const charge = rentalCharge(body);
            if (charge > 0 && !body.studentId) return problem(context, req, 400, 'Validation Error', 'A rental charge can only be billed to a student.');
            if (body.studentId) {
                await requireStudentInScope(context, body.studentId);
                // An item of one branch goes only to that branch's learners, as for staff (QA BUG-C12)
                const [outside] = await query<{ name: string; branch: string }>(
                    `SELECT s.first_name || ' ' || s.last_name AS name, br.name AS branch
                     FROM activities.inventory_items i JOIN tenant.branches br ON br.branch_id = i.branch_id
                     JOIN academics.students s ON s.tenant_id = i.tenant_id AND s.student_id = $3::uuid
                     WHERE i.tenant_id = $1 AND i.item_id = $2::uuid AND NOT activities.student_in_branch(s.student_id, s.branch_id, i.branch_id)`,
                    [context.tenantId, body.itemId, body.studentId]).catch(() => []);
                if (outside) return problem(context, req, 400, 'Validation Error', `Choose a student of ${outside.branch}: ${outside.name} is not in this branch.`);
            }
            const issue = await callFn<{ issueId: string }>('activities.fn_inventory_issue', context.tenantId, context.actorId, body);
            await notifyIssue(context, issue.issueId, 'issued');
            let invoiceId: string | null = null;
            if (charge > 0) {
                // The rental charge is billed to the learner at once (QA BUG-C07); it then shows under Fees and Invoices
                const [it] = await query<{ name: string; kind: string; today: string }>(
                    `SELECT i.name, i.kind, x.issued_on::text AS today FROM activities.inventory_issues x JOIN activities.inventory_items i ON i.item_id = x.item_id
                     WHERE x.tenant_id = $1 AND x.issue_id = $2`, [context.tenantId, issue.issueId]);
                const noun = it?.kind === 'instrument' ? 'Instrument Rental' : 'Rental';
                const inv = await raiseChargeInvoice({
                    tenantId: context.tenantId, studentId: String(body.studentId), amount: charge, designation: `${noun}: ${it?.name ?? 'item'}`,
                    dueDate: it?.today ?? new Date().toISOString().slice(0, 10), key: `rental-${issue.issueId}`,
                });
                invoiceId = inv?.invoiceId ?? null;
            }
            // The parent is told what their child took home, when it goes back and any charge (QA DQ-5)
            if (body.studentId) {
                const [it] = await query<{ name: string; quantity: number; due: string | null; currency: string }>(
                    `SELECT i.name, x.quantity, x.due_on::text AS due, o.currency FROM activities.inventory_issues x
                     JOIN activities.inventory_items i ON i.item_id = x.item_id JOIN tenant.organizations o ON o.tenant_id = x.tenant_id
                     WHERE x.tenant_id = $1 AND x.issue_id = $2`, [context.tenantId, issue.issueId]);
                if (it) {
                    const amount = `${it.currency === 'INR' ? '₹' : `${it.currency} `}${charge.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
                    await notifyGuardians({
                        tenantId: context.tenantId, studentIds: [String(body.studentId)], page: charge > 0 ? 'fees' : 'activities', module: 'equipment',
                        eventType: charge > 0 ? 'inventory.rented.parent' : 'inventory.issued.parent', title: charge > 0 ? 'Rental charge invoiced' : 'Item issued',
                        message: `Your child has been given ${it.quantity > 1 ? `${it.quantity} × ` : ''}${it.name}${it.due ? `, to return by ${it.due}` : ''}.${charge > 0 ? ` A rental charge of ${amount} has been invoiced; see Fees & Payments.` : ''}`,
                        entityType: charge > 0 && invoiceId ? 'invoice' : 'inventory_issue', entityId: charge > 0 && invoiceId ? invoiceId : issue.issueId, createdBy: context.actorId,
                    });
                }
            }
            return ok(context, { ...issue, invoiceId }, 201);
        }
        await requireKindInAcademy(context, 'inventory', body.kind);
        checkUnitCost(body);
        const payload = { ...body, itemId: null, branchId: branchForWrite(context, body?.branchId) };
        const item = await callFn<{ itemId: string }>('activities.fn_inventory_item_save', context.tenantId, context.actorId, payload);
        await notifyItem(context, item.itemId, 'added');
        return ok(context, item, 201);
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function PUT(req: NextRequest) {
    const context = await authorize(req, 'students.write');
    if (context instanceof Response) return context;
    try {
        const body = await readObject(req);
        if (body?.action !== undefined && body.action !== null && !CLOSE_ACTIONS.includes(body.action)) {
            return problem(context, req, 400, 'Validation Error', 'Unknown action: use return, lost or damaged.');
        }
        if (body?.action === 'return' || body?.action === 'lost' || body?.action === 'damaged') {
            const quantity = body.quantity === undefined || body.quantity === null || body.quantity === '' ? null : Number(body.quantity);
            if (quantity !== null && !(Number.isInteger(quantity) && quantity >= 1 && quantity <= 1000)) {
                return problem(context, req, 400, 'Validation Error', 'Quantity must be a whole number of at least 1.');
            }
            await requireRecordInScope(context, 'issue', body.issueId);
            await requireRecordKindInAcademy(context, 'issue', body.issueId);
            const status = body.action === 'return' ? 'returned' : body.action;
            const returned = await callFn('activities.fn_inventory_return', context.tenantId, context.actorId, body.issueId, status, ...(quantity === null ? [] : [quantity]));
            await notifyIssue(context, body.issueId, status as 'returned' | 'lost' | 'damaged');
            return ok(context, returned);
        }
        await requireRecordInScope(context, 'item', body?.itemId);
        await requireRecordKindInAcademy(context, 'item', body.itemId);
        checkUnitCost(body);
        const [saved] = await query<Record<string, unknown>>(
            `SELECT name, category, size_spec AS "sizeSpec", total_quantity AS "totalQuantity", unit_cost::text AS "unitCost", condition, notes
             FROM activities.inventory_items WHERE item_id = $1`, [body.itemId]);
        const payload: Record<string, unknown> = { ...saved, ...body };
        if (context.restrictedBranchId || 'branchId' in body) payload.branchId = branchForWrite(context, body.branchId);
        const saved2 = await callFn('activities.fn_inventory_item_save', context.tenantId, context.actorId, payload);
        const after = await readItem(context.tenantId, body.itemId);
        // Marking stock as damaged is a maintenance alert; other edits are a plain update
        await notifyItem(context, body.itemId, after?.condition === 'damaged' && saved?.condition !== 'damaged' ? 'maintenance' : 'updated', after);
        return ok(context, saved2);
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function DELETE(req: NextRequest) {
    const context = await authorize(req, 'students.write');
    if (context instanceof Response) return context;
    try {
        const id = req.nextUrl.searchParams.get('itemId');
        await requireRecordInScope(context, 'item', id);
        await requireRecordKindInAcademy(context, 'item', id);
        const snapshot = await readItem(context.tenantId, id as string);
        const deleted = await callFn('activities.fn_inventory_item_delete', context.tenantId, context.actorId, id);
        await notifyItem(context, id as string, 'deleted', snapshot);
        return ok(context, deleted);
    } catch (err) {
        return fail(err, context, req);
    }
}
