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

/** Days before expiry to remind the audience: 1–7, or null for no reminder. Undefined when the request leaves it out. */
function reminderDays(value: unknown): number | null | undefined {
    if (value === undefined) return undefined;
    if (value === null || value === '' || value === 0 || value === '0') return null;
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1 || n > 7) v.invalid('The expiry reminder must be 1 to 7 days before the notice expires.');
    return n;
}

/** Saves the expiry reminder (migration 041). A notice without an expiry has none. Skipped on a database without the column. */
async function saveReminder(tenantId: string, noticeId: string, days: number | null | undefined, expiresAt: string | null) {
    if (days === undefined && expiresAt) return;
    try {
        await query('UPDATE engagement.notices SET expiry_reminder_days = $1 WHERE notice_id = $2 AND tenant_id = $3',
            [expiresAt ? days ?? null : null, noticeId, tenantId]);
    } catch (err) {
        if ((err as { code?: string }).code !== '42703') throw err;
    }
}

const NOTICE_TYPES = ['announcement', 'notice', 'alert', 'event', 'meeting'];
// The values the Notices page offers; an edit may keep a legacy value that is already saved
const NOTICE_STATUSES = ['draft', 'scheduled', 'published'];
const PRIORITIES = ['low', 'normal', 'high', 'urgent'];
const AUDIENCES = ['all', 'guardians', 'students', 'individual', 'staff'];
const CONTENT_MAX = 5000;

// Saved instants as epoch milliseconds, so they compare exactly whatever text format the driver uses
type SavedNotice = { status: string; priority: string; target_audience: string; published_ms: number | string | null; expires_ms: number | string | null };

/** An optional date-time (ISO 8601, with or without an offset). Returns it as an ISO string, or null when empty. */
function timestamp(value: unknown, label: string): string | null {
    if (value === undefined || value === null || value === '') return null;
    const s = typeof value === 'string' ? value.trim() : '';
    if (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(s) || Number.isNaN(Date.parse(s))) v.invalid(`${label} is not a valid date and time.`);
    return new Date(s).toISOString();
}
// Same minute: the edit form shows date-times to the minute, so an unchanged value comes back without its seconds
const sameInstant = (a: string | null, savedMs: number | string | null | undefined) =>
    !!a && savedMs !== null && savedMs !== undefined && Math.floor(Date.parse(a) / 60000) === Math.floor(Number(savedMs) / 60000);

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
        const listed = await callFn<Array<{ noticeId: string }>>('engagement.fn_notice_list', context.tenantId, context.branchId);
        const reminders = await query<{ notice_id: string; days: number | null }>(
            `SELECT notice_id, (to_jsonb(n) ->> 'expiry_reminder_days')::int AS days FROM engagement.notices n WHERE tenant_id = $1`, [context.tenantId]);
        const daysOf = new Map(reminders.map(r => [r.notice_id, r.days]));
        const notices = listed.map(n => ({ ...n, expiryReminderDays: daysOf.get(n.noticeId) ?? null }));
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
/**
 * Teachers and front-desk staff change only the notices they wrote; branch managers their branch's notices (and academy-wide ones they wrote), admins any notice
 * (QA BUG-S-01: a teacher could edit, publish or delete the owner's academy-wide notices). Returns a problem or null.
 */
async function authorOnlyProblem(context: RequestContext, noticeId: string): Promise<string | null> {
    if (context.isPlatformAdmin) return null;
    const teacher = context.actorRole === 'Instructor' || context.actorRole === 'Staff';
    if (!teacher && !context.restrictedBranchId) return null;
    const [n] = await query<{ author_actor_id: string | null; branch_id: string | null }>(
        `SELECT author_actor_id, branch_id FROM engagement.notices WHERE notice_id = $1 AND tenant_id = $2`, [noticeId, context.tenantId]);
    if (!n) return null; // left to the caller's "not found"
    const own = n.author_actor_id === context.actorId;
    if (teacher) return own ? null : 'You can change only the notices you created.';
    // A branch manager manages their branch's notices; academy-wide ones written by someone else belong to the owner (QA-A-09)
    return n.branch_id === null && !own ? 'This notice is for the whole academy. Only an academy administrator can change or delete it.' : null;
}

