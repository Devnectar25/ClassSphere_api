import { query, withTransaction } from '@/lib/db/db';
import type { RequestContext } from '@/lib/api/context';
import * as v from '@/lib/api/validate';
import { academyToday } from '@/lib/billing/course-period';
import { writeAudit, type Queryable } from '@/lib/billing/credit-ledger';
import { emitNotification, notifyGuardians } from '@/lib/notifications/service';
import { academySignInUrl, isEmailConfigured, sendMail } from '@/lib/mailer';
import { expenseInScope } from '@/lib/finance/expenses';
import { financeSchema, needsFinanceUpdate } from '@/lib/finance/schema';

/**
 * Finance Panel actions. Refunds are contra-revenue entries against one recorded payment: the payment row is never edited
 * and the invoice stays settled; a refund needs a request, an approval by a second person (an academy admin may approve
 * their own) and is counted only once processed. Expense approval follows the same four-eyes rule.
 */

const REFUND_METHODS = ['Cash', 'Bank Transfer', 'UPI', 'Cheque', 'Card', 'Original payment method', 'Other'];
const fail = (message: string, status: number) => Object.assign(new Error(message), { status });
const money = (n: number) => n.toFixed(2);
/** Approvers of refunds and expenses: academy admins and Finance (and the platform team). */
const approver = (c: RequestContext) => c.isPlatformAdmin || c.actorRole === 'TenantAdmin' || c.actorRole === 'Finance';
const isAdmin = (c: RequestContext) => c.isPlatformAdmin || c.actorRole === 'TenantAdmin';

function amountOf(value: unknown) {
    const amount = v.num(value, 'Amount', { min: 0.01, max: 10_000_000 }) as number;
    if (Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-6) v.invalid('Amount can have at most 2 decimal places.');
    return amount;
}

// ---------------------------------------------------------------- refunds

export async function requestRefund(context: RequestContext, body: Record<string, unknown>) {
    if (!(await financeSchema()).refunds) needsFinanceUpdate('Refunds');
    const paymentId = v.uuid(body.paymentId, 'Payment') as string;
    const amount = amountOf(body.amount);
    const reason = v.requiredText(body.reason, 'Reason', { min: 5, max: 300 });
    const refund = await withTransaction(async tx => {
        const [p] = await tx.query<{ payment_id: string; invoice_id: string; student_id: string; branch_id: string | null; amount: string; status: string; receipt_number: string }>(
            `SELECT p.payment_id, p.invoice_id, p.student_id, s.branch_id, p.amount::text, p.status, p.receipt_number
             FROM billing.payments p JOIN academics.students s ON s.student_id = p.student_id
             WHERE p.tenant_id = $1 AND p.payment_id = $2 FOR UPDATE OF p`, [context.tenantId, paymentId]);
        if (!p || (context.restrictedBranchId && p.branch_id !== context.restrictedBranchId)) throw fail('Payment not found.', 404);
        if (!['posted', 'reconciled'].includes(p.status)) throw fail('Only a successful payment can be refunded.', 409);
        const [{ held }] = await tx.query<{ held: string }>(
            `SELECT COALESCE(sum(amount), 0)::text AS held FROM billing.refunds WHERE payment_id = $1 AND status IN ('requested', 'approved', 'processed')`, [paymentId]);
        const left = Math.round((Number(p.amount) - Number(held)) * 100) / 100;
        if (amount > left) throw fail(left <= 0 ? 'This payment has already been refunded in full (or a refund for all of it is waiting).' : `At most ${money(left)} can still be refunded on this payment.`, 400);
        const [{ n }] = await tx.query<{ n: number }>(`SELECT count(*)::int + 1 AS n FROM billing.refunds WHERE tenant_id = $1`, [context.tenantId]);
        const today = await academyToday(tx, context.tenantId);
        const number = `RFD-${today.slice(0, 7).replace('-', '')}-${String(n).padStart(4, '0')}`;
        const [row] = await tx.query<{ refund_id: string }>(
            `INSERT INTO billing.refunds (tenant_id, refund_number, payment_id, invoice_id, student_id, branch_id, amount, reason, requested_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING refund_id`,
            [context.tenantId, number, paymentId, p.invoice_id, p.student_id, p.branch_id, amount, reason, context.actorId]);
        await writeAudit(tx, { tenantId: context.tenantId, actorId: context.actorId, action: 'refund.requested', entityType: 'refund', entityId: row.refund_id, details: { number, paymentId, receipt: p.receipt_number, amount, reason } });
        return { refundId: row.refund_id, refundNumber: number, branchId: p.branch_id };
    });
    await emitNotification({
        tenantId: context.tenantId, branchId: refund.branchId, module: 'payments', eventType: 'refund.requested', priority: 'high',
        title: 'Refund requested', message: `${refund.refundNumber}: ${money(amount)} needs approval. ${reason}`,
        entityType: 'refund', entityId: refund.refundId, link: '/dashboard/finance?tab=refunds', createdBy: context.actorId, excludeActor: true,
    });
    return refund;
}

