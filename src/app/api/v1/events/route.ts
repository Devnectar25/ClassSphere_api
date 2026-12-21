import { NextRequest } from 'next/server';
import { callFn } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { can } from '@/lib/auth';
import { ok, fail, problem } from '@/lib/api/respond';
import { requireStudentInScope } from '@/lib/api/scope';
import { branchForWrite, mergeHiddenEntries, requireRecordInScope, scopeActivityRows } from '@/lib/activities/scope';
import { query } from '@/lib/db/db';
import { notifyGuardians } from '@/lib/notifications/service';
import { writeAudit } from '@/lib/billing/credit-ledger';

/** Students taking part in an event: its entrants, or the roster of the team playing a match. */
async function eventStudents(eventId: string): Promise<{ title: string; kind: string; ids: string[] }> {
    const [e] = await query<{ title: string; kind: string; team_id: string | null }>(`SELECT title, kind, team_id FROM activities.events WHERE event_id = $1`, [eventId]);
    if (!e) return { title: '', kind: '', ids: [] };
    const rows = await query<{ student_id: string }>(
        `SELECT student_id FROM activities.event_participants WHERE event_id = $1
         UNION SELECT student_id FROM activities.team_members WHERE team_id = $2`, [eventId, e.team_id]);
    return { title: e.title, kind: e.kind, ids: rows.map(r => r.student_id) };
}

const KINDS = ['match', 'tournament', 'performance', 'recital', 'exhibition', 'grading'];

/**
 * Events API — matches, tournaments, performances, recitals, exhibitions and gradings.
 * GET  → ?kind=match|tournament|…
 * POST → { kind, title, eventDate, … }   (match: teamId and opponent required)
 * PUT  → { eventId, ...fields }                                   edit a scheduled event
 *        { eventId, action: 'participants', participants: [{ studentId, entryCategory? }] }
 *        { eventId, action: 'complete', ourScore?, opponentScore?, result?, results?: [{ studentId, result }] }
 *        { eventId, action: 'cancel', reason? }
 */
export async function GET(req: NextRequest) {
    const context = await authorize(req, 'academics.read');
    if (context instanceof Response) return context;
    try {
        const kind = req.nextUrl.searchParams.get('kind');
        if (kind && !KINDS.includes(kind)) return problem(context, req, 400, 'Validation Error', 'Unknown event type.');
        const rows = await callFn<Array<Record<string, unknown>>>('activities.fn_event_list', context.tenantId, context.branchId, kind || null);
        return ok(context, await scopeActivityRows(context, rows));
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function POST(req: NextRequest) {
    const context = await authorize(req, 'students.write');
    if (context instanceof Response) return context;
    try {
        const body = await req.json();
        const payload = { ...body, eventId: null, branchId: branchForWrite(context, body?.branchId) };
        return ok(context, await callFn('activities.fn_event_save', context.tenantId, context.actorId, payload), 201);
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function PUT(req: NextRequest) {
    // Coaches and instructors may record results; editing and entries need students.write
    const context = await authorize(req, 'attendance.write');
    if (context instanceof Response) return context;
    try {
        const body = await req.json();
        await requireRecordInScope(context, 'event', body?.eventId);
        if (body.action === 'complete') {
            const result = await callFn('activities.fn_event_complete', context.tenantId, context.actorId, body.eventId, body);
            const ev = await eventStudents(body.eventId);
            await notifyGuardians({
                tenantId: context.tenantId, studentIds: ev.ids, page: 'activities', module: 'students',
                eventType: 'event.result.parent', title: ev.kind === 'match' ? 'Match result' : 'Results published',
                message: `Results for "${ev.title}" are in.`, entityType: 'event', entityId: body.eventId, createdBy: context.actorId,
            });
            return ok(context, result);
        }
        if (!context.isPlatformAdmin && !can(context.actorRole, 'students.write')) {
            return problem(context, req, 403, 'Forbidden', `Your role (${context.actorRole}) does not allow this action.`);
        }
        if (body.action === 'cancel') {
            return ok(context, await callFn('activities.fn_event_cancel', context.tenantId, context.actorId, body.eventId, body.reason ?? null));
        }
        if (body.action === 'participants') {
            if (!Array.isArray(body.participants)) return problem(context, req, 400, 'Validation Error', 'participants must be a list.');
            for (const p of body.participants) {
                if (typeof p?.studentId === 'string') await requireStudentInScope(context, p.studentId);
            }
            const current = await query<{ studentId: string; entryCategory: string | null }>(
                `SELECT student_id AS "studentId", entry_category AS "entryCategory" FROM activities.event_participants WHERE event_id = $1`, [body.eventId]);
            // Entrants the user cannot see stay entered untouched (QA S-013)
            const participants = await mergeHiddenEntries(context, body.participants, current);
            const result = await callFn('activities.fn_event_participants_set', context.tenantId, context.actorId, body.eventId, JSON.stringify(participants));
            const before = new Set(current.map(c => c.studentId));
            const added = participants.map((p: { studentId?: unknown }) => String(p.studentId)).filter(id => !before.has(id));
            if (added.length > 0) {
                const ev = await eventStudents(body.eventId);
                await notifyGuardians({
                    tenantId: context.tenantId, studentIds: added, page: 'activities', module: 'students',
                    eventType: 'event.entered.parent', title: 'Entered for an event',
                    message: `Your child has been entered for "${ev.title}".`, entityType: 'event', entityId: body.eventId, createdBy: context.actorId,
                });
            }
            return ok(context, result);
        }
        const payload = { ...body, branchId: branchForWrite(context, body.branchId) };
        return ok(context, await callFn('activities.fn_event_save', context.tenantId, context.actorId, payload));
    } catch (err) {
        return fail(err, context, req);
    }
}

/**
 * Deletes an event, match or tournament (?eventId=) with its entries. Needs students.write and the event's branch
 * (branch users cannot delete academy-wide events). Parents of entered students are told when an upcoming one is removed.
 */
export async function DELETE(req: NextRequest) {
    const context = await authorize(req, 'students.write');
    if (context instanceof Response) return context;
    try {
        const eventId = req.nextUrl.searchParams.get('eventId');
        await requireRecordInScope(context, 'event', eventId);
        const [ev] = await query<{ title: string; kind: string; status: string; event_date: string }>(
            `SELECT title, kind, status, event_date::text FROM activities.events WHERE tenant_id = $1 AND event_id = $2`, [context.tenantId, eventId]);
        if (!ev) return problem(context, req, 404, 'Not Found', 'Event not found.');
        const entered = ev.status === 'scheduled' ? await eventStudents(eventId as string) : { ids: [] as string[] };
        await query('DELETE FROM activities.events WHERE tenant_id = $1 AND event_id = $2', [context.tenantId, eventId]);
        await writeAudit({ query }, {
            tenantId: context.tenantId, actorId: context.actorId, action: 'event.deleted', entityType: 'event', entityId: eventId as string,
            details: { title: ev.title, kind: ev.kind, status: ev.status, eventDate: ev.event_date },
        });
        if (entered.ids.length > 0) {
            await notifyGuardians({
                tenantId: context.tenantId, studentIds: entered.ids, page: 'activities', module: 'students',
                eventType: 'event.removed.parent', title: ev.kind === 'match' ? 'Match removed' : 'Event removed',
                message: `"${ev.title}" on ${ev.event_date} has been removed by the academy.`, entityType: 'event', entityId: eventId as string, createdBy: context.actorId,
            });
        }
        return ok(context, { eventId, deleted: true });
    } catch (err) {
        return fail(err, context, req);
    }
}

