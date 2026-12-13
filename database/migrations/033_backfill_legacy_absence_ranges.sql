-- Older clients created one row per day without storing a shared request ID.
-- Recover only tight, contiguous submission bursts with the same request details.
WITH single_date_rows AS (
    SELECT ar.tenant_id, ar.request_group_id
    FROM academics.absence_requests ar
    GROUP BY ar.tenant_id, ar.request_group_id
    HAVING COUNT(*) = 1
), legacy_rows AS (
    SELECT ar.*
    FROM academics.absence_requests ar
    JOIN single_date_rows one_row
      ON one_row.tenant_id = ar.tenant_id AND one_row.request_group_id = ar.request_group_id
), candidate_ranges AS (
    SELECT tenant_id,
           student_id,
           requested_by_actor_id,
           reason,
           makeup_requested,
           status,
           DATE_TRUNC('minute', created_at) AS submission_minute,
           ARRAY_AGG(request_id) AS date_request_ids,
           MIN(request_id::text)::uuid AS logical_request_id
    FROM legacy_rows
    GROUP BY tenant_id, student_id, requested_by_actor_id, reason,
             makeup_requested, status, DATE_TRUNC('minute', created_at)
    HAVING COUNT(*) > 1
       AND COUNT(DISTINCT absence_date) = COUNT(*)
       AND MAX(absence_date) - MIN(absence_date) = COUNT(*) - 1
       AND MAX(created_at) - MIN(created_at) <= INTERVAL '1 second'
)
UPDATE academics.absence_requests ar
SET request_group_id = candidate.logical_request_id
FROM candidate_ranges candidate
WHERE ar.tenant_id = candidate.tenant_id
  AND ar.request_id = ANY(candidate.date_request_ids);
