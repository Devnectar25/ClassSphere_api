-- ============================================================================
-- ClassSphere Migration: 017_registrations_lifecycle.sql
-- Learner Registrations Lifecycle, Statuses & Indexes
-- ============================================================================

-- (Removed) This file used to reassign every 'enrolled' enrollment a made-up lifecycle status
-- (confirmed / pending / … / rejected by date order) so the filter tabs had data. Migrations
-- re-run on every `db:migrate`, so it kept overwriting real enrollments. Statuses are only
-- changed by the application now.

CREATE INDEX IF NOT EXISTS idx_enrollments_status ON academics.enrollments(status);
CREATE INDEX IF NOT EXISTS idx_enrollments_tenant ON academics.enrollments(tenant_id);
CREATE INDEX IF NOT EXISTS idx_enrollments_student ON academics.enrollments(student_id);
CREATE INDEX IF NOT EXISTS idx_enrollments_batch ON academics.enrollments(batch_id);
