import { NextRequest } from 'next/server';
import { callFn, query } from '@/lib/db/db';
import { authorize, type RequestContext } from '@/lib/api/context';
import * as v from '@/lib/api/validate';
import { writeAudit } from '@/lib/billing/credit-ledger';
import { ok, fail, problem } from '@/lib/api/respond';
import { requireAssignedBatch, requireStudentInScope, staffScope, studentIdsInScope } from '@/lib/api/scope';
import { emitNotification, guardianUserIdsForNotice, notifyGuardians } from '@/lib/notifications/service';

/** Tells the parents who can see this notice in their portal (same audience rule as the portal itself). */
async function notifyParentsOfNotice(tenantId: string, actorId: string, notice: { noticeId: string; title: string; content: string; noticeType?: string | null; priority?: string | null }) {
    const userIds = await guardianUserIdsForNotice(tenantId, notice.noticeId).catch(() => []);
    if (userIds.length === 0) return;
    const kind = notice.noticeType === 'meeting' ? 'Meeting' : notice.noticeType === 'event' ? 'Event' : 'Notice';
    await notifyGuardians({
        tenantId, userIds, page: 'notices', module: 'notices', eventType: 'notice.published.parent',
        title: `${kind}: ${notice.title}`, message: String(notice.content ?? '').slice(0, 200),
        priority: notice.priority === 'urgent' ? 'urgent' : notice.priority === 'high' ? 'high' : 'normal',
        entityType: 'notice', entityId: notice.noticeId, createdBy: actorId,
        metadata: { noticeId: notice.noticeId, noticeType: notice.noticeType ?? 'notice' },
    });
}

const NOTICE_TYPES = ['announcement', 'notice', 'alert', 'event', 'meeting'];

/** The branch shared by all the chosen students, so an individual notice is announced only to that branch's staff. */
async function singleStudentBranch(tenantId: string, studentIds: string[]): Promise<string | null> {
    if (studentIds.length === 0) return null;
    const rows = await query<{ branch_id: string | null }>(
        `SELECT DISTINCT branch_id FROM academics.students WHERE tenant_id = $1 AND student_id::text = ANY($2::text[])`, [tenantId, studentIds]);
    return rows.length === 1 ? rows[0].branch_id : null;
}

/**
 * Notices & Circular Broadcasts API
 * Traceability: TDD Section 10.4, 15
 */
export async function GET(req: NextRequest) {
    const context = await authorize(req, 'academics.read');
    if (context instanceof Response) return context;
    try {
        const notices = await callFn<Array<{ noticeId: string }>>('engagement.fn_notice_list', context.tenantId, context.branchId);
        const scope = await staffScope(context);
        if (!scope) {
            if (!context.restrictedBranchId) return ok(context, notices);
            // Branch-restricted users: a notice saved without a branch still belongs to its batch's or students' branch.
            // Other people's drafts stay private to their author.
            const visible = await query<{ notice_id: string }>(
                `SELECT n.notice_id FROM engagement.notices n
                 LEFT JOIN academics.batches b ON b.batch_id = n.target_batch_id
                 WHERE n.tenant_id = $1
                   AND (n.author_actor_id = $2 OR (
                        n.status <> 'draft'
                        AND (COALESCE(n.branch_id, b.branch_id) = $3
                             OR (COALESCE(n.branch_id, b.branch_id) IS NULL
                                 AND (n.target_audience IS DISTINCT FROM 'individual'
                                      OR EXISTS (SELECT 1 FROM academics.students s
                                                 WHERE s.student_id = ANY(n.target_student_ids) AND s.branch_id = $3))))))`,
                [context.tenantId, context.actorId, context.restrictedBranchId]);
            const allowed = new Set(visible.map(v => v.notice_id));
            return ok(context, notices.filter(n => allowed.has(n.noticeId)));
        }
        const students = await studentIdsInScope(context);
        const visible = await query<{ notice_id: string }>(
            `SELECT notice_id FROM engagement.notices
             WHERE tenant_id = $1
               AND (author_actor_id = $2
                    OR (status <> 'draft' AND (
                        (target_batch_id IS NULL AND target_audience IN ('all', 'staff', 'instructors'))
                        OR target_batch_id = ANY($3::uuid[])
                    OR (target_audience = 'individual' AND target_student_ids && $4::uuid[]))))`,
            [context.tenantId, context.actorId, scope.batchIds, [...(students ?? [])]]
        );
        const allowed = new Set(visible.map(v => v.notice_id));
        return ok(context, notices.filter(n => allowed.has(n.noticeId)));
    } catch (err) {
        return fail(err, context, req);
    }
}

