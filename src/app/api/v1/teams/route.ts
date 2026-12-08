import { NextRequest } from 'next/server';
import { callFn } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { requireStudentInScope } from '@/lib/api/scope';
import { branchForWrite, requireRecordInScope } from '@/lib/activities/scope';

/**
 * Teams API — squads, troupes and ensembles with their rosters.
 * GET    → teams with members and win/loss record
 * POST   → { name, discipline?, ageGroup?, coachUserId?, branchId? }
 * PUT    → { teamId, ...same fields }  or  { teamId, action: 'members', members: [{ studentId, position?, jerseyNumber?, isCaptain? }] }
 * DELETE → ?teamId=
 */
export async function GET(req: NextRequest) {
    const context = await authorize(req, 'academics.read');
    if (context instanceof Response) return context;
    try {
        return ok(context, await callFn('activities.fn_team_list', context.tenantId, context.branchId));
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function POST(req: NextRequest) {
    const context = await authorize(req, 'students.write');
    if (context instanceof Response) return context;
    try {
        const body = await req.json();
        const payload = { ...body, teamId: null, branchId: branchForWrite(context, body?.branchId) };
        return ok(context, await callFn('activities.fn_team_save', context.tenantId, context.actorId, payload), 201);
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function PUT(req: NextRequest) {
    const context = await authorize(req, 'students.write');
    if (context instanceof Response) return context;
    try {
        const body = await req.json();
        await requireRecordInScope(context, 'team', body?.teamId);
        if (body.action === 'members') {
            if (!Array.isArray(body.members)) return problem(context, req, 400, 'Validation Error', 'members must be a list.');
            for (const m of body.members) {
                if (typeof m?.studentId === 'string') await requireStudentInScope(context, m.studentId);
            }
            return ok(context, await callFn('activities.fn_team_members_set', context.tenantId, context.actorId, body.teamId, JSON.stringify(body.members)));
        }
        const payload = { ...body, branchId: branchForWrite(context, body.branchId) };
        return ok(context, await callFn('activities.fn_team_save', context.tenantId, context.actorId, payload));
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function DELETE(req: NextRequest) {
    const context = await authorize(req, 'students.write');
    if (context instanceof Response) return context;
    try {
        const teamId = req.nextUrl.searchParams.get('teamId');
        await requireRecordInScope(context, 'team', teamId);
        return ok(context, await callFn('activities.fn_team_delete', context.tenantId, context.actorId, teamId));
    } catch (err) {
        return fail(err, context, req);
    }
}