async function lockedRefund(tx: Queryable, context: RequestContext, refundId: string) {
    const [r] = await tx.query<{ refund_id: string; refund_number: string; status: string; requested_by: string; amount: string; branch_id: string | null; student_id: string; payment_date: string }>(
        `SELECT r.refund_id, r.refund_number, r.status, r.requested_by, r.amount::text, r.branch_id, r.student_id,
                (p.created_at AT TIME ZONE o.timezone)::date::text AS payment_date
         FROM billing.refunds r JOIN billing.payments p ON p.payment_id = r.payment_id JOIN tenant.organizations o ON o.tenant_id = r.tenant_id
         WHERE r.tenant_id = $1 AND r.refund_id = $2 FOR UPDATE OF r`, [context.tenantId, refundId]);
    if (!r || (context.restrictedBranchId && r.branch_id !== context.restrictedBranchId)) throw fail('Refund not found.', 404);
    return r;
}

export async function decideRefund(context: RequestContext, body: Record<string, unknown>) {
    if (!(await financeSchema()).refunds) needsFinanceUpdate('Refunds');
    if (!approver(context)) throw fail('Only an academy admin or Finance can approve or reject refunds.', 403);
    const refundId = v.uuid(body.refundId, 'Refund') as string;
    const decision = body.decision === 'approve' ? 'approved' : body.decision === 'reject' ? 'rejected' : v.invalid('Decision must be approve or reject.');
    const note = decision === 'rejected'
        ? v.requiredText(body.note, 'Reason for rejecting', { min: 5, max: 300 })
        : v.text(body.note, 'Note', { max: 300, optional: true });
    const r = await withTransaction(async tx => {
        const r = await lockedRefund(tx, context, refundId);
        if (r.status !== 'requested') throw fail(`This refund is already ${r.status}.`, 409);
        if (r.requested_by === context.actorId && !isAdmin(context)) throw fail('A refund needs a second person to approve it: ask an academy admin or another Finance user.', 403);
        await tx.query(`UPDATE billing.refunds SET status = $2, decided_by = $3, decided_at = clock_timestamp(), decision_note = $4 WHERE refund_id = $1`,
            [refundId, decision, context.actorId, note]);
        await writeAudit(tx, { tenantId: context.tenantId, actorId: context.actorId, action: `refund.${decision}`, entityType: 'refund', entityId: refundId, details: { note } });
        return r;
    });
    await emitNotification({
        tenantId: context.tenantId, branchId: r.branch_id, module: 'payments', eventType: `refund.${decision}`,
        title: decision === 'approved' ? 'Refund approved' : 'Refund rejected',
        message: `${r.refund_number}: ${money(Number(r.amount))} ${decision === 'approved' ? 'approved; record it once the money is paid back.' : `rejected. ${note}`}`,
        entityType: 'refund', entityId: refundId, link: '/dashboard/finance?tab=refunds', createdBy: context.actorId, recipientUserIds: [r.requested_by],
    });
    return { refundId, status: decision };
}

export async function processRefund(context: RequestContext, body: Record<string, unknown>) {
    if (!(await financeSchema()).refunds) needsFinanceUpdate('Refunds');
    if (!approver(context)) throw fail('Only an academy admin or Finance can record a refund as paid.', 403);
    const refundId = v.uuid(body.refundId, 'Refund') as string;
    const method = v.requiredText(body.method, 'Refund method', { max: 30 });
    if (!REFUND_METHODS.includes(method)) v.invalid(`Refund method must be one of: ${REFUND_METHODS.join(', ')}.`);
    const reference = v.text(body.reference, 'Reference', { max: 100, optional: true });
    const today = await academyToday({ query }, context.tenantId);
    const processedOn = (v.date(body.processedOn, 'Refund date', { optional: true }) as string | null) ?? today;
    if (processedOn > today) v.invalid('Refund date cannot be in the future.');
    const r = await withTransaction(async tx => {
        const r = await lockedRefund(tx, context, refundId);
        if (r.status !== 'approved') throw fail(r.status === 'processed' ? 'This refund is already recorded as paid.' : 'Only an approved refund can be recorded as paid.', 409);
        if (processedOn < r.payment_date) v.invalid('Refund date cannot be before the payment.');
        await tx.query(
            `UPDATE billing.refunds SET status = 'processed', refund_method = $2, refund_reference = $3, processed_on = $4::date,
                    processed_by = $5, processed_at = clock_timestamp() WHERE refund_id = $1`, [refundId, method, reference, processedOn, context.actorId]);
        await writeAudit(tx, { tenantId: context.tenantId, actorId: context.actorId, action: 'refund.processed', entityType: 'refund', entityId: refundId, details: { method, reference, processedOn } });
        return r;
    });
    await notifyGuardians({
        tenantId: context.tenantId, studentIds: [r.student_id], page: 'fees', module: 'payments', eventType: 'refund.processed.parent',
        title: 'Refund paid', message: `A refund of ${money(Number(r.amount))} (${r.refund_number}) has been paid back by ${method}.`,
        entityType: 'refund', entityId: refundId, createdBy: context.actorId,
    });
    return { refundId, status: 'processed', refundNumber: r.refund_number };
}

