import { NextRequest } from 'next/server';
import { callFn, query } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { invoiceIdsInScope, requireStudentInScope, staffScope } from '@/lib/api/scope';
import {
    getStudentCourseFeeBreakdown,
    processCoursePayment
} from '@/lib/billing/fee-installments';
import { emitNotification, notifyGuardians } from '@/lib/notifications/service';

/**
 * Payments & Receipts API
 * Traceability: TDD Section 14, 19; PLT-012, DECISION-008
 */
export async function GET(req: NextRequest) {
    const context = await authorize(req, 'billing.read');
    if (context instanceof Response) return context;

    const studentId = req.nextUrl.searchParams.get('studentId');
    if (studentId) {
        try {
            await requireStudentInScope(context, studentId);
            const breakdown = await getStudentCourseFeeBreakdown(context.tenantId, studentId);
            const scope = await staffScope(context);
            if (!scope) return ok(context, breakdown);
            const courses = breakdown.courses.filter(c => c.batchId && scope.batchIds.includes(c.batchId));
            const sum = (key: 'totalFee' | 'paidAmount' | 'balanceAmount') => courses.reduce((t, c) => t + Math.round(c[key] * 100), 0) / 100;
            return ok(context, { ...breakdown, courses, totalFee: sum('totalFee'), totalPaid: sum('paidAmount'), totalBalance: sum('balanceAmount') });
        } catch (err) {
            return fail(err, context, req);
        }
    }

    try {
        const list = await callFn<{ payments: Array<{ invoiceId: string; amount: number; status: string; isOnline: boolean; createdAt: string }>; summary: unknown }>(
            'billing.fn_payment_list', context.tenantId, context.branchId);
        const allowed = await invoiceIdsInScope(context);
        if (!allowed) return ok(context, list);
        const payments = list.payments.filter(p => allowed.has(p.invoiceId));
        const received = payments.filter(p => p.status === 'posted' || p.status === 'reconciled');
        const refunds = payments.filter(p => p.status === 'refunded');
        const total = (items: typeof payments) => items.reduce((t, p) => t + Math.round(Number(p.amount) * 100), 0) / 100;
        const month = new Date().toISOString().slice(0, 7);
        return ok(context, {
            payments,
            summary: {
                collectedThisMonth: total(received.filter(p => String(p.createdAt).slice(0, 7) === month)), onlineTotal: total(received.filter(p => p.isOnline)),
                offlineTotal: total(received.filter(p => !p.isOnline)), refundTotal: total(refunds), refundCount: refunds.length,
            },
        });
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function POST(req: NextRequest) {
    const context = await authorize(req, 'billing.write');
    if (context instanceof Response) return context;

    try {
        const body = await req.json();
        const {
            studentId: reqStudentId,
            invoiceId,
            enrollmentId,
            courseTitle,
            amount,
            paymentMethod,
            paymentReference,
            paymentDate,
            gatewayOrderId,
            gatewayPaymentId
        } = body;

        const numAmount = Number(amount);
        if (!numAmount || isNaN(numAmount) || numAmount <= 0) {
            return problem(context, req, 400, 'Validation Error', 'A positive payment amount is required.');
        }

        let effectiveStudentId = reqStudentId;
        if (!effectiveStudentId && invoiceId) {
            const invRows = await query<{ student_id: string }>(
                `SELECT student_id FROM billing.invoices WHERE invoice_id = $1 AND tenant_id = $2`,
                [invoiceId, context.tenantId]
            );
            if (invRows.length > 0) {
                effectiveStudentId = invRows[0].student_id;
            }
        }

        if (!effectiveStudentId) {
            return problem(context, req, 400, 'Validation Error', 'studentId or a valid invoiceId is required.');
        }

        // A branch-restricted user (or Staff limited to batches) may only record payments for students they can reach
        await requireStudentInScope(context, String(effectiveStudentId));

        // Overpayment is allowed on purpose: the excess becomes advance credit (see tests/course-transfer-credits.test.ts).
        // The UI asks for confirmation before recording more than is due; here only the column limit is enforced.
        if (numAmount > 99_999_999.99) {
            return problem(context, req, 400, 'Validation Error', 'Payment amount is too large.');
        }
        // The Dues page's Razorpay test checkout sends ids like pay_TEST_…; they are never accepted in production
        const testIds = [gatewayOrderId, gatewayPaymentId, paymentReference].some(v => typeof v === 'string' && /_TEST_/.test(v));
        if (testIds && process.env.NODE_ENV === 'production') {
            return problem(context, req, 400, 'Validation Error', 'Test-mode Razorpay payments cannot be recorded in production.');
        }

        const result = await processCoursePayment({
            tenantId: context.tenantId,
            studentId: effectiveStudentId,
            enrollmentId: enrollmentId || null,
            courseTitle,
            invoiceId,
            amount: numAmount,
            paymentMethod: paymentMethod || 'Cash',
            paymentReference: paymentReference || `OFFLINE-${effectiveStudentId.slice(0, 8)}-${Date.now()}`,
            paymentDate,
            gatewayOrderId,
            gatewayPaymentId,
            idempotencyKey: context.idempotencyKey,
            recordedByActorId: context.actorId
        });

        const [stu] = await query<{ full_name: string; branch_id: string | null }>(
            `SELECT TRIM(CONCAT(first_name, ' ', last_name)) AS full_name, branch_id FROM academics.students WHERE tenant_id = $1 AND student_id = $2`,
            [context.tenantId, effectiveStudentId]
        );
        await emitNotification({
            tenantId: context.tenantId,
            branchId: stu?.branch_id ?? context.restrictedBranchId ?? context.branchId,
            module: 'payments',
            eventType: 'payment.received',
            title: 'Payment Received',
            message: `Payment of ₹${numAmount.toLocaleString('en-IN')} received${stu?.full_name ? ` from ${stu.full_name}` : ''} via ${paymentMethod || 'Cash'}.`,
            priority: 'normal',
            entityType: 'payment',
            entityId: invoiceId || effectiveStudentId,
            link: '/dashboard/payments',
            createdBy: context.actorId,
        });
        await notifyGuardians({
            tenantId: context.tenantId, studentIds: [String(effectiveStudentId)], page: 'fees',
            module: 'payments', eventType: 'payment.received.parent',
            title: 'Payment received',
            message: `We received ₹${numAmount.toLocaleString('en-IN')}${stu?.full_name ? ` for ${stu.full_name}` : ''} via ${paymentMethod || 'Cash'}. Your receipt is in Fees & Payments.`,
            entityType: 'payment', entityId: invoiceId || String(effectiveStudentId), createdBy: context.actorId,
        });

        return ok(context, result);
    } catch (err) {
        return fail(err, context, req);
    }
}
