-- 031_notifications.sql
-- Centralized, Role-Based, Tenant-Isolated Notification System

CREATE TABLE IF NOT EXISTS engagement.notifications (
    notification_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenant.organizations(tenant_id) ON DELETE CASCADE,
    branch_id UUID REFERENCES tenant.branches(branch_id) ON DELETE SET NULL,
    module VARCHAR(50) NOT NULL,
    event_type VARCHAR(80) NOT NULL,
    title VARCHAR(200) NOT NULL,
    message TEXT NOT NULL,
    priority VARCHAR(20) NOT NULL DEFAULT 'normal'
        CHECK (priority IN ('urgent', 'high', 'normal', 'low')),
    entity_type VARCHAR(50),
    entity_id VARCHAR(120),
    link VARCHAR(255),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    dedupe_key VARCHAR(255),
    created_by UUID REFERENCES identity_app.users(user_id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_engagement_notifications_dedupe
    ON engagement.notifications (tenant_id, dedupe_key)
    WHERE dedupe_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_engagement_notifications_tenant_created
    ON engagement.notifications (tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_engagement_notifications_tenant_module
    ON engagement.notifications (tenant_id, module, created_at DESC);

CREATE TABLE IF NOT EXISTS engagement.notification_recipients (
    recipient_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    notification_id UUID NOT NULL REFERENCES engagement.notifications(notification_id) ON DELETE CASCADE,
    tenant_id UUID NOT NULL REFERENCES tenant.organizations(tenant_id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES identity_app.users(user_id) ON DELETE CASCADE,
    is_read BOOLEAN NOT NULL DEFAULT FALSE,
    read_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (notification_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_notification_recipients_user_feed
    ON engagement.notification_recipients (tenant_id, user_id, is_read, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_notification_recipients_notif
    ON engagement.notification_recipients (notification_id);
