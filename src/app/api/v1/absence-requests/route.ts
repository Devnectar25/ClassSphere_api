import { NextRequest } from 'next/server';
import { refuseHiddenPage } from '@/lib/api/hidden-pages';
import { query } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { requireStudentInScope, studentIdsVisible } from '@/lib/api/scope';
import { emitNotification } from '@/lib/notifications/service';

const RESPONDING_ROLES = ['Instructor', 'Staff', 'BranchManager', 'TenantAdmin', 'PlatformAdmin'];

export async function GET(req: NextRequest) {
    const context = await authorize(req, 'academics.read');
    if (context instanceof Response) return context;
    // Absence requests are half of the Parent Requests page, which Finance does not use (QA-A-16 retest)
    const hidden = refuseHiddenPage(context, req, 'advisory');
    if (hidden) return hidden;
    try {
        // Staff and Instructors: their batches; Branch Managers: their branch; admins: everyone (QA BUG-P-02/P-03)
        const scopedStudents = await studentIdsVisible(context);
        if (scopedStudents && scopedStudents.size === 0) return ok(context, []);
        const rows = await query<{
            request_id: string; student_id: string; student_name: string; enrollment_number: string | null;
            photo_url: string | null; from_date: string; to_date: string; reason: string; status: string;
            makeup_requested: boolean; requester_name: string | null; created_at: string;
        }>(
            `SELECT ar.request_group_id AS request_id, ar.student_id,
                    concat_ws(' ', s.first_name, s.last_name) AS student_name,
                    s.enrollment_number, s.profile->>'photo' AS photo_url,
                    MIN(ar.absence_date)::text AS from_date,
                    MAX(ar.absence_date)::text AS to_date,
                    MAX(ar.reason) AS reason,
                    CASE
                        WHEN BOOL_AND(ar.status = 'submitted') THEN 'submitted'
                        WHEN BOOL_AND(ar.status = 'approved') THEN 'approved'
                        WHEN BOOL_AND(ar.status = 'rejected') THEN 'rejected'
                        ELSE 'mixed'
                    END AS status,
                    BOOL_OR(ar.makeup_requested) AS makeup_requested,
                    COALESCE(NULLIF(guardian.full_name, ''), requester.full_name) AS requester_name,
                    MIN(ar.created_at)::text AS created_at
             FROM academics.absence_requests ar
             JOIN academics.students s ON s.student_id = ar.student_id AND s.tenant_id = ar.tenant_id
             LEFT JOIN identity_app.users requester ON requester.user_id = ar.requested_by_actor_id
             LEFT JOIN LATERAL (
                 SELECT concat_ws(' ', NULLIF(BTRIM(g.first_name), ''), NULLIF(BTRIM(g.last_name), '')) AS full_name
                 FROM academics.guardians g
                 JOIN academics.student_guardian_links link
                   ON link.tenant_id = g.tenant_id AND link.guardian_id = g.guardian_id
                  AND link.student_id = ar.student_id
                 WHERE g.tenant_id = ar.tenant_id AND g.user_id = ar.requested_by_actor_id
                 ORDER BY link.is_primary DESC, g.created_at ASC
                 LIMIT 1
             ) guardian ON TRUE
             WHERE ar.tenant_id = $1 AND ($2::uuid[] IS NULL OR ar.student_id = ANY($2::uuid[]))
             GROUP BY ar.request_group_id, ar.student_id, s.first_name, s.last_name,
                      s.enrollment_number, s.profile, guardian.full_name, requester.full_name
             ORDER BY CASE WHEN BOOL_AND(ar.status = 'submitted') THEN 0 ELSE 1 END,
                      MIN(ar.absence_date) ASC, MIN(ar.created_at) DESC`,
            [context.tenantId, scopedStudents ? [...scopedStudents] : null]
        );
        return ok(context, rows.map(row => ({
            requestId: row.request_id, studentId: row.student_id, studentName: row.student_name,
            enrollmentNumber: row.enrollment_number, photoUrl: row.photo_url,
            fromDate: row.from_date, toDate: row.to_date, reason: row.reason,
            status: row.status, makeupRequested: row.makeup_requested,
            requesterName: row.requester_name, createdAt: row.created_at,
        })));
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function PATCH(req: NextRequest) {
    const context = await authorize(req, 'academics.read');
    if (context instanceof Response) return context;
    if (!RESPONDING_ROLES.includes(context.actorRole)) {
        return problem(context, req, 403, 'Forbidden', 'Only coaches and academy staff can respond to absence requests.');
    }
    try {
        const body = await req.json();
        const requestId = String(body?.requestId || '');
        const nextStatus = String(body?.status || '');
        if (!requestId || !['approved', 'rejected'].includes(nextStatus)) {
            return problem(context, req, 400, 'Validation Error', 'requestId and a status of approved or rejected are required.');
        }
        const [absence] = await query<{
            request_id: string; student_id: string; requested_by_actor_id: string; student_name: string;
            guardian_user_id: string | null; from_date: string; to_date: string; reason: string; status: string;
        }>(
            `SELECT ar.request_group_id AS request_id, ar.student_id,
                    MIN(ar.requested_by_actor_id::text)::uuid AS requested_by_actor_id,
                    concat_ws(' ', s.first_name, s.last_name) AS student_name,
                    guardian.user_id AS guardian_user_id,
                    MIN(ar.absence_date)::text AS from_date, MAX(ar.absence_date)::text AS to_date,
                    MAX(ar.reason) AS reason,
                    CASE
                        WHEN BOOL_AND(ar.status = 'submitted') THEN 'submitted'
                        WHEN BOOL_AND(ar.status = 'approved') THEN 'approved'
                        WHEN BOOL_AND(ar.status = 'rejected') THEN 'rejected'
                        ELSE 'mixed'
                    END AS status
             FROM academics.absence_requests ar
             JOIN academics.students s ON s.student_id = ar.student_id AND s.tenant_id = ar.tenant_id
             LEFT JOIN LATERAL (
                 SELECT g.user_id
                 FROM academics.guardians g
                 JOIN academics.student_guardian_links link
                   ON link.tenant_id = g.tenant_id AND link.guardian_id = g.guardian_id
                  AND link.student_id = ar.student_id
                 WHERE g.tenant_id = ar.tenant_id AND g.user_id = ar.requested_by_actor_id
                 ORDER BY link.is_primary DESC, g.created_at ASC
                 LIMIT 1
             ) guardian ON TRUE
             WHERE ar.tenant_id = $1 AND ar.request_group_id = $2
             GROUP BY ar.request_group_id, ar.student_id, s.first_name, s.last_name, guardian.user_id`,
            [context.tenantId, requestId]
        );
        if (!absence) return problem(context, req, 404, 'Not Found', 'Absence request not found.');
        await requireStudentInScope(context, absence.student_id);
        if (absence.status !== 'submitted') return problem(context, req, 409, 'Conflict', 'This absence request has already been answered.');
        const updated = await query<{ request_id: string; decision_date: string }>(
            `UPDATE academics.absence_requests SET status = $3
             WHERE tenant_id = $1 AND request_group_id = $2 AND status = 'submitted'
               AND NOT EXISTS (
                   SELECT 1 FROM academics.absence_requests other
                   WHERE other.tenant_id = $1 AND other.request_group_id = $2 AND other.status <> 'submitted'
               )
             RETURNING request_id, CURRENT_DATE::text AS decision_date`,
            [context.tenantId, requestId, nextStatus]
        );
        if (updated.length === 0) return problem(context, req, 409, 'Conflict', 'This absence request has already been answered.');
        const approved = nextStatus === 'approved';
        const decisionDate = updated[0].decision_date;
        const dateRange = absence.from_date === absence.to_date
            ? absence.from_date
            : `${absence.from_date} – ${absence.to_date}`;
        await emitNotification({
            tenantId: context.tenantId, module: 'attendance',
            eventType: approved ? 'absence.approved' : 'absence.rejected',
            // A refusal by the academy is 'not approved', not 'cancelled' (which reads as if the parent withdrew it) (QA DQ-7)
            title: approved ? 'Absence request confirmed' : 'Absence request not approved',
            message: `Your absence request ${approved ? 'has been confirmed' : 'was not approved by the academy'}. Student: ${absence.student_name}. Date: ${dateRange}. Decision date: ${decisionDate}.`,
            priority: 'normal', entityType: 'absence_request', entityId: absence.request_id,
            link: `/portal?absenceRequestId=${encodeURIComponent(absence.request_id)}&studentId=${encodeURIComponent(absence.student_id)}`,
            metadata: { requestId: absence.request_id, studentId: absence.student_id, studentName: absence.student_name, fromDate: absence.from_date, toDate: absence.to_date, decisionDate, status: nextStatus },
            dedupeKey: `absence-decision:${absence.request_id}:${nextStatus}`,
            createdBy: context.actorId, recipientUserIds: absence.guardian_user_id ? [absence.guardian_user_id] : [],
        });
        return ok(context, { requestId: absence.request_id, status: nextStatus });
    } catch (err) {
        return fail(err, context, req);
    }
}
