-- Migration 044: tournament matches may have a match type typed in ("Other" in the match form), not only the fixed list
-- (league, quarter_final, semi_final, final, friendly, round). The type is free text of 1–60 characters, as the API checks.
-- Only relaxes a rule and widens a column; no rows change. Safe to run more than once.
ALTER TABLE activities.events ALTER COLUMN match_type TYPE VARCHAR(60);

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'events_match_type_check') THEN
        ALTER TABLE activities.events DROP CONSTRAINT events_match_type_check;
    END IF;
    ALTER TABLE activities.events ADD CONSTRAINT events_match_type_check
        CHECK (match_type IS NULL OR length(btrim(match_type)) BETWEEN 1 AND 60);
END $$;
