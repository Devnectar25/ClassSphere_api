import { NextRequest } from 'next/server';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { can } from '@/lib/auth';
import { financeSummary, readPeriod } from '@/lib/finance/ledger';
import { creditLedger, feeLedger, financeReport, installmentLedger, paymentLedger, refundLedger, REPORTS } from '@/lib/finance/ledger-views';
import { decideExpense, decideRefund, emailInvoice, processRefund, recordBookingPayment, requestRefund, sendReminders } from '@/lib/finance/actions';

/**
 * Finance Panel (academy owners, branch managers, Finance). Every figure is read from the tables that hold the
 * transactions (see lib/finance/ledger.ts); nothing is copied. Branch users and a chosen branch view (X-Branch-Id) see
 * one branch.
 *
 * GET ?view=summary|fees|payments|installments|credits|refunds|report  &fy=2026-27 | &from=&to=  (default: this
 *     financial year to date)  plus per view: status, source, method, search, dateBy=issued, type (report: one of REPORTS)
 * POST { action, ... }
 *     refund_request { paymentId, amount, reason }                (billing.write)
 *     refund_decide  { refundId, decision: approve|reject, note } (admins and Finance; not one's own request)
 *     refund_process { refundId, method, reference?, processedOn? }
 *     expense_decide { expenseId, decision, reason? }             (admins and Finance; not one's own expense)
 *     booking_payment { bookingId, method, reference?, paidOn? } | { bookingId, undo: true, reason }
 *     email_invoice  { invoiceId, portalUrl? }
 *     send_reminders { invoiceIds[] | kind: overdue|due_soon, email? }
 */
const VIEWS = ['summary', 'fees', 'payments', 'installments', 'credits', 'refunds', 'report'];

export async function GET(req: NextRequest) {
    const context = await authorize(req, 'reports.read');
    if (context instanceof Response) return context;
    try {
        const sp = req.nextUrl.searchParams;
        const view = sp.get('view') ?? 'summary';
        if (!VIEWS.includes(view)) return problem(context, req, 400, 'Validation Error', `view must be one of: ${VIEWS.join(', ')}.`);
        if (!context.isPlatformAdmin && !can(context.actorRole, 'billing.read')) return problem(context, req, 403, 'Forbidden', 'Finance records are not available to your role.');
        const period = await readPeriod(context.tenantId, sp);
        const data = view === 'summary' ? await financeSummary(context, period)
            : view === 'fees' ? await feeLedger(context, period, sp)
                : view === 'payments' ? await paymentLedger(context, period, sp)
                    : view === 'installments' ? await installmentLedger(context, period, sp)
                        : view === 'credits' ? await creditLedger(context, period, sp)
                            : view === 'refunds' ? await refundLedger(context, period, sp)
                                : await financeReport(context, period, sp);
        return ok(context, { ...data, period: { from: period.from, to: period.to, today: period.today }, reports: view === 'report' ? REPORTS : undefined });
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function POST(req: NextRequest) {
    const context = await authorize(req, 'billing.write');
    if (context instanceof Response) return context;
    try {
        const body = await req.json();
        // Finance actions are for the finance roles; staff with billing.write elsewhere never reach them
        if (!context.isPlatformAdmin && !can(context.actorRole, 'reports.read')) return problem(context, req, 403, 'Forbidden', 'Finance actions are not available to your role.');
        switch (body?.action) {
            case 'refund_request': return ok(context, await requestRefund(context, body), 201);
            case 'refund_decide': return ok(context, await decideRefund(context, body));
            case 'refund_process': return ok(context, await processRefund(context, body));
            case 'expense_decide':
                if (!context.isPlatformAdmin && !can(context.actorRole, 'expenses.write')) return problem(context, req, 403, 'Forbidden', 'Your role cannot approve expenses.');
                return ok(context, await decideExpense(context, body));
            case 'booking_payment': return ok(context, await recordBookingPayment(context, body));
            case 'email_invoice': return ok(context, await emailInvoice(context, body));
            case 'send_reminders': return ok(context, await sendReminders(context, body));
            default:
                return problem(context, req, 400, 'Validation Error', 'action must be one of: refund_request, refund_decide, refund_process, expense_decide, booking_payment, email_invoice, send_reminders.');
        }
    } catch (err) {
        return fail(err, context, req);
    }
}
