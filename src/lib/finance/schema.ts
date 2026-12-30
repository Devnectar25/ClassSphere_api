import { query } from '@/lib/db/db';
import type { Queryable } from '@/lib/billing/credit-ledger';

/**
 * Which parts of the finance database update (migration 047_finance_panel) this database has. Until it is applied the
 * Finance Panel still shows every figure the older tables hold; refunds, expense approval and booking payments answer
 * 409 instead of failing, and existing pages keep working.
 */
export interface FinanceSchema { refunds: boolean; expenseApproval: boolean; bookingPayments: boolean }

let cached: { at: number; value: FinanceSchema } | null = null;

/** `db`: the transaction to ask through when called inside one (another connection would wait for it). */
export async function financeSchema(db: Queryable = { query }): Promise<FinanceSchema> {
    const complete = cached && cached.value.refunds && cached.value.expenseApproval && cached.value.bookingPayments;
    if (cached && (complete || Date.now() - cached.at < 60_000)) return cached.value;
    const [r] = await db.query<{ refunds: boolean; expense_approval: boolean; booking_payments: boolean }>(
        `SELECT to_regclass('billing.refunds') IS NOT NULL AS refunds,
                EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'billing' AND table_name = 'expenses' AND column_name = 'approval_status') AS expense_approval,
                EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'activities' AND table_name = 'facility_bookings' AND column_name = 'payment_status') AS booking_payments`);
    cached = { at: Date.now(), value: { refunds: r.refunds, expenseApproval: r.expense_approval, bookingPayments: r.booking_payments } };
    return cached.value;
}

/** Thrown by an action whose table or column is not in this database yet. */
export function needsFinanceUpdate(what: string): never {
    throw Object.assign(new Error(`${what} needs the finance database update (migration 047), which has not been applied to this database yet.`), { status: 409 });
}
