import { NextRequest } from 'next/server';
import { callFn, query } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { notifyIssue, notifyItem, readItem } from '@/lib/notifications/activity';
import { ok, fail, problem } from '@/lib/api/respond';
import { requireStudentInScope } from '@/lib/api/scope';
import { branchForWrite, readObject, requireRecordInScope, scopeActivityRows } from '@/lib/activities/scope';

const KINDS = ['equipment', 'uniform', 'costume', 'instrument', 'kit'];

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
            if (!body.studentId === !body.staffUserId) return problem(context, req, 400, 'Validation Error', 'Choose who receives the item.');
            if (body.studentId) await requireStudentInScope(context, body.studentId);
            const issue = await callFn<{ issueId: string }>('activities.fn_inventory_issue', context.tenantId, context.actorId, body);
            await notifyIssue(context, issue.issueId, 'issued');
            return ok(context, issue, 201);
        }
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
        if (body?.action === 'return' || body?.action === 'lost' || body?.action === 'damaged') {
            const quantity = body.quantity === undefined || body.quantity === null || body.quantity === '' ? null : Number(body.quantity);
            if (quantity !== null && !(Number.isInteger(quantity) && quantity >= 1 && quantity <= 1000)) {
                return problem(context, req, 400, 'Validation Error', 'Quantity must be a whole number of at least 1.');
            }
            await requireRecordInScope(context, 'issue', body.issueId);
            const status = body.action === 'return' ? 'returned' : body.action;
            const returned = await callFn('activities.fn_inventory_return', context.tenantId, context.actorId, body.issueId, status, ...(quantity === null ? [] : [quantity]));
            await notifyIssue(context, body.issueId, status as 'returned' | 'lost' | 'damaged');
            return ok(context, returned);
        }
        await requireRecordInScope(context, 'item', body?.itemId);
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
        const snapshot = await readItem(context.tenantId, id as string);
        const deleted = await callFn('activities.fn_inventory_item_delete', context.tenantId, context.actorId, id);
        await notifyItem(context, id as string, 'deleted', snapshot);
        return ok(context, deleted);
    } catch (err) {
        return fail(err, context, req);
    }
}
