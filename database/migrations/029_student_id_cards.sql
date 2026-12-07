-- 029_student_id_cards.sql
-- Digital Student ID Card Management System

CREATE TABLE IF NOT EXISTS academics.student_id_cards (
    card_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenant.organizations(tenant_id) ON DELETE CASCADE,
    student_id UUID NOT NULL REFERENCES academics.students(student_id) ON DELETE CASCADE,
    enrollment_id UUID REFERENCES academics.enrollments(enrollment_id) ON DELETE SET NULL,
    card_number VARCHAR(64) NOT NULL,
    verification_token VARCHAR(128) NOT NULL UNIQUE,
    issue_date DATE NOT NULL DEFAULT CURRENT_DATE,
    expiry_date DATE NOT NULL,
    academic_session VARCHAR(40),
    status VARCHAR(24) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'active', 'expired', 'suspended', 'replaced', 'revoked')),
    missing_fields JSONB NOT NULL DEFAULT '[]'::jsonb,
    version INT NOT NULL DEFAULT 1,
    replaced_by_card_id UUID REFERENCES academics.student_id_cards(card_id) ON DELETE SET NULL,
    status_reason TEXT,
    created_by UUID REFERENCES identity_app.users(user_id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (tenant_id, card_number)
);

CREATE INDEX IF NOT EXISTS idx_student_id_cards_tenant_student
    ON academics.student_id_cards (tenant_id, student_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_student_id_cards_token
    ON academics.student_id_cards (verification_token);

CREATE INDEX IF NOT EXISTS idx_student_id_cards_tenant_status
    ON academics.student_id_cards (tenant_id, status);

