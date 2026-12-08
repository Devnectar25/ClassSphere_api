import { NextRequest } from 'next/server';
import { callFn } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { requireStudentInScope, studentIdsInScope } from '@/lib/api/scope';
import { requireRecordInScope } from '@/lib/activities/scope';

/**
 * Memberships API — a member's plan for a period (Sports memberships, Dance/Music subscriptions).
 * GET  → list (state: active | expiring | expired | upcoming | paused | cancelled)
 * POST → { studentId, planName, amount?, startDate?, durationMonths | endDate, notes? }
 * PUT  → { membershipId, action: 'renew' | 'pause' | 'resume' | 'cancel', months? }
 */
export async function GET(req: NextRequest) {
    const context = await authorize(req, 'students.read');
    if (context instanceof Response) return context;
    try {
        const rows = await callFn<Array<{ studentId: string }>>('activities.fn_membership_list', context.tenantId, context.branchId);
        const students = await studentIdsInScope(context);
        return ok(context, students ? rows.filter(r => students.has(r.studentId)) : rows);
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function POST(req: NextRequest) {
    const context = await authorize(req, 'students.write');
    if (context instanceof Response) return context;
    try {
        const body = await req.json();
        if (!body?.studentId) return problem(context, req, 400, 'Validation Error', 'Select a member.');
        await requireStudentInScope(context, body.studentId);
        return ok(context, await callFn('activities.fn_membership_create', context.tenantId, context.actorId, body), 201);
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function PUT(req: NextRequest) {
    const context = await authorize(req, 'students.write');
    if (context instanceof Response) return context;
    try {
        const { membershipId, action, months } = await req.json();
        if (!['renew', 'pause', 'resume', 'cancel'].includes(action)) {
            return problem(context, req, 400, 'Validation Error', 'action must be renew, pause, resume or cancel.');
        }
        const m = action === 'renew' ? Number(months) : null;
        if (action === 'renew' && !(Number.isInteger(m) && m! >= 1 && m! <= 36)) {
            return problem(context, req, 400, 'Validation Error', 'Renewal must be 1–36 whole months.');
        }
        await requireRecordInScope(context, 'membership', membershipId);
        return ok(context, await callFn('activities.fn_membership_action', context.tenantId, context.actorId, membershipId, action, m));
    } catch (err) {
        return fail(err, context, req);
    }
}