async function checkNotice(context: RequestContext, body: Record<string, unknown>, saved?: SavedNotice) {
    const { title, content, noticeType, targetAudience, targetBatchId, eventStartAt, eventEndAt, venue, meetingLink, targetStudentIds } = body;
    const oneOf = (value: unknown, allowed: string[], savedValue: string | undefined, label: string) => {
        if (value === undefined || value === null || value === '') return null;
        if (typeof value !== 'string' || (!allowed.includes(value) && value !== savedValue)) v.invalid(`${label} must be one of: ${allowed.join(', ')}.`);
        return value;
    };
    const status = oneOf(body.status, NOTICE_STATUSES, saved?.status, 'Status');
    const priority = oneOf(body.priority, PRIORITIES, saved?.priority, 'Priority');
    const audience = oneOf(targetAudience, AUDIENCES, saved?.target_audience, 'Audience');
    if (targetBatchId && targetAudience !== 'individual') await requireAssignedBatch(context, String(targetBatchId));
    // A teacher writes to the families of their own batches, or to chosen students, or to staff, never to every family
    // of the branch (QA BUG-S-02)
    const effectiveAudience = String(targetAudience ?? saved?.target_audience ?? 'all');
    if (context.actorRole === 'Instructor' && !targetBatchId && ['all', 'guardians', 'students'].includes(effectiveAudience)) {
        v.invalid('Choose one of your batches (Students audience), individual students, or Staff. Teachers cannot send a notice to every family.');
    }
    // After the permission check: only the Students audience is narrowed to a batch (its families see it); for other audiences a batch would be
    // stored but ignored, so every family would get the notice (QA F7-12)
    if (targetBatchId && !['students', 'individual'].includes(String(targetAudience))) {
        v.invalid('A batch can be chosen only for the Students audience. It reaches the students of that batch and their parents.');
    }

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
    const titleValue = v.requiredText(title, 'Title', { max: 200 });
    // Content keeps its line breaks (v.text would collapse them); only the ends are trimmed
    if (typeof content !== 'string') v.invalid('Content must be text.');
    const contentValue = content.trim();
    if (contentValue.length > CONTENT_MAX) v.invalid(`Content must be ${CONTENT_MAX} characters or fewer.`);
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
    if (venueValue && venueValue.length > 255) v.invalid('Venue must be 255 characters or fewer.');
    if (linkValue && linkValue.length > 500) v.invalid('Meeting link must be 500 characters or fewer.');

    const now = Date.now();
    const scheduledAt = status === 'scheduled' ? timestamp(body.scheduledAt, 'Scheduled send time') : null;
    if (status === 'scheduled') {
        if (!scheduledAt) v.invalid('Choose the date and time to send this scheduled notice.');
        // An edit may keep the send time it already has; a new or changed time must be in the future
        if (Date.parse(scheduledAt) <= now && !sameInstant(scheduledAt, saved?.status === 'scheduled' ? saved.published_ms : null)) {
            v.invalid('Scheduled send time must be in the future.');
        }
    }
    const expiresAt = timestamp(body.expiresAt, 'Expiry');
    if (expiresAt) {
        if (Date.parse(expiresAt) <= now && !sameInstant(expiresAt, saved?.expires_ms)) v.invalid('Expiry must be in the future.');
        if (scheduledAt && Date.parse(expiresAt) <= Date.parse(scheduledAt)) v.invalid('Expiry must be after the scheduled send time.');
        const eventEnd = endAt ?? startAt;
        if (eventEnd && Date.parse(expiresAt) <= Date.parse(eventEnd)) {
            v.invalid(`Expiry must be after the ${isMeeting ? 'meeting' : 'event'} ${endAt ? 'ends' : 'starts'}.`);
        }
    }
    return {
        isIndividual, studentIds, isEvent, isMeeting, startAt, endAt, venueValue, linkValue,
        title: titleValue, content: contentValue, status, priority, targetAudience: audience, scheduledAt, expiresAt,
    };
}

