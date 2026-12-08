import { NextRequest } from 'next/server';
import { callFn } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { can } from '@/lib/auth';
import { ok, fail, problem } from '@/lib/api/respond';
import { requireStudentInScope } from '@/lib/api/scope';
import { branchForWrite, requireRecordInScope } from '@/lib/activities/scope';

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
        return ok(context, await callFn('activities.fn_event_list', context.tenantId, context.branchId, kind || null));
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
            return ok(context, await callFn('activities.fn_event_complete', context.tenantId, context.actorId, body.eventId, body));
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
            return ok(context, await callFn('activities.fn_event_participants_set', context.tenantId, context.actorId, body.eventId, JSON.stringify(body.participants)));
        }
        const payload = { ...body, branchId: branchForWrite(context, body.branchId) };
        return ok(context, await callFn('activities.fn_event_save', context.tenantId, context.actorId, payload));
    } catch (err) {
        return fail(err, context, req);
    }
}
