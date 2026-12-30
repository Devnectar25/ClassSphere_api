import { requireModuleInAcademy } from '@/lib/activities/academy-type';
import { NextRequest } from 'next/server';
import { query, withTransaction } from '@/lib/db/db';
import { authorize, type RequestContext } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import * as v from '@/lib/api/validate';
import { studentIdsVisible } from '@/lib/api/scope';
import { writeAudit } from '@/lib/billing/credit-ledger';
import { type AcademyNow, joinUpcomingMatches } from '@/lib/activities/tournament-setup';
import { notifyGuardians } from '@/lib/notifications/service';
import {
    type TournamentRow, academyNow, checkEligibility, ensureEntryInvoice, fail as invalid, loadTournament, placesTaken, requireOpen, requireTournamentManager, requireTournamentSchema, today,
} from '@/lib/activities/tournaments';

/**
 * Teams taking part in a team tournament.
 * GET    ?tournamentId=                                 teams with their entered players and their roster
 * POST   { tournamentId, teamId }                       adds an academy team (same branch, within the maximum number of teams)
 *        { tournamentId, name, studentIds? }            creates a new team for the tournament with its players, in one go
 * PUT    { tournamentId, teamId, action: 'rename', name }
 *        { tournamentId, teamId, action: 'add_players', studentIds }   roster, plus entries (approved) when registration is open
 * DELETE ?tournamentId=&teamId=                         removes a team that has no entries and no matches
 * Players are entered only when the tournament is published and registration is open; otherwise they go on the roster only.
 */

type Tx = { query: <R = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<R[]> };

/** Whether players can be entered now: the tournament is published and its registration is open. */
async function entriesOpen(tenantId: string, t: TournamentRow) {
    if (t.isDraft) return false;
    const day = await today(tenantId);
    return !(t.registrationStart && day < t.registrationStart) && day <= (t.registrationDeadline ?? t.startDate);
}

/**
 * Checks students for a team of this tournament: visible to the user, not entered for another team, eligible when they
 * are to be entered. Returns the students not yet entered for this team.
 */
async function checkPlayers(context: RequestContext, t: TournamentRow, teamId: string | null, raw: unknown, enter: boolean) {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) invalid('studentIds must be a list.');
    const ids = raw.map(x => v.uuid(x, 'Student') as string);
    if (new Set(ids).size !== ids.length) invalid('A student is listed twice.');
    if (ids.length > 100) invalid('A team can have at most 100 players.');
    if (!ids.length) return [];
    const visible = await studentIdsVisible(context);
    if (visible && ids.some(id => !visible.has(id))) invalid('One of the students is outside your branch or batches.');
    const entered = await query<{ student_id: string; team_id: string | null; team: string | null; name: string }>(
        `SELECT p.student_id, p.team_id, tm.name AS team, concat_ws(' ', s.first_name, s.last_name) AS name FROM activities.event_participants p
         JOIN academics.students s ON s.student_id = p.student_id LEFT JOIN activities.teams tm ON tm.team_id = p.team_id
         WHERE p.event_id = $1 AND p.student_id = ANY($2::uuid[]) AND p.entry_status IN ('pending', 'approved')`, [t.tournamentId, ids]);
    const other = entered.find(e => e.team_id !== teamId);
    if (other) invalid(`${other.name} is already entered${other.team ? ` for ${other.team}` : ''} in this tournament.`);
    const fresh = ids.filter(id => !entered.some(e => e.student_id === id));
    if (enter && fresh.length) {
        const { problems } = await checkEligibility(context, t, fresh);
        if (problems.length) invalid(`Not eligible: ${problems.map(p => p.reason).join(' ')}`);
    } else if (fresh.length) {
        const found = await query(`SELECT 1 FROM academics.students WHERE tenant_id = $1 AND status = 'active' AND student_id = ANY($2::uuid[])`, [context.tenantId, fresh]);
        if (found.length !== fresh.length) invalid('One of the students was not found or is not active.');
    }
    return fresh;
}

