-- 037: optional banner image for an achievement (shown across the top of its card; the student's photo stays in photo_file_key).
-- Stored like the photo: a data:image/… upload or an http(s) URL.
ALTER TABLE engagement.achievements ADD COLUMN IF NOT EXISTS banner_file_key TEXT;
