-- ============================================================================
-- ClassSphere Migration: 016_verify_existing_users.sql
-- Auto-verify email and phone for users that existed when this migration was added
-- (21 Nov 2026). Migrations re-run on every `db:migrate`; without the cutoff, every
-- later sign-up that had not verified yet was marked verified.
-- ============================================================================

UPDATE identity_app.users
SET email_verified_at = COALESCE(email_verified_at, created_at, clock_timestamp())
WHERE email IS NOT NULL AND email_verified_at IS NULL AND created_at < TIMESTAMPTZ '2026-11-21 14:47:28+00';

UPDATE identity_app.users
SET phone_verified_at = COALESCE(phone_verified_at, created_at, clock_timestamp())
WHERE phone IS NOT NULL AND phone_verified_at IS NULL AND created_at < TIMESTAMPTZ '2026-11-21 14:47:28+00';