/** Puts students on the team roster and, when registration is open, enters them (approved, with the entry fee invoice). */
async function addPlayers(tx: Tx, context: RequestContext, now: AcademyNow, t: TournamentRow, teamId: string, ids: string[], enter: boolean) {
    for (const id of ids) await tx.query(`INSERT INTO activities.team_members (team_id, student_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [teamId, id]);
    const [size] = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM activities.team_members WHERE team_id = $1`, [teamId]);
    if ((size?.n ?? 0) > 100) invalid('A team can have at most 100 players.');
    if (!enter || !ids.length) return 0;
    const [max] = await tx.query<{ n: number }>(`SELECT COALESCE(max(entry_no), 0)::int AS n FROM activities.event_participants WHERE event_id = $1`, [t.tournamentId]);
    let no = max?.n ?? 0;
    for (const id of ids) {
        no++;
        await tx.query(
            `INSERT INTO activities.event_participants (event_id, student_id, entry_status, entry_no, team_id, registered_at, reviewed_by, reviewed_at)
             VALUES ($1, $2, 'approved', $3, $4, clock_timestamp(), $5, clock_timestamp())
             ON CONFLICT (event_id, student_id) DO UPDATE SET entry_status = 'approved', team_id = EXCLUDED.team_id, registered_at = clock_timestamp(),
                 reviewed_by = EXCLUDED.reviewed_by, reviewed_at = EXCLUDED.reviewed_at, review_note = NULL,
                 entry_no = COALESCE(activities.event_participants.entry_no, EXCLUDED.entry_no)`,
            [t.tournamentId, id, no, teamId, context.actorId]);
        await ensureEntryInvoice(tx, context.tenantId, t, id);
    }
    await joinUpcomingMatches(tx, now, t.tournamentId, teamId, ids);
    return ids.length;
}

async function tellParents(context: RequestContext, t: TournamentRow, ids: string[]) {
    if (!ids.length) return;
    await notifyGuardians({
        tenantId: context.tenantId, studentIds: ids, page: 'tournaments', module: 'students', eventType: 'event.entered.parent', title: 'Entered for a tournament',
        message: `Your child has been entered for "${t.title}"${t.entryFee > 0 ? `. An entry fee invoice of ₹${t.entryFee} has been generated.` : '.'}`,
        entityType: 'event', entityId: t.tournamentId, createdBy: context.actorId,
    }).catch(() => undefined);
}

