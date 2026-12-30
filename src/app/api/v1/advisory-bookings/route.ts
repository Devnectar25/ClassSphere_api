import { refuseHiddenPage } from '@/lib/api/hidden-pages';
import { NextRequest } from 'next/server';
import { query } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { requireStudentInScope, studentIdsInScope, studentIdsVisible } from '@/lib/api/scope';
import { emitNotification } from '@/lib/notifications/service';

interface AdvisoryBooking {
    bookingId: string;
    studentId: string;
    studentName: string;
    enrollmentNumber: string | null;
    photoUrl: string | null;
    requesterName: string | null;
    slotAt: string;
    topic: string;
    status: string;
    createdAt: string;
}

export async function GET(req: NextRequest) {
    const context = await authorize(req, 'academics.read');
    if (context instanceof Response) return context;
    const hidden = refuseHiddenPage(context, req, 'advisory');
    if (hidden) return hidden;

    try {
        const scopedStudents = await studentIdsVisible(context); // Branch Managers: their branch only (QA BUG-P-03)
        const isInstructor = context.actorRole === 'Instructor';
        if (scopedStudents && scopedStudents.size === 0 && !isInstructor) return ok(context, []);

        const rows = await query<{
            booking_id: string;
            student_id: string;
            student_name: string;
            enrollment_number: string | null;
            photo_url: string | null;
            requester_name: string | null;
            slot_at: string;
            topic: string;
            status: string;
            created_at: string;
        }>(
            `SELECT ab.booking_id, ab.student_id,
                    concat_ws(' ', s.first_name, s.last_name) AS student_name,
                    s.enrollment_number,
                    s.profile->>'photo' AS photo_url,
                    requester.full_name AS requester_name,
                    ab.slot_at::text AS slot_at,
                    ab.topic, ab.status, ab.created_at::text AS created_at
             FROM engagement.advisory_bookings ab
             JOIN academics.students s ON s.student_id = ab.student_id AND s.tenant_id = ab.tenant_id
             LEFT JOIN identity_app.users requester ON requester.user_id = ab.requested_by_actor_id
             WHERE ab.tenant_id = $1
               AND (
                    ($2::uuid IS NOT NULL AND ab.mentor_user_id = $2::uuid)
                    OR ($2::uuid IS NULL AND ($3::uuid[] IS NULL OR ab.student_id = ANY($3::uuid[])))
                    OR ($2::uuid IS NOT NULL AND ab.mentor_user_id IS NULL
                        AND $3::uuid[] IS NOT NULL AND ab.student_id = ANY($3::uuid[]))
               )
             ORDER BY CASE ab.status WHEN 'requested' THEN 0 WHEN 'confirmed' THEN 1 ELSE 2 END,
                      ab.slot_at ASC, ab.created_at DESC`,
            [context.tenantId, isInstructor ? context.actorId : null, scopedStudents ? [...scopedStudents] : null]
        );

        const bookings: AdvisoryBooking[] = rows.map(row => ({
            bookingId: row.booking_id,
            studentId: row.student_id,
            studentName: row.student_name,
            enrollmentNumber: row.enrollment_number,
            photoUrl: row.photo_url,
            requesterName: row.requester_name,
            slotAt: row.slot_at,
            topic: row.topic,
            status: row.status,
            createdAt: row.created_at,
        }));

        return ok(context, bookings);
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function PATCH(req: NextRequest) {
    const context = await authorize(req, 'academics.read');
    if (context instanceof Response) return context;
    if (!['Instructor', 'Staff', 'BranchManager', 'TenantAdmin', 'PlatformAdmin'].includes(context.actorRole)) {
        return problem(context, req, 403, 'Forbidden', 'Only teaching staff and academy managers can respond to advisory requests.');
    }

    try {
        const body = await req.json();
        const bookingId = String(body?.bookingId || '');
        const nextStatus = String(body?.status || '');
        if (!bookingId || !['confirmed', 'cancelled'].includes(nextStatus)) {
            return problem(context, req, 400, 'Validation Error', 'bookingId and a status of confirmed or cancelled are required.');
        }

        const [booking] = await query<{
            booking_id: string;
            student_id: string;
            mentor_user_id: string | null;
            requested_by_actor_id: string;
            student_name: string;
            slot_at: string;
            slot_label: string;
            topic: string;
            status: string;
        }>(
            `SELECT ab.booking_id, ab.student_id, ab.mentor_user_id, ab.requested_by_actor_id,
                    concat_ws(' ', s.first_name, s.last_name) AS student_name,
                    ab.slot_at::text AS slot_at, ab.topic, ab.status,
                    -- How families read the time: the academy's clock, not the database server's (QA F7-10)
                    to_char(ab.slot_at AT TIME ZONE COALESCE(NULLIF(o.timezone, ''), 'Asia/Kolkata'), 'DD Mon YYYY, HH24:MI') AS slot_label
             FROM engagement.advisory_bookings ab
             JOIN academics.students s ON s.student_id = ab.student_id AND s.tenant_id = ab.tenant_id
             JOIN tenant.organizations o ON o.tenant_id = ab.tenant_id
             WHERE ab.tenant_id = $1 AND ab.booking_id = $2`,
            [context.tenantId, bookingId]
        );
        if (!booking) return problem(context, req, 404, 'Not Found', 'Advisory request not found.');
        if (booking.status !== 'requested') {
            return problem(context, req, 409, 'Conflict', 'This advisory request has already been answered.');
        }

        if (context.actorRole === 'Instructor') {
            const scopedStudents = await studentIdsInScope(context);
            const isAssignedCoach = booking.mentor_user_id === context.actorId;
            const canSeeUnassigned = booking.mentor_user_id === null && Boolean(scopedStudents?.has(booking.student_id));
            if (!isAssignedCoach && !canSeeUnassigned) {
                return problem(context, req, 403, 'Forbidden', 'This request is not assigned to you.');
            }
        } else {
            await requireStudentInScope(context, booking.student_id);
        }

        const [updated] = await query<{ status: string }>(
            `UPDATE engagement.advisory_bookings
             SET status = $3
             WHERE tenant_id = $1 AND booking_id = $2 AND status = 'requested'
             RETURNING status`,
            [context.tenantId, booking.booking_id, nextStatus]
        );
        if (!updated) return problem(context, req, 409, 'Conflict', 'This advisory request has already been answered.');

        const isConfirmed = nextStatus === 'confirmed';
        await emitNotification({
            tenantId: context.tenantId,
            module: 'advisory',
            eventType: isConfirmed ? 'advisory.confirmed' : 'advisory.cancelled',
            title: isConfirmed ? 'Advisory meeting confirmed' : 'Advisory request cancelled',
            message: isConfirmed
                ? `The advisory meeting for ${booking.student_name} on ${booking.slot_label} has been confirmed.`
                : `The advisory request for ${booking.student_name} on ${booking.slot_label} was cancelled by the academy.`,
            priority: 'normal',
            entityType: 'advisory_booking',
            entityId: booking.booking_id,
            link: '/portal?page=advisory',
            metadata: { bookingId: booking.booking_id, studentId: booking.student_id, status: nextStatus, topic: booking.topic },
            createdBy: context.actorId,
            recipientUserIds: [booking.requested_by_actor_id],
        });

        return ok(context, { bookingId: booking.booking_id, status: updated.status });
    } catch (err) {
        return fail(err, context, req);
    }
}
