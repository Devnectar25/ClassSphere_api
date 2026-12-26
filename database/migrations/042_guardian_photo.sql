-- Migration 042: a photo for each parent / guardian (an image data URL, resized in the browser before upload).
-- Safe to run more than once. The API works before this runs (photos are then refused with a clear message).
ALTER TABLE academics.guardians ADD COLUMN IF NOT EXISTS photo TEXT;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'guardians_photo_check') THEN
        ALTER TABLE academics.guardians ADD CONSTRAINT guardians_photo_check
            CHECK (photo IS NULL OR (photo LIKE 'data:image/%' AND length(photo) <= 3000000));
    END IF;
END $$;