export async function GET(req: NextRequest) {
    const context = await authorize(req, 'academics.read');
    if (context instanceof Response) return context;
    try {
        await requireModuleInAcademy(context, 'tournaments');
        await requireTournamentSchema();
        const t = await loadTournament(context, req.nextUrl.searchParams.get('tournamentId'));
        const teams = await query<{ teamId: string; name: string; discipline: string | null; ageGroup: string | null; branchName: string | null; coachName: string | null; rosterSize: number; registeredAt: string }>(
            `SELECT tm.team_id AS "teamId", tm.name, tm.discipline, tm.age_group AS "ageGroup", br.name AS "branchName", u.full_name AS "coachName",
                    (SELECT count(*)::int FROM activities.team_members x WHERE x.team_id = tm.team_id) AS "rosterSize", tt.registered_at::text AS "registeredAt"
             FROM activities.tournament_teams tt JOIN activities.teams tm ON tm.team_id = tt.team_id
             LEFT JOIN tenant.branches br ON br.branch_id = tm.branch_id LEFT JOIN identity_app.users u ON u.user_id = tm.coach_user_id
             WHERE tt.tournament_id = $1 ORDER BY tm.name`, [t.tournamentId]);
        const players = await query<{ teamId: string; studentId: string; name: string; enrollmentNumber: string; entryStatus: string }>(
            `SELECT p.team_id AS "teamId", p.student_id AS "studentId", concat_ws(' ', s.first_name, s.last_name) AS name, s.enrollment_number AS "enrollmentNumber", p.entry_status AS "entryStatus"
             FROM activities.event_participants p JOIN academics.students s ON s.student_id = p.student_id
             WHERE p.event_id = $1 AND p.team_id IS NOT NULL AND p.entry_status IN ('pending', 'approved') ORDER BY s.first_name`, [t.tournamentId]);
        // Roster players not entered in this tournament (they can be entered with one click)
        const roster = await query<{ teamId: string; studentId: string; name: string; enrollmentNumber: string }>(
            `SELECT m.team_id AS "teamId", m.student_id AS "studentId", concat_ws(' ', s.first_name, s.last_name) AS name, s.enrollment_number AS "enrollmentNumber"
             FROM activities.team_members m JOIN activities.tournament_teams tt ON tt.team_id = m.team_id AND tt.tournament_id = $1
             JOIN academics.students s ON s.student_id = m.student_id AND s.status = 'active'
             WHERE NOT EXISTS (SELECT 1 FROM activities.event_participants p WHERE p.event_id = $1 AND p.student_id = m.student_id AND p.entry_status IN ('pending', 'approved'))
             ORDER BY s.first_name`, [t.tournamentId]);
        const visible = await studentIdsVisible(context);
        const available = await query<{ teamId: string; name: string; branchName: string | null }>(
            `SELECT tm.team_id AS "teamId", tm.name, br.name AS "branchName" FROM activities.teams tm LEFT JOIN tenant.branches br ON br.branch_id = tm.branch_id
             WHERE tm.tenant_id = $1 AND tm.is_active AND ($2::uuid IS NULL OR tm.branch_id IS NULL OR tm.branch_id = $2::uuid)
               AND NOT EXISTS (SELECT 1 FROM activities.tournament_teams tt WHERE tt.tournament_id = $3 AND tt.team_id = tm.team_id) ORDER BY tm.name`,
            [context.tenantId, t.branchId ?? context.restrictedBranchId, t.tournamentId]);
        return ok(context, {
            entriesOpen: t.status === 'scheduled' && await entriesOpen(context.tenantId, t),
            teams: teams.map(tm => ({
                ...tm,
                players: players.filter(p => p.teamId === tm.teamId),
                notEntered: roster.filter(r => r.teamId === tm.teamId && (!visible || visible.has(r.studentId))),
            })),
            available,
        });
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function POST(req: NextRequest) {
    const context = await authorize(req, 'students.write');
    if (context instanceof Response) return context;
    try {
        await requireModuleInAcademy(context, 'tournaments');
        await requireTournamentSchema();
        requireTournamentManager(context);
        const body = await req.json();
        const t = await loadTournament(context, body?.tournamentId, { write: true });
        requireOpen(t);
        if (t.tournamentType !== 'team') return problem(context, req, 400, 'Validation Error', 'Teams take part only in team tournaments.');
        if (t.capacity && (await placesTaken({ query }, t)) >= t.capacity) return problem(context, req, 409, 'Conflict', `The tournament is full (${t.capacity} teams).`);

        // A new team, created for this tournament with its players
        if (!body.teamId) {
            const name = v.requiredText(body.name, 'Team name', { min: 2, max: 120 }) as string;
            const enter = await entriesOpen(context.tenantId, t);
            const ids = await checkPlayers(context, t, null, body.studentIds, enter);
            const now = await academyNow(context.tenantId);
            const result = await withTransaction(async tx => {
                const [made] = await tx.query<{ result: { team_id: string } }>(`SELECT activities.fn_team_save($1, $2, $3::jsonb) AS result`,
                    [context.tenantId, context.actorId, JSON.stringify({ name, discipline: t.discipline, ageGroup: t.ageGroup, branchId: t.branchId ?? context.restrictedBranchId })]);
                const teamId = made.result.team_id;
                await tx.query(`INSERT INTO activities.tournament_teams (tournament_id, team_id, tenant_id) VALUES ($1, $2, $3)`, [t.tournamentId, teamId, context.tenantId]);
                const entered = await addPlayers(tx, context, now, t, teamId, ids, enter);
                await writeAudit(tx, { tenantId: context.tenantId, actorId: context.actorId, action: 'tournament.team_created', entityType: 'event', entityId: t.tournamentId, details: { teamId, name, players: ids.length, entered } });
                return { teamId, entered };
            });
            if (result.entered) await tellParents(context, t, ids);
            return ok(context, { teamId: result.teamId, created: true, players: ids.length, entered: result.entered }, 201);
        }

        const teamId = v.uuid(body.teamId, 'Team') as string;
        const [team] = await query<{ name: string; branch_id: string | null; is_active: boolean }>(`SELECT name, branch_id, is_active FROM activities.teams WHERE tenant_id = $1 AND team_id = $2`, [context.tenantId, teamId]);
        if (!team) return problem(context, req, 404, 'Not Found', 'Team not found.');
        if (!team.is_active) return problem(context, req, 400, 'Validation Error', `${team.name} is inactive.`);
        if (t.branchId && team.branch_id && team.branch_id !== t.branchId) return problem(context, req, 400, 'Validation Error', `${team.name} belongs to another branch.`);
        const [dup] = await query(`SELECT 1 FROM activities.tournament_teams WHERE tournament_id = $1 AND team_id = $2`, [t.tournamentId, teamId]);
        if (dup) return problem(context, req, 409, 'Conflict', `${team.name} is already in this tournament.`);
        await query(`INSERT INTO activities.tournament_teams (tournament_id, team_id, tenant_id) VALUES ($1, $2, $3)`, [t.tournamentId, teamId, context.tenantId]);
        await writeAudit({ query }, { tenantId: context.tenantId, actorId: context.actorId, action: 'tournament.team_added', entityType: 'event', entityId: t.tournamentId, details: { teamId, name: team.name } });
        return ok(context, { teamId, added: true }, 201);
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function PUT(req: NextRequest) {
    const context = await authorize(req, 'students.write');
    if (context instanceof Response) return context;
    try {
        await requireModuleInAcademy(context, 'tournaments');
        await requireTournamentSchema();
        requireTournamentManager(context);
        const body = await req.json();
        const t = await loadTournament(context, body?.tournamentId, { write: true });
        requireOpen(t);
        const teamId = v.uuid(body.teamId, 'Team') as string;
        const [team] = await query<{ name: string }>(
            `SELECT tm.name FROM activities.tournament_teams tt JOIN activities.teams tm ON tm.team_id = tt.team_id WHERE tt.tournament_id = $1 AND tt.team_id = $2 AND tm.tenant_id = $3`,
            [t.tournamentId, teamId, context.tenantId]);
        if (!team) return problem(context, req, 404, 'Not Found', 'That team is not in this tournament.');

        if (body.action === 'rename') {
            const name = v.requiredText(body.name, 'Team name', { min: 2, max: 120 }) as string;
            await withTransaction(async tx => {
                await tx.query(`SELECT activities.fn_team_save($1, $2, $3::jsonb)`, [context.tenantId, context.actorId, JSON.stringify({ teamId, name })]);
                // Matches show Team B's name as the opponent
                await tx.query(`UPDATE activities.events SET opponent = $3 WHERE tournament_id = $1 AND team_b_id = $2`, [t.tournamentId, teamId, name]);
                await writeAudit(tx, { tenantId: context.tenantId, actorId: context.actorId, action: 'tournament.team_renamed', entityType: 'event', entityId: t.tournamentId, details: { teamId, from: team.name, to: name } });
            });
            return ok(context, { teamId, name });
        }

        if (body.action === 'add_players') {
            const enter = await entriesOpen(context.tenantId, t);
            const ids = await checkPlayers(context, t, teamId, body.studentIds, enter);
            if (!ids.length) return problem(context, req, 409, 'Conflict', 'These players are already entered for this team.');
            const now = await academyNow(context.tenantId);
            const entered = await withTransaction(async tx => {
                const n = await addPlayers(tx, context, now, t, teamId, ids, enter);
                await writeAudit(tx, { tenantId: context.tenantId, actorId: context.actorId, action: 'tournament.team_players_added', entityType: 'event', entityId: t.tournamentId, details: { teamId, studentIds: ids, entered: n } });
                return n;
            });
            if (entered) await tellParents(context, t, ids);
            return ok(context, { teamId, added: ids.length, entered, rosterOnly: !enter });
        }

        return problem(context, req, 400, 'Validation Error', "action must be 'rename' or 'add_players'.");
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function DELETE(req: NextRequest) {
    const context = await authorize(req, 'students.write');
    if (context instanceof Response) return context;
    try {
        await requireModuleInAcademy(context, 'tournaments');
        await requireTournamentSchema();
        requireTournamentManager(context);
        const sp = req.nextUrl.searchParams;
        const t = await loadTournament(context, sp.get('tournamentId'), { write: true });
        requireOpen(t);
        const teamId = v.uuid(sp.get('teamId'), 'Team') as string;
        const [used] = await query<{ entries: number; matches: number }>(
            `SELECT (SELECT count(*)::int FROM activities.event_participants WHERE event_id = $1 AND team_id = $2 AND entry_status IN ('pending', 'approved')) AS entries,
                    (SELECT count(*)::int FROM activities.events WHERE tournament_id = $1 AND status <> 'cancelled' AND (team_id = $2 OR team_b_id = $2)) AS matches`, [t.tournamentId, teamId]);
        if (used.matches) return problem(context, req, 409, 'Conflict', 'This team plays in matches of this tournament. Change or cancel those matches first.');
        if (used.entries) return problem(context, req, 409, 'Conflict', 'This team has registered players. Cancel or move their entries first.');
        const [gone] = await query(`DELETE FROM activities.tournament_teams WHERE tournament_id = $1 AND team_id = $2 RETURNING team_id`, [t.tournamentId, teamId]);
        if (!gone) return problem(context, req, 404, 'Not Found', 'That team is not in this tournament.');
        await writeAudit({ query }, { tenantId: context.tenantId, actorId: context.actorId, action: 'tournament.team_removed', entityType: 'event', entityId: t.tournamentId, details: { teamId } });
        return ok(context, { teamId, removed: true });
    } catch (err) {
        return fail(err, context, req);
    }
}