// ---------------------------------------------------------------- expenses

export async function decideExpense(context: RequestContext, body: Record<string, unknown>) {
    if (!(await financeSchema()).expenseApproval) needsFinanceUpdate('Expense approval');
    if (!approver(context)) throw fail('Only an academy admin or Finance can approve or reject expenses.', 403);
    const current = await expenseInScope(context, body.expenseId);
    const decision = body.decision === 'approve' ? 'approved' : body.decision === 'reject' ? 'rejected' : v.invalid('Decision must be approve or reject.');
    const reason = decision === 'rejected' ? v.requiredText(body.reason, 'Reason for rejecting', { min: 5, max: 300 }) : null;
    if (current.is_void) throw fail('A voided expense cannot be approved or rejected.', 409);
    if (current.approval_status !== 'pending') throw fail(`This expense is already ${current.approval_status}.`, 409);
    if (current.created_by === context.actorId && !isAdmin(context)) throw fail('An expense needs a second person to approve it: ask an academy admin or another Finance user.', 403);
    await withTransaction(async tx => {
        await tx.query(
            `UPDATE billing.expenses SET approval_status = $2, approved_by = $3, approved_at = clock_timestamp(), rejection_reason = $4, updated_at = clock_timestamp()
             WHERE expense_id = $1 AND approval_status = 'pending'`, [current.expense_id, decision, context.actorId, reason]);
        await writeAudit(tx, { tenantId: context.tenantId, actorId: context.actorId, action: `expense.${decision}`, entityType: 'expense', entityId: current.expense_id, details: { reason } });
    });
    if (current.created_by) {
        await emitNotification({
            tenantId: context.tenantId, branchId: current.branch_id, module: 'expenses', eventType: `expense.${decision}`,
            title: decision === 'approved' ? 'Expense approved' : 'Expense rejected', message: `${current.title}: ${money(Number(current.amount))}${reason ? `. ${reason}` : ''}`,
            entityType: 'expense', entityId: current.expense_id, link: '/dashboard/expenses', createdBy: context.actorId, recipientUserIds: [current.created_by],
        });
    }
    return { expenseId: current.expense_id, approvalStatus: decision };
}

// ---------------------------------------------------------------- facility bookings

