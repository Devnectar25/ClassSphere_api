import { requireModuleInAcademy } from '@/lib/activities/academy-type';
import { NextRequest } from 'next/server';
import { notifyGuardians } from '@/lib/notifications/service';
import { notifyMembership } from '@/lib/notifications/activity';
import { callFn, query } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { num } from '@/lib/api/validate';
import { requireStudentInScope, studentIdsInScope } from '@/lib/api/scope';
import { readObject, requireRecordInScope } from '@/lib/activities/scope';

/**
 * Memberships API — a member's plan for a period (Sports memberships, Dance/Music subscriptions).
 * GET  → list (state: active | expiring | expired | upcoming | paused | cancelled)
 * POST → { studentId, planName, amount?, startDate?, durationMonths | endDate, notes?, paymentStatus?: 'paid' | 'unpaid',
 *          paymentMethod?: 'cash' | 'upi' | 'card' | 'bank_transfer' | 'cheque' | 'online', paymentReference? }   (method and reference only when paid)
 * PUT  → { membershipId, action: 'renew' | 'pause' | 'resume' | 'cancel', months?, amount? (renew: price of the new period) }   (a renewal is unpaid again)
 *        { membershipId, action: 'update', planName?, amount?, notes?, paymentStatus?, paymentMethod?, paymentReference? }
 * The payment status is a note on the membership; invoices and receipts live in the billing module.
 * Outside production the page can take an "online" payment through the Razorpay test checkout (ids like pay_TEST_…).
 */

/** Test checkout ids are a development aid: never accepted in production (as on the Dues page). */
function testPaymentInProduction(body: Record<string, unknown>) {
    return process.env.NODE_ENV === 'production' && typeof body.paymentReference === 'string' && /_TEST_/.test(body.paymentReference);
}
const TEST_REFUSED = 'Test payments are not accepted. Record the real payment reference.';
export async function GET(req: NextRequest) {
    const context = await authorize(req, 'students.read');
    if (context instanceof Response) return context;
    try {
        await requireModuleInAcademy(context, 'memberships');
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
        await requireModuleInAcademy(context, 'memberships');
        const body = await readObject(req);
        if (!body?.studentId) return problem(context, req, 400, 'Validation Error', 'Select a member.');
        if (testPaymentInProduction(body)) return problem(context, req, 400, 'Validation Error', TEST_REFUSED);
        await requireStudentInScope(context, body.studentId);
        const result = await callFn<{ membershipId?: string }>('activities.fn_membership_create', context.tenantId, context.actorId, body);
        if (result?.membershipId) await notifyMembership(context, result.membershipId, 'created');
        await notifyGuardians({
            tenantId: context.tenantId, studentIds: [String(body.studentId)], page: 'membership', module: 'fees',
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
        await requireModuleInAcademy(context, 'memberships');
        const body = await readObject(req);
        const { membershipId, action, months } = body;
        if (action === 'update') {
            if (testPaymentInProduction(body)) return problem(context, req, 400, 'Validation Error', TEST_REFUSED);
            await requireRecordInScope(context, 'membership', membershipId);
            const updated = await callFn('activities.fn_membership_update', context.tenantId, context.actorId, membershipId, body);
            await notifyMembership(context, membershipId, 'updated');
            return ok(context, updated);
        }
        if (!['renew', 'pause', 'resume', 'cancel'].includes(action)) {
            return problem(context, req, 400, 'Validation Error', 'action must be update, renew, pause, resume or cancel.');
        }
        const m = action === 'renew' ? Number(months) : null;
        if (action === 'renew' && !(Number.isInteger(m) && m! >= 1 && m! <= 36)) {
            return problem(context, req, 400, 'Validation Error', 'Renewal must be 1–36 whole months.');
        }
        const amount = action === 'renew' && body.amount !== undefined && body.amount !== null && body.amount !== '' ? num(body.amount, 'Amount', { min: 0, max: 10_000_000 }) : null;
        await requireRecordInScope(context, 'membership', membershipId);
        const result = await callFn('activities.fn_membership_action', context.tenantId, context.actorId, membershipId, action, m, ...(amount === null ? [] : [amount]));
        const [row] = await query<{ student_id: string; plan_name: string }>(`SELECT student_id, plan_name FROM activities.memberships WHERE membership_id = $1`, [membershipId]);
        await notifyMembership(context, membershipId, ({ renew: 'renewed', pause: 'paused', resume: 'resumed', cancel: 'cancelled' } as const)[action as 'renew' | 'pause' | 'resume' | 'cancel']);
        if (row) {
            const verb = { renew: 'renewed', pause: 'paused', resume: 'resumed', cancel: 'cancelled' }[action as string];
            await notifyGuardians({
                tenantId: context.tenantId, studentIds: [row.student_id], page: 'membership', module: 'fees',
                eventType: `membership.${action}.parent`, title: `Membership ${verb}`,
                message: `Your child's "${row.plan_name}" membership was ${verb}.`, entityType: 'membership', entityId: membershipId, createdBy: context.actorId,
            });
        }
        return ok(context, result);
    } catch (err) {
        return fail(err, context, req);
    }
}
