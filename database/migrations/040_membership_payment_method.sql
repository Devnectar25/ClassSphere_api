-- ClassSphere Migration: 040_membership_payment_method.sql
-- How a membership was paid: cash, UPI, card, bank transfer, cheque or online (the Razorpay checkout), plus a
-- reference (UPI / bank / cheque number, or the gateway payment id). Only set while the membership is paid;
-- a renewal clears both. Additive and idempotent; needs the matching functions/013_activity_functions.sql.

ALTER TABLE activities.memberships
    ADD COLUMN IF NOT EXISTS payment_method VARCHAR(20),
    ADD COLUMN IF NOT EXISTS payment_reference VARCHAR(100);

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'memberships_payment_method_check') THEN
        ALTER TABLE activities.memberships ADD CONSTRAINT memberships_payment_method_check
            CHECK (payment_method IS NULL OR payment_method IN ('cash', 'upi', 'card', 'bank_transfer', 'cheque', 'online'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'memberships_payment_method_when_paid') THEN
        ALTER TABLE activities.memberships ADD CONSTRAINT memberships_payment_method_when_paid
            CHECK ((payment_method IS NULL AND payment_reference IS NULL) OR payment_status = 'paid');
    END IF;
END $$;

COMMENT ON COLUMN activities.memberships.payment_method IS 'cash | upi | card | bank_transfer | cheque | online; null when unpaid or not recorded';
COMMENT ON COLUMN activities.memberships.payment_reference IS 'Transaction / cheque number or gateway payment id';