export async function recordBookingPayment(context: RequestContext, body: Record<string, unknown>) {
    if (!(await financeSchema()).bookingPayments) needsFinanceUpdate('Booking payments');
    const bookingId = v.uuid(body.bookingId, 'Booking') as string;
    const undo = body.undo === true;
    const [b] = await query<{ booking_id: string; amount: string; status: string; payment_status: string; branch_id: string | null; booked_for: string; booking_date: string }>(
        `SELECT b.booking_id, b.amount::text, b.status, b.payment_status, f.branch_id, b.booked_for, b.booking_date::text
         FROM activities.facility_bookings b JOIN activities.facilities f ON f.facility_id = b.facility_id
         WHERE b.tenant_id = $1 AND b.booking_id = $2`, [context.tenantId, bookingId]);
    if (!b || (context.restrictedBranchId && b.branch_id !== context.restrictedBranchId)) throw fail('Booking not found.', 404);
    if (undo) {
        if (b.payment_status !== 'paid') throw fail('This booking is not marked as paid.', 409);
        const reason = v.requiredText(body.reason, 'Reason', { min: 5, max: 200 });
        await withTransaction(async tx => {
            await tx.query(`UPDATE activities.facility_bookings SET payment_status = 'unpaid', paid_on = NULL, payment_method = NULL, payment_reference = NULL WHERE booking_id = $1`, [bookingId]);
            await writeAudit(tx, { tenantId: context.tenantId, actorId: context.actorId, action: 'booking.payment_undone', entityType: 'facility_booking', entityId: bookingId, details: { reason } });
        });
        return { bookingId, paymentStatus: 'unpaid' };
    }
    if (b.status === 'cancelled') throw fail('A cancelled booking cannot be paid.', 409);
    if (!(Number(b.amount) > 0)) throw fail('This booking has no charge.', 409);
    if (b.payment_status === 'paid') throw fail('This booking is already paid.', 409);
    const method = v.requiredText(body.method, 'Payment method', { max: 30 });
    if (!['Cash', 'UPI', 'Bank Transfer', 'Cheque', 'Card', 'Other'].includes(method)) v.invalid('Payment method must be Cash, UPI, Bank Transfer, Cheque, Card or Other.');
    const reference = v.text(body.reference, 'Reference', { max: 100, optional: true });
    const today = await academyToday({ query }, context.tenantId);
    const paidOn = (v.date(body.paidOn, 'Paid on', { optional: true }) as string | null) ?? today;
    if (paidOn > today) v.invalid('Paid on cannot be in the future.');
    await withTransaction(async tx => {
        await tx.query(`UPDATE activities.facility_bookings SET payment_status = 'paid', paid_on = $2::date, payment_method = $3, payment_reference = $4 WHERE booking_id = $1 AND payment_status = 'unpaid'`,
            [bookingId, paidOn, method, reference]);
        await writeAudit(tx, { tenantId: context.tenantId, actorId: context.actorId, action: 'booking.paid', entityType: 'facility_booking', entityId: bookingId, details: { amount: b.amount, method, reference, paidOn } });
    });
    return { bookingId, paymentStatus: 'paid' };
}

// ---------------------------------------------------------------- invoice email and reminders

async function invoiceFor(context: RequestContext, invoiceId: string) {
    const [inv] = await query<{ invoice_id: string; invoice_number: string; designation: string; due_date: string; total: string; paid: string; balance: string; status: string;
        student_id: string; student: string; branch_id: string | null; org_name: string; slug: string; currency: string }>(
        `SELECT i.invoice_id, i.invoice_number, i.designation, i.due_date::text, i.total_amount::text AS total, i.paid_amount::text AS paid,
                i.balance_amount::text AS balance, i.status, s.student_id, btrim(s.first_name || ' ' || s.last_name) AS student, s.branch_id,
                o.name AS org_name, o.slug, o.currency
         FROM billing.invoices i JOIN academics.students s ON s.student_id = i.student_id JOIN tenant.organizations o ON o.tenant_id = i.tenant_id
         WHERE i.tenant_id = $1 AND i.invoice_id = $2`, [context.tenantId, invoiceId]);
    if (!inv || (context.restrictedBranchId && inv.branch_id !== context.restrictedBranchId)) throw fail('Invoice not found.', 404);
    return inv;
}

/** Emails an invoice summary to the student's guardians (their email on the guardian record). */
export async function emailInvoice(context: RequestContext, body: Record<string, unknown>) {
    const inv = await invoiceFor(context, v.uuid(body.invoiceId, 'Invoice') as string);
    if (inv.status === 'void') throw fail('A cancelled invoice cannot be emailed.', 409);
    const portalUrl = v.text(body.portalUrl, 'Portal URL', { max: 300, optional: true });
    if (portalUrl && !/^https?:\/\/\S+$/i.test(portalUrl)) v.invalid('Portal URL must be an http(s) address.');
    const guardians = await query<{ email: string; name: string }>(
        `SELECT DISTINCT lower(g.email) AS email, btrim(g.first_name || ' ' || g.last_name) AS name
         FROM academics.student_guardian_links l JOIN academics.guardians g ON g.guardian_id = l.guardian_id
         WHERE l.tenant_id = $1 AND l.student_id = $2 AND g.email IS NOT NULL AND g.email <> ''`, [context.tenantId, inv.student_id]);
    if (guardians.length === 0) throw fail('No parent of this student has an email address.', 409);
    if (!isEmailConfigured()) throw fail('Sending email is not set up for this server yet. Download the PDF and share it instead.', 503);
    for (const g of guardians) {
        await sendMail({
            to: g.email,
            subject: `${inv.org_name}: invoice ${inv.invoice_number} for ${inv.student}`,
            text: [
                `Dear ${g.name},`, '',
                `Here is the invoice from ${inv.org_name} for ${inv.student}.`, '',
                `Invoice     : ${inv.invoice_number}`,
                `For         : ${inv.designation}`,
                `Due date    : ${inv.due_date}`,
                `Total       : ${inv.currency} ${money(Number(inv.total))}`,
                `Paid        : ${inv.currency} ${money(Number(inv.paid))}`,
                `Outstanding : ${inv.currency} ${money(Number(inv.balance))}`,
                ...(portalUrl ? ['', `Pay or download it in the parent portal: ${academySignInUrl(portalUrl, inv.slug)}`] : []),
                '', `Regards,`, inv.org_name,
            ].join('\n'),
        });
    }
    await writeAudit({ query }, { tenantId: context.tenantId, actorId: context.actorId, action: 'invoice.emailed', entityType: 'invoice', entityId: inv.invoice_id, details: { recipients: guardians.length } });
    return { sent: guardians.length };
}

