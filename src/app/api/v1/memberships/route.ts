import { NextRequest } from 'next/server';
import { notifyGuardians } from '@/lib/notifications/service';
import { callFn, query } from '@/lib/db/db';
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
        const result = await callFn('activities.fn_membership_create', context.tenantId, context.actorId, body);
        await notifyGuardians({
            tenantId: context.tenantId, studentIds: [String(body.studentId)], page: 'activities', module: 'fees',
            eventType: 'membership.created.parent', title: 'Membership started',
            message: `A "${String(body.planName ?? 'membership').slice(0, 80)}" membership was added for your child.`,
            entityType: 'membership', createdBy: context.actorId,
        });
        return ok(context, result, 201);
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
        const result = await callFn('activities.fn_membership_action', context.tenantId, context.actorId, membershipId, action, m);
        const [row] = await query<{ student_id: string; plan_name: string }>(`SELECT student_id, plan_name FROM activities.memberships WHERE membership_id = $1`, [membershipId]);
        if (row) {
            const verb = { renew: 'renewed', pause: 'paused', resume: 'resumed', cancel: 'cancelled' }[action as string];
            await notifyGuardians({
                tenantId: context.tenantId, studentIds: [row.student_id], page: 'activities', module: 'fees',
                eventType: `membership.${action}.parent`, title: `Membership ${verb}`,
                message: `Your child's "${row.plan_name}" membership was ${verb}.`, entityType: 'membership', entityId: membershipId, createdBy: context.actorId,
            });
        }
        return ok(context, result);
    } catch (err) {
        return fail(err, context, req);
    }
}