/** A branch named in the body must be a branch of this tenant. */
async function checkBranch(context: RequestContext, branchId: unknown) {
    if (branchId === undefined || branchId === null || branchId === '' || branchId === 'all') return null;
    const id = v.uuid(branchId, 'Branch') as string;
    const [row] = await query<{ branch_id: string }>('SELECT branch_id FROM tenant.branches WHERE tenant_id = $1 AND branch_id = $2', [context.tenantId, id]);
    if (!row) v.invalid('Branch not found.');
    return row.branch_id;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(req: NextRequest) {
    const context = await authorize(req, 'notices.write');
    if (context instanceof Response) return context;

    try {
        const body = await req.json();
        const { noticeType, targetBatchId, channels, isPinned } = body;
        const {
            isIndividual, studentIds, isEvent, isMeeting, startAt, endAt, venueValue, linkValue,
            title, content, status, priority, targetAudience, scheduledAt, expiresAt,
        } = await checkNotice(context, body);
        // The caller's own branch wins; a branch from the body is used only when there is none, and must exist
        const branchId = context.branchId ?? await checkBranch(context, body.branchId);
        const reminder = reminderDays(body.expiryReminderDays);

        const result = await callFn<{ success: boolean; noticeId?: string; status?: string }>('engagement.fn_notice_publish',
            context.tenantId, title, content, noticeType, status, priority, targetAudience, isIndividual ? null : targetBatchId || null,
            branchId, Array.isArray(channels) ? channels : null, expiresAt, context.actorId, isPinned);

        // scheduledAt was checked above, so a failure here is a real error and must not be swallowed
        if (status === 'scheduled' && scheduledAt && result?.noticeId) {
            await query(
                'UPDATE engagement.notices SET published_at = $1 WHERE notice_id = $2 AND tenant_id = $3',
                [scheduledAt, result.noticeId, context.tenantId]
            );
        }

        // A new notice with an expiry is reminded about 1 day before unless the request says otherwise
        if (result?.noticeId) await saveReminder(context.tenantId, result.noticeId, reminder === undefined ? 1 : reminder, expiresAt);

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
                branchId: branchId ?? (isIndividual ? await singleStudentBranch(context.tenantId, studentIds) : null),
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
        const notAuthor = await authorOnlyProblem(context, noticeId);
        if (notAuthor) return problem(context, req, 403, 'Forbidden', notAuthor);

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

        const { noticeType, targetBatchId, channels } = body;
        // The saved values let an edit keep its own send time, expiry and legacy audience / priority
        const [saved] = await query<SavedNotice>(
            `SELECT status, priority, target_audience,
                    (extract(epoch FROM published_at) * 1000)::float8 AS published_ms, (extract(epoch FROM expires_at) * 1000)::float8 AS expires_ms
             FROM engagement.notices
             WHERE notice_id = $1 AND tenant_id = $2 AND ($3::uuid IS NULL OR branch_id IS NULL OR branch_id = $3::uuid)`,
            [noticeId, context.tenantId, context.branchId]);
        if (!saved) return problem(context, req, 404, 'Not Found', 'Notice not found.');
        const {
            isIndividual, studentIds, startAt, endAt, venueValue, linkValue,
            title, content, status, priority, targetAudience, scheduledAt, expiresAt,
        } = await checkNotice(context, body, saved);
        const reminder = reminderDays(body.expiryReminderDays);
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
                title,
                content,
                noticeType || null,
                status,
                priority,
                targetAudience,
                targetAudience === 'students' && targetBatchId ? targetBatchId : null,
                isIndividual ? studentIds : null,
                Array.isArray(channels) ? channels : null,
                scheduledAt,
                expiresAt,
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
        await saveReminder(context.tenantId, updated.notice_id, reminder, expiresAt);
        await writeAudit({ query }, { tenantId: context.tenantId, actorId: context.actorId, action: 'notice.updated', entityType: 'notice', entityId: updated.notice_id, details: { title, noticeType: noticeType ?? null, status: status ?? null } });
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
        const notAuthor = await authorOnlyProblem(context, noticeId);
        if (notAuthor) return problem(context, req, 403, 'Forbidden', notAuthor);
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
