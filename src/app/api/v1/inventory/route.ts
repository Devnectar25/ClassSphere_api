import { NextRequest } from 'next/server';
import { callFn } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { requireStudentInScope } from '@/lib/api/scope';
import { branchForWrite, requireRecordInScope, scopeActivityRows } from '@/lib/activities/scope';

const KINDS = ['equipment', 'uniform', 'costume', 'instrument', 'kit'];

/**
 * Inventory API — equipment, uniforms, costumes, instruments and kits, issued to and returned by students.
 * GET    → ?kind=equipment   items with issued / available quantities and open issues
 * POST   → { kind, name, totalQuantity, category?, sizeSpec?, unitCost?, condition?, branchId? }
 *          { action: 'issue', itemId, studentId, quantity?, dueOn?, notes? }
 * PUT    → { itemId, ...fields }  or  { action: 'return' | 'lost', issueId }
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
        const body = await req.json();
        if (body?.action === 'issue') {
            await requireRecordInScope(context, 'item', body.itemId);
            if (!body.studentId) return problem(context, req, 400, 'Validation Error', 'Choose who receives the item.');
            await requireStudentInScope(context, body.studentId);
            return ok(context, await callFn('activities.fn_inventory_issue', context.tenantId, context.actorId, body), 201);
        }
        const payload = { ...body, itemId: null, branchId: branchForWrite(context, body?.branchId) };
        return ok(context, await callFn('activities.fn_inventory_item_save', context.tenantId, context.actorId, payload), 201);
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function PUT(req: NextRequest) {
    const context = await authorize(req, 'students.write');
    if (context instanceof Response) return context;
    try {
        const body = await req.json();
        if (body?.action === 'return' || body?.action === 'lost') {
            await requireRecordInScope(context, 'issue', body.issueId);
            return ok(context, await callFn('activities.fn_inventory_return', context.tenantId, context.actorId, body.issueId, body.action === 'return' ? 'returned' : 'lost'));
        }
        await requireRecordInScope(context, 'item', body?.itemId);
        const payload = { ...body, branchId: branchForWrite(context, body.branchId) };
        return ok(context, await callFn('activities.fn_inventory_item_save', context.tenantId, context.actorId, payload));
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
        return ok(context, await callFn('activities.fn_inventory_item_delete', context.tenantId, context.actorId, id));
    } catch (err) {
        return fail(err, context, req);
    }
}
