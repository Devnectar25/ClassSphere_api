-- ============================================================================
-- ClassSphere Migration: 046_event_course_batch.sql
-- Optional program/course and batch scoping on scheduled events (performances,
-- recitals, exhibitions, gradings, tournaments).
-- Idempotent.
-- ============================================================================

ALTER TABLE activities.events ADD COLUMN IF NOT EXISTS course_id UUID;
ALTER TABLE activities.events ADD COLUMN IF NOT EXISTS batch_id UUID;

CREATE INDEX IF NOT EXISTS ix_events_course ON activities.events (course_id) WHERE course_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_events_batch ON activities.events (batch_id) WHERE batch_id IS NOT NULL;
