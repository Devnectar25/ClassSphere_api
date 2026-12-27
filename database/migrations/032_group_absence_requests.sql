-- Keep date rows from one submitted absence form linked as a single logical request.
ALTER TABLE academics.absence_requests
    ADD COLUMN IF NOT EXISTS request_group_id UUID;

-- Existing rows have no safe range relationship. Keep each one as its own request.
UPDATE academics.absence_requests
SET request_group_id = request_id
WHERE request_group_id IS NULL;

ALTER TABLE academics.absence_requests
    ALTER COLUMN request_group_id SET DEFAULT gen_random_uuid(),
    ALTER COLUMN request_group_id SET NOT NULL;

CREATE INDEX IF NOT EXISTS idx_absence_requests_group
    ON academics.absence_requests (tenant_id, request_group_id, absence_date);