/**
 * Checks a notice's content and targeting (create and edit use the same rules): title and content, type, the batch
 * (assigned to the caller), individual students (found and in scope), and the event / meeting fields.
 */
async function checkNotice(context: RequestContext, body: Record<string, unknown>) {
    const { title, content, noticeType, targetAudience, targetBatchId, eventStartAt, eventEndAt, venue, meetingLink, targetStudentIds } = body;
    if (targetBatchId && targetAudience !== 'individual') await requireAssignedBatch(context, String(targetBatchId));

    const isIndividual = targetAudience === 'individual';
    const studentIds: string[] = isIndividual && Array.isArray(targetStudentIds)
        ? [...new Set(targetStudentIds.map((id: unknown) => String(id)).filter(Boolean))]
        : [];
    if (isIndividual) {
        if (studentIds.length === 0) v.invalid('Choose at least one student to send this notice to.');
        if (studentIds.length > 200) v.invalid('A notice can be sent to at most 200 individual students.');
        if (studentIds.some(id => !UUID.test(id))) v.invalid('One or more selected students were not found.');
        const found = await query<{ student_id: string }>(
            'SELECT student_id FROM academics.students WHERE tenant_id = $1 AND student_id::text = ANY($2::text[])',
            [context.tenantId, studentIds]);
        if (found.length !== studentIds.length) v.invalid('One or more selected students were not found.');
        for (const id of studentIds) await requireStudentInScope(context, id);
    }

    if (!String(title ?? '').trim() || !String(content ?? '').trim()) v.invalid('Title and content are required fields.');
    if (String(title).trim().length > 200) v.invalid('Title can be at most 200 characters.');
    if (noticeType && !NOTICE_TYPES.includes(String(noticeType))) v.invalid(`Type must be one of: ${NOTICE_TYPES.join(', ')}.`);

    const isEvent = noticeType === 'event';
    const isMeeting = noticeType === 'meeting';
    const startAt = isEvent || isMeeting ? (eventStartAt as string) || null : null;
    const endAt = isEvent || isMeeting ? (eventEndAt as string) || null : null;
    const venueValue = isEvent ? String(venue ?? '').trim() || null : null;
    const linkValue = isMeeting ? String(meetingLink ?? '').trim() || null : null;
    if (isEvent && (!startAt || !endAt || !venueValue)) v.invalid('Events need a start time, end time and venue.');
    if (isMeeting && (!startAt || !linkValue)) v.invalid('Meetings need a start time and a meeting link.');
    if (startAt && Number.isNaN(Date.parse(startAt))) v.invalid('Start time is not a valid date.');
    if (endAt && (Number.isNaN(Date.parse(endAt)) || Date.parse(endAt) <= Date.parse(startAt as string))) v.invalid('End time must be after the start time.');
    if (linkValue && !/^https?:\/\/\S+$/i.test(linkValue)) v.invalid('Meeting link must be a valid http(s) URL.');
    return { isIndividual, studentIds, isEvent, isMeeting, startAt, endAt, venueValue, linkValue };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(req: NextRequest) {
    const context = await authorize(req, 'notices.write');
    if (context instanceof Response) return context;

    try {
        const { title, content, noticeType, status, priority, targetAudience, targetBatchId, branchId, channels, scheduledAt, expiresAt, isPinned,
            eventStartAt, eventEndAt, venue, meetingLink, targetStudentIds } = await req.json();
        const { isIndividual, studentIds, isEvent, isMeeting, startAt, endAt, venueValue, linkValue } = await checkNotice(context, {
            title, content, noticeType, targetAudience, targetBatchId, eventStartAt, eventEndAt, venue, meetingLink, targetStudentIds,
        });

        const result = await callFn<{ success: boolean; noticeId?: string; status?: string }>('engagement.fn_notice_publish',
            context.tenantId, title, content, noticeType, status, priority, targetAudience, isIndividual ? null : targetBatchId || null,
            context.branchId ?? branchId ?? null, Array.isArray(channels) ? channels : null, expiresAt || null, context.actorId, isPinned);

        if (status === 'scheduled' && scheduledAt && result?.noticeId) {
            try {
                await query(
                    'UPDATE engagement.notices SET published_at = $1 WHERE notice_id = $2 AND tenant_id = $3',
                    [scheduledAt, result.noticeId, context.tenantId]
                );
            } catch {}
        }

        if (isIndividual && result?.noticeId) {
            await query('UPDATE engagement.notices SET target_student_ids = $1::uuid[] WHERE notice_id = $2 AND tenant_id = $3',
                [studentIds, result.noticeId, context.tenantId]);
        }

        if ((isEvent || isMeeting) && result?.noticeId) {
            await query(
                `UPDATE engagement.notices
                 SET event_start_at = $1, event_end_at = $2, venue = $3, meeting_link = $4
                 WHERE notice_id = $5 AND tenant_id = $6`,
                [startAt, endAt, venueValue, linkValue, result.noticeId, context.tenantId]
            );
        }

        if (result?.noticeId && (status || 'published') === 'published') {
            await emitNotification({
                tenantId: context.tenantId,
                branchId: context.branchId ?? branchId ?? (isIndividual ? await singleStudentBranch(context.tenantId, studentIds) : null),
                batchId: isIndividual ? null : targetBatchId || null,
                module: 'notices',
                eventType: isMeeting ? 'meeting.published' : isEvent ? 'event.published' : 'notice.published',
                title: isMeeting ? `Meeting Scheduled: ${title}` : isEvent ? `Event Published: ${title}` : `Notice: ${title}`,
                message: String(content).slice(0, 200),
                priority: priority === 'urgent' ? 'urgent' : priority === 'high' ? 'high' : 'normal',
                entityType: 'notice',
                entityId: result.noticeId,
                link: '/dashboard/notices',
                targetAudience: targetAudience || 'all',
                metadata: { noticeId: result.noticeId, noticeType: noticeType || 'notice' },
                createdBy: context.actorId,
            });
            await notifyParentsOfNotice(context.tenantId, context.actorId, { noticeId: result.noticeId, title, content, noticeType, priority });
        }

        return ok(context, result, 201);
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function PUT(req: NextRequest) {
    const context = await authorize(req, 'notices.write');
    if (context instanceof Response) return context;
    try {
        const body = await req.json();
        const { action } = body;
        const noticeId = v.uuid(body.noticeId, 'Notice') as string;

        if (action === 'publish') {
            const [updated] = await query<{
                notice_id: string;
                title: string;
                content: string;
                notice_type: string;
                priority: string;
                branch_id: string | null;
                target_batch_id: string | null;
                target_audience: string | null;
            }>(
                `UPDATE engagement.notices
                 SET status = 'published', published_at = now()
                 WHERE notice_id = $1 AND tenant_id = $2
                   AND ($3::uuid IS NULL OR branch_id IS NULL OR branch_id = $3::uuid)
                 RETURNING notice_id, title, content, notice_type, priority, branch_id, target_batch_id, target_audience`,
                [noticeId, context.tenantId, context.branchId]
            );
            if (!updated) return problem(context, req, 404, 'Not Found', 'Notice not found.');
            await emitNotification({
                tenantId: context.tenantId,
                branchId: updated.branch_id,
                batchId: updated.target_batch_id,
                module: 'notices',
                eventType: updated.notice_type === 'meeting' ? 'meeting.published' : updated.notice_type === 'event' ? 'event.published' : 'notice.published',
                title: updated.notice_type === 'meeting' ? `Meeting Scheduled: ${updated.title}` : `Notice: ${updated.title}`,
                message: String(updated.content || '').slice(0, 200),
                priority: updated.priority === 'urgent' ? 'urgent' : updated.priority === 'high' ? 'high' : 'normal',
                entityType: 'notice',
                entityId: updated.notice_id,
                link: '/dashboard/notices',
                targetAudience: updated.target_audience || 'all',
                metadata: { noticeId: updated.notice_id, noticeType: updated.notice_type },
                createdBy: context.actorId,
            });
            await notifyParentsOfNotice(context.tenantId, context.actorId, {
                noticeId: updated.notice_id, title: updated.title, content: updated.content, noticeType: updated.notice_type, priority: updated.priority,
            });
            return ok(context, { success: true, noticeId: updated.notice_id, status: 'published' });
        }

        const { title, content, noticeType, status, priority, targetAudience, targetBatchId, channels, scheduledAt, expiresAt } = body;
        const { isIndividual, studentIds, startAt, endAt, venueValue, linkValue } = await checkNotice(context, body);
        const [updated] = await query<{ notice_id: string }>(
            `UPDATE engagement.notices
             SET title = $1,
                 content = $2,
                 notice_type = COALESCE($3, notice_type),
                 status = COALESCE($4, status),
                 priority = COALESCE($5, priority),
                 target_audience = COALESCE($6, target_audience),
                 target_batch_id = $7::uuid,
                 target_student_ids = $8::uuid[],
                 channels = COALESCE($9::text[], channels),
                 published_at = CASE WHEN $4 = 'scheduled' AND $10::timestamptz IS NOT NULL THEN $10::timestamptz
                                     WHEN $4 = 'published' THEN COALESCE(published_at, now())
                                     ELSE published_at END,
                 expires_at = $11::timestamptz,
                 event_start_at = $12::timestamptz,
                 event_end_at = $13::timestamptz,
                 venue = $14,
                 meeting_link = $15
             WHERE notice_id = $16 AND tenant_id = $17
               AND ($18::uuid IS NULL OR branch_id IS NULL OR branch_id = $18::uuid)
             RETURNING notice_id`,
            [
                String(title).trim(),
                String(content).trim(),
                noticeType || null,
                status || null,
                priority || null,
                targetAudience || null,
                targetAudience === 'students' && targetBatchId ? targetBatchId : null,
                isIndividual ? studentIds : null,
                Array.isArray(channels) ? channels : null,
                scheduledAt || null,
                expiresAt || null,
                startAt,
                endAt,
                venueValue,
                linkValue,
                noticeId,
                context.tenantId,
                context.branchId,
            ]
        );
        if (!updated) return problem(context, req, 404, 'Not Found', 'Notice not found.');
        await writeAudit({ query }, { tenantId: context.tenantId, actorId: context.actorId, action: 'notice.updated', entityType: 'notice', entityId: updated.notice_id, details: { title: String(title).trim(), noticeType: noticeType ?? null, status: status ?? null } });
        return ok(context, { success: true, noticeId: updated.notice_id });
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function DELETE(req: NextRequest) {
    const context = await authorize(req, 'notices.write');
    if (context instanceof Response) return context;
    try {
        const noticeId = v.uuid(req.nextUrl.searchParams.get('noticeId'), 'Notice') as string;
        const [deleted] = await query<{ notice_id: string; title: string; notice_type: string }>(
            `DELETE FROM engagement.notices
             WHERE notice_id = $1 AND tenant_id = $2
               AND ($3::uuid IS NULL OR branch_id IS NULL OR branch_id = $3::uuid)
             RETURNING notice_id, title, notice_type`,
            [noticeId, context.tenantId, context.branchId]
        );
        if (!deleted) return problem(context, req, 404, 'Not Found', 'Notice not found.');
        await writeAudit({ query }, { tenantId: context.tenantId, actorId: context.actorId, action: 'notice.deleted', entityType: 'notice', entityId: deleted.notice_id, details: { title: deleted.title, noticeType: deleted.notice_type } });
        return ok(context, { deleted: true, noticeId: deleted.notice_id });
    } catch (err) {
        return fail(err, context, req);
    }
}
