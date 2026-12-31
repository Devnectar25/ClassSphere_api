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
import * as v from '@/lib/api/validate';
import { academyToday } from '@/lib/billing/course-period';

/** Methods offered by the Dues page and the Invoices page (PaymentMethodSelect); a missing method means Cash. */
const PAYMENT_METHODS = new Set(['Cash', 'UPI', 'Bank Transfer', 'Cheque', 'Card', 'BankWire', 'Razorpay', 'Razorpay AutoPay']);

/** Days between two YYYY-MM-DD dates. */
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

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
            courseTitle,
            amount,
            gatewayOrderId,
            gatewayPaymentId
        } = body;
        const reqStudentId = v.uuid(body.studentId, 'Student', { optional: true });
        const invoiceId = v.uuid(body.invoiceId, 'Invoice', { optional: true }) ?? undefined;
        const enrollmentId = v.uuid(body.enrollmentId, 'Enrollment', { optional: true });

        // A number, or a plain decimal string: '1e1', '0x10' or [5] are refused instead of read as 10, 16 or 5 (QA B-15)
        const numAmount = amount === undefined || amount === null || amount === '' ? 0 : v.num(amount, 'Payment amount') as number;
        if (!(numAmount > 0)) {
            return problem(context, req, 400, 'Validation Error', 'A positive payment amount is required.');
        }
        const paymentMethod = v.text(body.paymentMethod, 'Payment method', { max: 50, optional: true }) ?? 'Cash';
        if (!PAYMENT_METHODS.has(paymentMethod)) {
            return problem(context, req, 400, 'Validation Error', `Payment method must be one of: ${[...PAYMENT_METHODS].join(', ')}.`);
        }
        // A gateway payment is recorded with its gateway payment id; a desk payment cannot claim to be one (QA O-7)
        if ((paymentMethod === 'Razorpay' || paymentMethod === 'Razorpay AutoPay') && !(typeof gatewayPaymentId === 'string' && gatewayPaymentId.trim())) {
            return problem(context, req, 400, 'Validation Error', 'A Razorpay payment is recorded by the online checkout. For a payment taken at the desk choose Cash, UPI, Bank Transfer, Cheque or Card.');
        }
        // Refused rather than cut: a shortened cheque or UTR number would not match the bank's record
        const paymentReference = v.text(body.paymentReference, 'Payment reference', { max: 100, optional: true });
        const paymentDate = v.date(body.paymentDate, 'Payment date', { optional: true });
        if (paymentDate) {
            // The academy's today, as the date picker's maximum; tomorrow is refused (QA B-11: one day of leeway let it through)
            const today = await academyToday({ query }, context.tenantId);
            if (daysBetween(today, paymentDate) > 0) return problem(context, req, 400, 'Validation Error', 'Payment date cannot be in the future.');
            if (daysBetween(paymentDate, today) > 366) return problem(context, req, 400, 'Validation Error', 'Payment date cannot be more than a year ago.');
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
            enrollmentId,
            courseTitle,
            invoiceId,
            amount: numAmount,
            paymentMethod,
            paymentReference: paymentReference || `OFFLINE-${effectiveStudentId.slice(0, 8)}-${Date.now()}`,
            paymentDate: paymentDate ?? undefined,
            gatewayOrderId,
            gatewayPaymentId,
            idempotencyKey: context.idempotencyKey,
            recordedByActorId: context.actorId
        });
        // A retried request (same Idempotency-Key or gateway payment) records nothing new and notifies no one again (QA E2E-5)
        if ((result as { replayed?: boolean }).replayed) return ok(context, result);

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
