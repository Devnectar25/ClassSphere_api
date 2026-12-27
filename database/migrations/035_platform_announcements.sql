-- 035: platform.announcements, used by platform.fn_announcements_list / fn_announcement_upsert / fn_announcement_action
-- (database/functions/009_platform_admin_functions.sql) but never created before. Columns are exactly those the
-- functions read and write.
CREATE TABLE IF NOT EXISTS platform.announcements (
    announcement_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    target_audience TEXT NOT NULL DEFAULT 'all',
    start_date TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    expiry_date TIMESTAMPTZ,
    -- Values written by the functions: draft, published, scheduled, deactivated ('expired' is derived when listing)
    status TEXT NOT NULL DEFAULT 'published',
    created_by UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS idx_platform_announcements_created ON platform.announcements (created_at DESC);
