-- ============================================================================
-- ClassSphere Migration: 047_finance_panel.sql
-- Finance Panel: what the existing billing tables had no place for. Every other figure of the panel is read from the
-- tables that already hold it (invoices, payments, payment_orders, credit_ledger, expenses, salary_payouts,
-- memberships), so no financial record is copied.
--   1. billing.refunds: money returned to a payer, against one recorded payment (request → approve/reject → processed).
--      Contra-revenue: the payment row is never edited, the invoice stays settled, and a refund is not an expense.
--   2. billing.expenses: approval (an expense counts as a cost once approved) and a receipt / attachment link.
--      Existing rows, payroll and tournament expenses are approved.
--   3. activities.facility_bookings: payment status, so a paid booking counts as revenue (as memberships do since 038).
--   4. billing.invoices: one invoice per one-off charge (tournament / event entry, rental) per academy, so the same
--      charge is never billed twice. Only those keys: a billing cycle gives all its invoices one key on purpose.
-- Idempotent. No existing row is changed except the new columns' defaults.
-- ============================================================================

CREATE TABLE IF NOT EXISTS billing.refunds (
    refund_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenant.organizations(tenant_id) ON DELETE CASCADE,
    refund_number VARCHAR(30) NOT NULL,
    payment_id UUID NOT NULL REFERENCES billing.payments(payment_id) ON DELETE RESTRICT,
    invoice_id UUID NOT NULL REFERENCES billing.invoices(invoice_id) ON DELETE RESTRICT,
    student_id UUID NOT NULL REFERENCES academics.students(student_id) ON DELETE RESTRICT,
    branch_id UUID REFERENCES tenant.branches(branch_id) ON DELETE SET NULL,
    amount NUMERIC(12, 2) NOT NULL CHECK (amount > 0),
    reason VARCHAR(300) NOT NULL CHECK (length(btrim(reason)) >= 5),
    status VARCHAR(20) NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'approved', 'rejected', 'processed')),
    requested_by UUID NOT NULL,
    requested_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    decided_by UUID,
    decided_at TIMESTAMPTZ,
    decision_note VARCHAR(300),
    refund_method VARCHAR(30),
    refund_reference VARCHAR(100),
    processed_by UUID,
    processed_on DATE,
    processed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (tenant_id, refund_number),
    CHECK ((status = 'processed') = (processed_at IS NOT NULL)),
    CHECK (status = 'requested' OR decided_at IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_refunds_tenant_status ON billing.refunds (tenant_id, status, requested_at DESC);
CREATE INDEX IF NOT EXISTS idx_refunds_payment ON billing.refunds (payment_id);
CREATE INDEX IF NOT EXISTS idx_refunds_invoice ON billing.refunds (invoice_id);
CREATE INDEX IF NOT EXISTS idx_refunds_student ON billing.refunds (student_id);

ALTER TABLE billing.expenses ADD COLUMN IF NOT EXISTS approval_status VARCHAR(20) NOT NULL DEFAULT 'approved';
ALTER TABLE billing.expenses ADD COLUMN IF NOT EXISTS approved_by UUID;
ALTER TABLE billing.expenses ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ;
ALTER TABLE billing.expenses ADD COLUMN IF NOT EXISTS rejection_reason VARCHAR(300);
ALTER TABLE billing.expenses ADD COLUMN IF NOT EXISTS attachment_url TEXT;
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_expenses_approval_status') THEN
        ALTER TABLE billing.expenses ADD CONSTRAINT ck_expenses_approval_status
            CHECK (approval_status IN ('pending', 'approved', 'rejected'));
    END IF;
END $$;

ALTER TABLE activities.facility_bookings ADD COLUMN IF NOT EXISTS payment_status VARCHAR(10) NOT NULL DEFAULT 'unpaid';
ALTER TABLE activities.facility_bookings ADD COLUMN IF NOT EXISTS paid_on DATE;
ALTER TABLE activities.facility_bookings ADD COLUMN IF NOT EXISTS payment_method VARCHAR(30);
ALTER TABLE activities.facility_bookings ADD COLUMN IF NOT EXISTS payment_reference VARCHAR(100);
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_bookings_payment') THEN
        ALTER TABLE activities.facility_bookings ADD CONSTRAINT ck_bookings_payment
            CHECK (payment_status IN ('unpaid', 'paid') AND ((payment_status = 'paid') = (paid_on IS NOT NULL)));
    END IF;
END $$;

-- One invoice per one-off charge key per academy (keys of lib/billing/charge-invoice.ts and lib/activities/tournaments.ts).
-- Created only when no academy already has two such invoices with one key (then it is left for a person to resolve,
-- and the code's own check-then-insert still applies).
DO $$
BEGIN
    IF to_regclass('billing.uq_invoices_charge_key') IS NULL AND NOT EXISTS (
        SELECT 1 FROM billing.invoices WHERE idempotency_key ~ '^(tournament-entry|event-entry|rental)-'
        GROUP BY tenant_id, idempotency_key HAVING count(*) > 1
    ) THEN
        CREATE UNIQUE INDEX uq_invoices_charge_key ON billing.invoices (tenant_id, idempotency_key)
            WHERE idempotency_key ~ '^(tournament-entry|event-entry|rental)-';
    END IF;
END $$;
