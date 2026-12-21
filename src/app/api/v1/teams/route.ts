import { NextRequest } from 'next/server';
import { callFn, query } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { requireStudentInScope } from '@/lib/api/scope';
import { branchForWrite, mergeHiddenEntries, requireRecordInScope, scopeActivityRows } from '@/lib/activities/scope';
import { notifyGuardians } from '@/lib/notifications/service';

/**
 * Teams API — squads, troupes and ensembles with their rosters.
 * GET    → teams with members and win/loss record (limited users see only their students; academy-wide teams are
 *          read-only for branch-restricted users: canEdit = false)
 *          ?action=coaches[&branchId=] → coaches who may lead a team (active Instructors, and the academy admin)
 * POST   → { name, discipline?, ageGroup?, coachUserId?, branchId? }
 * PUT    → { teamId, ...fields } (fields left out keep their values)
 *          { teamId, action: 'members', members: [{ studentId, position?, jerseyNumber?, isCaptain? }] }
 * DELETE → ?teamId=
 */
export async function GET(req: NextRequest) {
    const context = await authorize(req, 'academics.read');
    if (context instanceof Response) return context;
    try {
        const params = req.nextUrl.searchParams;
        if (params.get('action') === 'coaches') {
            // Readable by everyone who can manage teams, unlike GET /staff (QA S-017)
            const branch = context.restrictedBranchId ?? (params.get('branchId') || null);
            const rows = await query<{ user_id: string; full_name: string; role: string; branch_id: string | null }>(
                `SELECT DISTINCT ON (m.user_id) m.user_id, u.full_name, m.role, m.branch_id
                 FROM tenant.memberships m JOIN identity_app.users u ON u.user_id = m.user_id
                 WHERE m.tenant_id = $1 AND m.is_active AND u.is_active AND NOT u.is_suspended AND m.role IN ('Instructor', 'TenantAdmin')
                   AND (m.role = 'TenantAdmin' OR $2::uuid IS NULL OR m.branch_id IS NULL OR m.branch_id = $2::uuid)
                 ORDER BY m.user_id, (m.role = 'Instructor') DESC`,
                [context.tenantId, branch]);
            return ok(context, rows
                .map(r => ({ userId: r.user_id, fullName: r.full_name, role: r.role, branchId: r.branch_id }))
                .sort((a, b) => (a.role === b.role ? a.fullName.localeCompare(b.fullName) : a.role === 'Instructor' ? -1 : 1)));
        }
        const rows = await callFn<Array<Record<string, unknown>>>('activities.fn_team_list', context.tenantId, context.branchId);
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
            const current = await query<{ studentId: string; position: string | null; jerseyNumber: number | null; isCaptain: boolean }>(
                `SELECT student_id AS "studentId", position, jersey_number AS "jerseyNumber", is_captain AS "isCaptain"
                 FROM activities.team_members WHERE team_id = $1`, [body.teamId]);
            // Members the user cannot see stay on the roster untouched (QA S-013)
            const sentCaptain = body.members.some((m: { isCaptain?: unknown }) => m?.isCaptain === true);
            const members = await mergeHiddenEntries(context, body.members,
                current.map(c => ({ ...c, isCaptain: sentCaptain ? false : c.isCaptain })));
            const result = await callFn('activities.fn_team_members_set', context.tenantId, context.actorId, body.teamId, JSON.stringify(members));
            // Parents of newly selected players hear about it in the portal
            const before = new Set(current.map(c => c.studentId));
            const added = members.map((m: { studentId?: unknown }) => String(m.studentId)).filter(id => !before.has(id));
            if (added.length > 0) {
                const [team] = await query<{ name: string }>(`SELECT name FROM activities.teams WHERE team_id = $1`, [body.teamId]);
                await notifyGuardians({
                    tenantId: context.tenantId, studentIds: added, page: 'activities', module: 'students',
                    eventType: 'team.selected.parent', title: 'Selected for a team',
                    message: `Your child has been added to the team "${team?.name ?? 'team'}".`,
                    entityType: 'team', entityId: body.teamId, createdBy: context.actorId,
                });
            }
            return ok(context, result);
        }
        const payload: Record<string, unknown> = { ...body };
        // A missing branchId keeps the team's branch (QA S-005); branch-restricted users always write their own
        if (context.restrictedBranchId || 'branchId' in body) payload.branchId = branchForWrite(context, body.branchId);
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
