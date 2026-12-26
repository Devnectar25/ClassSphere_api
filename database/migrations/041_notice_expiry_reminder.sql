-- ClassSphere Migration: 041_notice_expiry_reminder.sql
-- A reminder before a notice expires: expiry_reminder_days = how many days before expires_at the people who
-- received the notice are reminded (1–7), NULL = no reminder. Sent once by the notification reminder sync
-- (src/lib/notifications/service.ts). Existing notices keep NULL, so nothing is sent for them unless edited.
-- Additive and idempotent.

ALTER TABLE engagement.notices ADD COLUMN IF NOT EXISTS expiry_reminder_days SMALLINT;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'notices_expiry_reminder_days_check') THEN
        ALTER TABLE engagement.notices ADD CONSTRAINT notices_expiry_reminder_days_check
            CHECK (expiry_reminder_days IS NULL OR expiry_reminder_days BETWEEN 1 AND 7);
    END IF;
END $$;

COMMENT ON COLUMN engagement.notices.expiry_reminder_days IS 'Remind the audience this many days before expires_at (1–7); NULL = no reminder';