/**
 * Fee reminders to parents in the portal (and by email with `email: true` when email is set up): the invoices given, or
 * every open invoice of a kind ('overdue', 'due_soon' = due within 7 days). One reminder per invoice per day.
 */
export async function sendReminders(context: RequestContext, body: Record<string, unknown>) {
    const today = await academyToday({ query }, context.tenantId);
    const ids = Array.isArray(body.invoiceIds) ? body.invoiceIds.map(id => v.uuid(id, 'Invoice') as string) : null;
    if (ids && (ids.length === 0 || ids.length > 200)) v.invalid('Choose between 1 and 200 invoices.');
    const kind = ids ? null : body.kind === 'overdue' || body.kind === 'due_soon' ? body.kind : v.invalid('Choose the invoices, or a kind: overdue or due_soon.');
    const rows = await query<{ invoice_id: string; invoice_number: string; student_id: string; student: string; due_date: string; balance: string; currency: string; org_name: string; overdue: boolean }>(
        `SELECT i.invoice_id, i.invoice_number, i.student_id, btrim(s.first_name || ' ' || s.last_name) AS student, i.due_date::text, i.balance_amount::text AS balance,
                o.currency, o.name AS org_name, i.due_date < $3::date AS overdue
         FROM billing.invoices i JOIN academics.students s ON s.student_id = i.student_id JOIN tenant.organizations o ON o.tenant_id = i.tenant_id
         WHERE i.tenant_id = $1 AND i.status NOT IN ('void', 'cancelled', 'draft') AND COALESCE(i.overdue_status, '') NOT IN ('waived', 'cancelled')
           AND i.balance_amount > 0 AND ($2::uuid IS NULL OR s.branch_id = $2::uuid)
           AND ($4::uuid[] IS NULL OR i.invoice_id = ANY($4::uuid[]))
           AND ($5::text IS NULL OR ($5 = 'overdue' AND i.due_date < $3::date) OR ($5 = 'due_soon' AND i.due_date BETWEEN $3::date AND $3::date + 7))
         ORDER BY i.due_date LIMIT 200`, [context.tenantId, context.branchId, today, ids, kind]);
    const emailing = body.email === true && isEmailConfigured();
    let notified = 0, emailed = 0;
    for (const r of rows) {
        const message = r.overdue
            ? `${r.student}'s fee ${r.invoice_number} of ${r.currency} ${money(Number(r.balance))} was due on ${r.due_date} and is overdue. Please pay it in the parent portal.`
            : `${r.student}'s fee ${r.invoice_number} of ${r.currency} ${money(Number(r.balance))} is due on ${r.due_date}.`;
        const id = await notifyGuardians({
            tenantId: context.tenantId, studentIds: [r.student_id], page: 'fees', module: 'invoices', eventType: r.overdue ? 'invoice.overdue.parent' : 'invoice.due_soon.parent',
            title: r.overdue ? 'Fee overdue' : 'Fee due soon', message, entityType: 'invoice', entityId: r.invoice_id, createdBy: context.actorId,
            priority: r.overdue ? 'high' : 'normal', dedupeKey: `fee-reminder-${r.invoice_id}-${today}`,
        });
        if (id) notified++;
        if (emailing) {
            const to = await query<{ email: string }>(
                `SELECT DISTINCT lower(g.email) AS email FROM academics.student_guardian_links l JOIN academics.guardians g ON g.guardian_id = l.guardian_id
                 WHERE l.tenant_id = $1 AND l.student_id = $2 AND g.email IS NOT NULL AND g.email <> ''`, [context.tenantId, r.student_id]);
            for (const t of to) {
                await sendMail({ to: t.email, subject: `${r.org_name}: fee reminder ${r.invoice_number}`, text: `${message}\n\nRegards,\n${r.org_name}` });
                emailed++;
            }
        }
    }
    return { invoices: rows.length, notified, emailed, emailAvailable: isEmailConfigured() };
}
