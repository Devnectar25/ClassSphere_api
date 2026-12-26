import { NextRequest } from 'next/server';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { verifyManualPayment } from '@/lib/billing/fee-installments';
import { query } from '@/lib/db/db';
import { requireStudentInScope } from '@/lib/api/scope';
import { UUID } from '@/lib/api/validate';
import { notifyGuardians } from '@/lib/notifications/service';

/**
 * Manual Payment Verification API
 * Allows authorized Finance staff to verify or reject payments declared by guardians, and to verify recorded ones.
 */
export async function POST(req: NextRequest) {
    const context = await authorize(req, 'billing.write');
    if (context instanceof Response) return context;

    try {
        const body = await req.json();
        const paymentId = String(body.paymentId || '').trim();
        if (!paymentId) {
            return problem(context, req, 400, 'Validation Error', 'paymentId is required.');
        }
        // Only payments of students this user may work with (QA BUG-R-05: a branch manager rejected another branch's declaration)
        if (!UUID.test(paymentId)) return problem(context, req, 400, 'Validation Error', 'paymentId is not a valid id.');
        const [target] = await query<{ student_id: string | null }>(`SELECT student_id FROM billing.payments WHERE payment_id = $1 AND tenant_id = $2`, [paymentId, context.tenantId]);
        if (!target) return problem(context, req, 404, 'Not Found', 'Payment not found.');
        if (target.student_id) await requireStudentInScope(context, target.student_id);
        const decision = body.decision === 'reject' ? 'reject' : 'verify';
        const reason = body.reason ? String(body.reason).trim() || null : null;
        const result = await verifyManualPayment({ tenantId: context.tenantId, paymentId, decision, reason, actorId: context.actorId });

        // The parent who declared (or whose child) the payment is for sees the decision in the portal
        const [pay] = await query<{ student_id: string; amount: string; receipt_number: string }>(
            `SELECT student_id, amount::text, receipt_number FROM billing.payments WHERE payment_id = $1 AND tenant_id = $2`,
            [paymentId, context.tenantId]);
        if (pay) {
            const amount = `₹${Number(pay.amount).toLocaleString('en-IN')}`;
            await notifyGuardians({
                tenantId: context.tenantId, studentIds: [pay.student_id], page: 'fees', module: 'payments',
                eventType: decision === 'reject' ? 'payment.rejected.parent' : 'payment.verified.parent',
                title: decision === 'reject' ? 'Payment could not be verified' : 'Payment verified',
                message: decision === 'reject'
                    ? `Your payment of ${amount} (${pay.receipt_number}) was not verified${reason ? `: ${reason}` : '.'} Please contact the academy.`
                    : `Your payment of ${amount} (${pay.receipt_number}) has been verified.`,
                priority: decision === 'reject' ? 'high' : 'normal',
                entityType: 'payment', entityId: paymentId, createdBy: context.actorId,
            });
        }
        return ok(context, result);
    } catch (err) {
        return fail(err, context, req);
    }
}
