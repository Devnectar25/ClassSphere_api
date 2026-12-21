-- ============================================================================
-- ClassSphere Migration: 013_academies_management.sql
-- Academies Management: documents, location fields, suspension metadata,
-- Development accounts live in database/seed/001_dev_seed.sql (npm run db:seed).
-- Idempotent.
-- ============================================================================

-- 1. Ensure columns exist on tenant.organizations
ALTER TABLE tenant.organizations
ADD COLUMN IF NOT EXISTS verification_status VARCHAR(30) DEFAULT 'pending',
ADD COLUMN IF NOT EXISTS rejection_reason TEXT,
ADD COLUMN IF NOT EXISTS commission_rate NUMERIC(5,2) DEFAULT 10.00,
ADD COLUMN IF NOT EXISTS documents JSONB DEFAULT '[]'::jsonb,
ADD COLUMN IF NOT EXISTS cover_image TEXT,
ADD COLUMN IF NOT EXISTS description TEXT,
ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMPTZ,
ADD COLUMN IF NOT EXISTS suspended_by UUID;

CREATE INDEX IF NOT EXISTS ix_organizations_verification ON tenant.organizations (verification_status);
CREATE INDEX IF NOT EXISTS ix_organizations_status ON tenant.organizations (status);

-- 2. Ensure location columns on tenant.branches
ALTER TABLE tenant.branches
ADD COLUMN IF NOT EXISTS city VARCHAR(100),
ADD COLUMN IF NOT EXISTS state VARCHAR(100),
ADD COLUMN IF NOT EXISTS pincode VARCHAR(20);

-- Populate location on primary branches from organization settings where missing
UPDATE tenant.branches b
SET city = COALESCE(NULLIF(b.city, ''), NULLIF(o.settings->>'city', '')),
    state = COALESCE(NULLIF(b.state, ''), NULLIF(o.settings->>'state', '')),
    pincode = COALESCE(NULLIF(b.pincode, ''), NULLIF(o.settings->>'pincode', ''))
FROM tenant.organizations o
WHERE b.tenant_id = o.tenant_id AND b.is_primary = true AND (b.city IS NULL OR b.city = '')
  AND NULLIF(o.settings->>'city', '') IS NOT NULL;

-- 3. (Removed) Invented 'verified' documents were attached to academies here on every migrate run.

