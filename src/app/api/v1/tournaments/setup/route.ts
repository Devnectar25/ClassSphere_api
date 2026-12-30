import { requireModuleInAcademy } from '@/lib/activities/academy-type';
import { NextRequest } from 'next/server';
import { query, withTransaction } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import * as v from '@/lib/api/validate';
import { studentIdsVisible } from '@/lib/api/scope';
import { writeAudit } from '@/lib/billing/credit-ledger';
import { notifyGuardians } from '@/lib/notifications/service';
import { notifyEvent } from '@/lib/notifications/activity';
import { listCandidates, readCode, readFields, requireMatchTypeAllowed } from '@/lib/activities/tournament-setup';
import {
    type TournamentRow, academyNow, bookFacility, checkEligibility, ensureEntryInvoice, fail as invalid, requireTournamentManager, requireTournamentSchema, today,
} from '@/lib/activities/tournaments';

/**
 * Create Tournament wizard: the tournament, its teams (or participants) and its matches, saved together in one
 * transaction when the wizard is finished — nothing is saved before that.
 *
 * GET  ?candidates=1&discipline=&ageGroup=&startDate=&branchId=&search=   students who may enter a tournament being set up
 * POST {
 *   tournament: { ...the fields of POST /tournaments },
 *   teams?:        [{ key, teamId? (an academy team) | name (a new team), studentIds: [] }]      team tournaments
 *   participants?: [studentId]                                                                  individual tournaments
 *   matches?:      [{ title, matchType, eventDate, startTime, endTime, facilityId?, venue?, description?,
 *                     teamAKey?, teamBKey? (team tournaments), players?: [{ studentId, side? }] (individual) }]
 *   dryRun?: true   checks everything (facility clashes included) and saves nothing
 * }
 * Players are entered (approved) only when the tournament is published and its registration is open; otherwise the
 * students chosen for a new team go on its roster only. In team matches each team's entered players play on its side.
 */

class DryRun extends Error {}
const MAX_TEAMS = 64, MAX_MATCHES = 200, MAX_PLAYERS = 1000;

function readIds(raw: unknown, label: string) {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) invalid(`${label} must be a list.`);
    const ids = raw.map(x => v.uuid(x, 'Student') as string);
    if (new Set(ids).size !== ids.length) invalid(`${label}: a student is listed twice.`);
    return ids;
}

/** Errors raised while saving one team or match name it, so the user knows which one to fix. */
async function about<T>(label: string, work: () => Promise<T>): Promise<T> {
    try { return await work(); } catch (err) {
        const e = err as Error & { code?: string };
        if (e instanceof DryRun) throw e;
        throw Object.assign(new Error(`${label}: ${e.message}`), { code: e.code });
    }
}

export async function GET(req: NextRequest) {
    const context = await authorize(req, 'students.write');
    if (context instanceof Response) return context;
    try {
        await requireModuleInAcademy(context, 'tournaments');
        await requireTournamentSchema();
        requireTournamentManager(context);
        const sp = req.nextUrl.searchParams;
        if (sp.get('candidates') !== '1') return problem(context, req, 400, 'Validation Error', 'Use ?candidates=1.');
        const startDate = v.date(sp.get('startDate') || null, 'Start date', { optional: true }) ?? await today(context.tenantId);
        return ok(context, await listCandidates(context, {
            tournamentId: null, discipline: (sp.get('discipline') ?? '').slice(0, 80) || null, ageGroup: (sp.get('ageGroup') ?? '').slice(0, 40) || null, startDate,
            branchId: v.uuid(sp.get('branchId') || null, 'Branch', { optional: true }),
        }, { search: sp.get('search') ?? '' }));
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
        const body = await req.json().catch(() => null);
        if (!body || typeof body !== 'object' || !body.tournament || typeof body.tournament !== 'object') return problem(context, req, 400, 'Validation Error', 'A tournament is required.');
        const dryRun = body.dryRun === true;

        // 1. The tournament
        const tb = body.tournament as Record<string, unknown>;
        const day = await today(context.tenantId);
        const f = await readFields(context, tb, day);
        const code = await readCode(context.tenantId, tb.code, f.startDate);
        const status = tb.status === undefined || tb.status === null || tb.status === '' ? 'published' : String(tb.status);
        if (status !== 'draft' && status !== 'published') invalid('Status must be Draft or Published.');
        const [dup] = await query(`SELECT 1 FROM activities.events WHERE tenant_id = $1 AND kind = 'tournament' AND lower(title) = lower($2) AND event_date = $3::date AND status = 'scheduled' AND branch_id IS NOT DISTINCT FROM $4::uuid`,
            [context.tenantId, f.title, f.startDate, f.branchId]);
        if (dup) return problem(context, req, 409, 'Conflict', `"${f.title}" is already scheduled on ${f.startDate}.`);
        const notes = v.text(tb.notes, 'Notes', { max: 2000, optional: true });
        const isTeam = f.tournamentType === 'team';
        const entriesOpen = status === 'published' && !(f.registrationStart && day < f.registrationStart) && day <= (f.registrationDeadline ?? f.startDate);
        const notOpenReason = status === 'draft' ? 'the tournament is a draft' : f.registrationStart && day < f.registrationStart ? `registration opens on ${f.registrationStart}` : 'registration has closed';
        const t: TournamentRow = {
            tournamentId: '', code, title: f.title, branchId: f.branchId, branchName: null, discipline: f.discipline, tournamentType: f.tournamentType, ageGroup: f.ageGroup,
            skillLevel: f.skillLevel, startDate: f.startDate, endDate: f.endDate, registrationStart: f.registrationStart, registrationDeadline: f.registrationDeadline,
            venue: f.venue, capacity: f.capacity, entryFee: f.entryFee, description: f.description, notes, status: 'scheduled', isDraft: status === 'draft', winner: null, createdAt: '',
        };

        // 2. Teams (team tournaments) or participants (individual)
        type PlannedTeam = { key: string; teamId: string | null; name: string; studentIds: string[] };
        const teams: PlannedTeam[] = [];
        let participants: string[] = [];
        if (isTeam) {
            const raw = body.teams ?? [];
            if (!Array.isArray(raw)) invalid('teams must be a list.');
            if (raw.length > MAX_TEAMS) invalid(`At most ${MAX_TEAMS} teams can be added at once.`);
            if (f.capacity && raw.length > f.capacity) invalid(`The tournament allows at most ${f.capacity} teams.`);
            if (body.participants?.length) invalid('Team tournaments take players through their teams.');
            for (const [i, x] of (raw as Array<Record<string, unknown>>).entries()) {
                if (!x || typeof x !== 'object') invalid(`Team ${i + 1} is not valid.`);
                const key = typeof x.key === 'string' && x.key.length >= 1 && x.key.length <= 60 ? x.key : invalid(`Team ${i + 1} has no key.`);
                if (teams.some(p => p.key === key)) invalid(`Team ${i + 1}: the key is used twice.`);
                let teamId: string | null = null, name: string;
                if (x.teamId) {
                    teamId = v.uuid(x.teamId, 'Team') as string;
                    const [team] = await query<{ name: string; branch_id: string | null; is_active: boolean }>(`SELECT name, branch_id, is_active FROM activities.teams WHERE tenant_id = $1 AND team_id = $2`, [context.tenantId, teamId]);
                    if (!team) invalid(`Team ${i + 1} was not found.`);
                    if (!team.is_active) invalid(`${team.name} is inactive.`);
                    if (f.branchId && team.branch_id && team.branch_id !== f.branchId) invalid(`${team.name} belongs to another branch.`);
                    if (context.restrictedBranchId && team.branch_id && team.branch_id !== context.restrictedBranchId) invalid(`${team.name} belongs to another branch.`);
                    if (teams.some(p => p.teamId === teamId)) invalid(`${team.name} is added twice.`);
                    name = team.name;
                } else {
                    name = v.requiredText(x.name, `Team ${i + 1} name`, { min: 2, max: 120 }) as string;
                    if (teams.some(p => p.name.toLowerCase() === name.toLowerCase())) invalid(`Two teams are called "${name}".`);
                }
                const studentIds = readIds(x.studentIds, name);
                if (studentIds.length > 100) invalid(`${name}: a team can have at most 100 players.`);
                if (teamId && studentIds.length && !entriesOpen) invalid(`${name}: players can be entered once ${notOpenReason.replace('the tournament is a draft', 'the tournament is published')}.`);
                for (const id of studentIds) {
                    const other = teams.find(p => p.studentIds.includes(id));
                    if (other) invalid(`A student is chosen for both ${other.name} and ${name}.`);
                }
                teams.push({ key, teamId, name, studentIds });
            }
        } else {
            if (Array.isArray(body.teams) && body.teams.length) invalid('Individual tournaments have no teams.');
            participants = readIds(body.participants, 'Participants');
            if (participants.length && !entriesOpen) invalid(`Participants can be entered once ${notOpenReason.replace('the tournament is a draft', 'the tournament is published')}.`);
            if (f.capacity && participants.length > f.capacity) invalid(`Only ${f.capacity} participants are allowed.`);
        }
        const chosen = isTeam ? teams.flatMap(p => p.studentIds) : participants;
        if (chosen.length > MAX_PLAYERS) invalid(`At most ${MAX_PLAYERS} players can be added at once.`);
        const entered = entriesOpen ? chosen : [];
        const visible = await studentIdsVisible(context);
        if (visible && chosen.some(id => !visible.has(id))) invalid('One of the students is outside your branch or batches.');
        let warnings: Array<{ reason: string }> = [];
        if (entered.length) {
            const checked = await checkEligibility(context, t, entered);
            if (checked.problems.length) invalid(`Not eligible: ${checked.problems.map(p => p.reason).join(' ')}`);
            warnings = checked.warnings;
        } else if (chosen.length) {
            // Roster only: still students of this academy, active
            const found = await query<{ student_id: string }>(`SELECT student_id FROM academics.students WHERE tenant_id = $1 AND status = 'active' AND student_id = ANY($2::uuid[])`, [context.tenantId, chosen]);
            if (found.length !== chosen.length) invalid('One of the chosen students was not found or is not active.');
        }

        // 3. Matches
        type PlannedMatch = { title: string; matchType: string; date: string; start: string; end: string; facilityId: string | null; venue: string | null; description: string | null;
            teamA: PlannedTeam | null; teamB: PlannedTeam | null; players: Array<{ studentId: string; side: string | null }> };
        const rawMatches = body.matches ?? [];
        if (!Array.isArray(rawMatches)) invalid('matches must be a list.');
        if (rawMatches.length > MAX_MATCHES) invalid(`At most ${MAX_MATCHES} matches can be added at once.`);
        const now = rawMatches.length ? await academyNow(context.tenantId) : null;
        const matches: PlannedMatch[] = [];
        for (const [i, x] of (rawMatches as Array<Record<string, unknown>>).entries()) {
            if (!x || typeof x !== 'object') invalid(`Match ${i + 1} is not valid.`);
            const title = v.requiredText(x.title, `Match ${i + 1} name`, { min: 3, max: 160 }) as string;
            const label = `Match "${title}"`;
            if (matches.some(m => m.title.toLowerCase() === title.toLowerCase())) invalid(`Two matches are called "${title}".`);
            const matchType = String(x.matchType ?? 'league').trim();
            if (!matchType || matchType.length > 60) invalid(`${label}: match type must be 1–60 characters.`);
            await requireMatchTypeAllowed(matchType);
            const date = v.date(x.eventDate, `${label} date`) as string;
            const start = v.time(x.startTime, `${label} start time`) as string;
            const end = v.time(x.endTime, `${label} end time`) as string;
            if (!start || !end) invalid(`${label}: start time and end time are required.`);
            if (end <= start) invalid(`${label}: the end time must be after the start time.`);
            if (date < f.startDate || date > f.endDate) invalid(`${label} must be played during the tournament (${f.startDate} to ${f.endDate}).`);
            if (now && (date < now.date || (date === now.date && start < now.time))) invalid(`${label} cannot be scheduled at a time that has already passed.`);
            const facilityId = v.uuid(x.facilityId || null, 'Facility', { optional: true }) ?? null;
            const venue = v.text(x.venue, `${label} venue`, { max: 160, optional: true }) ?? null;
            const description = v.text(x.description, `${label} description`, { max: 2000, optional: true }) ?? null;
            let teamA: PlannedTeam | null = null, teamB: PlannedTeam | null = null;
            let players: Array<{ studentId: string; side: string | null }> = [];
            if (isTeam) {
                const find = (k: unknown, which: string) => {
                    if (k === undefined || k === null || k === '') return null;
                    return teams.find(p => p.key === k) ?? invalid(`${label}: ${which} is not one of the tournament's teams.`);
                };
                teamA = find(x.teamAKey, 'Team A'); teamB = find(x.teamBKey, 'Team B');
                if (teamA && teamA === teamB) invalid(`${label}: Team A and Team B must be different teams.`);
                if ((matchType === 'league' || matchType === 'friendly') && (!teamA || !teamB)) invalid(`${label}: choose Team A and Team B for a league or friendly match.`);
                if (Array.isArray(x.players) && x.players.length) invalid(`${label}: in team matches each team's players are added automatically.`);
                if (entriesOpen) players = [...(teamA?.studentIds ?? []).map(studentId => ({ studentId, side: 'a' })), ...(teamB?.studentIds ?? []).map(studentId => ({ studentId, side: 'b' }))];
            } else {
                const raw = x.players ?? [];
                if (!Array.isArray(raw)) invalid(`${label}: players must be a list.`);
                if (raw.length > 200) invalid(`${label}: a match can have at most 200 players.`);
                players = (raw as Array<Record<string, unknown>>).map(p => ({
                    studentId: v.uuid(p?.studentId, 'Student') as string,
                    side: p?.side === undefined || p?.side === null || p?.side === '' ? null : String(p.side),
                }));
                if (new Set(players.map(p => p.studentId)).size !== players.length) invalid(`${label}: a player is listed twice.`);
                if (players.some(p => p.side !== null && p.side !== 'a' && p.side !== 'b')) invalid(`${label}: side must be A or B.`);
                if (players.some(p => !participants.includes(p.studentId))) invalid(`${label}: only the tournament's participants can play.`);
            }
            matches.push({ title, matchType, date, start, end, facilityId, venue, description, teamA, teamB, players });
        }

        // Everything is checked: save it all, or nothing
        const saved = await withTransaction(async tx => {
            const [row] = await tx.query<{ event_id: string }>(
                `INSERT INTO activities.events (tenant_id, branch_id, kind, title, code, discipline, tournament_type, age_group, skill_level, event_date, end_date,
                                                registration_start, registration_deadline, venue, capacity, entry_fee, description, notes, is_draft, created_by)
                 VALUES ($1, $2, 'tournament', $3, $4, $5, $6, $7, $8, $9::date, $10::date, $11::date, $12::date, $13, $14, $15, $16, $17, $18, $19) RETURNING event_id`,
                [context.tenantId, f.branchId, f.title, code, f.discipline, f.tournamentType, f.ageGroup, f.skillLevel, f.startDate, f.endDate,
                    f.registrationStart, f.registrationDeadline, f.venue, f.capacity, f.entryFee, f.description, notes, status === 'draft', context.actorId]);
            const tournamentId = row.event_id;
            const real: TournamentRow = { ...t, tournamentId };

            const teamIds = new Map<string, string>();
            for (const p of teams) {
                const teamId = await about(`Team "${p.name}"`, async () => {
                    let id = p.teamId;
                    if (!id) {
                        const [made] = await tx.query<{ result: { team_id: string } }>(`SELECT activities.fn_team_save($1, $2, $3::jsonb) AS result`,
                            [context.tenantId, context.actorId, JSON.stringify({ name: p.name, discipline: f.discipline, ageGroup: f.ageGroup, branchId: f.branchId })]);
                        id = made.result.team_id;
                        if (p.studentIds.length) {
                            await tx.query(`SELECT activities.fn_team_members_set($1, $2, $3, $4::jsonb)`,
                                [context.tenantId, context.actorId, id, JSON.stringify(p.studentIds.map(studentId => ({ studentId })))]);
                        }
                    }
                    await tx.query(`INSERT INTO activities.tournament_teams (tournament_id, team_id, tenant_id) VALUES ($1, $2, $3)`, [tournamentId, id, context.tenantId]);
                    return id as string;
                });
                teamIds.set(p.key, teamId);
            }

            let no = 0;
            const teamOf = new Map(teams.flatMap(p => p.studentIds.map(id => [id, teamIds.get(p.key)!] as const)));
            for (const id of entered) {
                no++;
                await tx.query(
                    `INSERT INTO activities.event_participants (event_id, student_id, entry_status, entry_no, team_id, registered_at, reviewed_by, reviewed_at)
                     VALUES ($1, $2, 'approved', $3, $4, clock_timestamp(), $5, clock_timestamp())`,
                    [tournamentId, id, no, teamOf.get(id) ?? null, context.actorId]);
                await ensureEntryInvoice(tx, context.tenantId, real, id);
            }

            const matchIds: string[] = [];
            for (const m of matches) {
                const matchId = await about(`Match "${m.title}"`, async () => {
                    const bookingId = m.facilityId
                        ? await bookFacility(tx, { tenantId: context.tenantId, actorId: context.actorId, facilityId: m.facilityId, date: m.date, start: m.start, end: m.end, title: `${f.title}: ${m.title}`, branchId: f.branchId })
                        : null;
                    const [ev] = await tx.query<{ event_id: string }>(
                        `INSERT INTO activities.events (tenant_id, branch_id, kind, title, discipline, event_date, start_time, end_time, venue, facility_id, booking_id,
                                                        team_id, team_b_id, opponent, home_away, match_type, notes, tournament_id, created_by)
                         VALUES ($1, $2, 'match', $3, $4, $5::date, $6::time, $7::time, $8, $9, $10, $11, $12, $13, 'neutral', $14, $15, $16, $17) RETURNING event_id`,
                        [context.tenantId, f.branchId, m.title, f.discipline, m.date, m.start, m.end, m.venue, m.facilityId, bookingId,
                            m.teamA ? teamIds.get(m.teamA.key) : null, m.teamB ? teamIds.get(m.teamB.key) : null, m.teamB?.name ?? null, m.matchType, m.description, tournamentId, context.actorId]);
                    for (const p of m.players) {
                        await tx.query(`INSERT INTO activities.event_participants (event_id, student_id, side, participation_status) VALUES ($1, $2, $3, 'registered')`, [ev.event_id, p.studentId, p.side]);
                    }
                    return ev.event_id;
                });
                matchIds.push(matchId);
            }

            await writeAudit(tx, {
                tenantId: context.tenantId, actorId: context.actorId, action: 'tournament.created', entityType: 'event', entityId: tournamentId,
                details: { title: f.title, code, status, setup: { teams: teams.map(p => p.name), entries: entered.length, rosterOnly: chosen.length - entered.length, matches: matches.length } },
            });
            if (dryRun) throw new DryRun();
            return { tournamentId, matchIds };
        }).catch(err => { if (err instanceof DryRun) return null; throw err; });

        if (!saved) return ok(context, { valid: true, code, entriesOpen, warnings });

        // Tell people only once everything is saved
        if (status === 'published') {
            await notifyEvent(context, saved.tournamentId, 'created').catch(() => undefined);
            for (const id of saved.matchIds) await notifyEvent(context, id, 'created').catch(() => undefined);
        }
        if (entered.length) {
            await notifyGuardians({
                tenantId: context.tenantId, studentIds: entered, page: 'tournaments', module: 'students', eventType: 'event.entered.parent', title: 'Entered for a tournament',
                message: `Your child has been entered for "${f.title}"${f.entryFee > 0 ? `. An entry fee invoice of ₹${f.entryFee} has been generated.` : '.'}`,
                entityType: 'event', entityId: saved.tournamentId, createdBy: context.actorId,
            }).catch(() => undefined);
        }
        return ok(context, { tournamentId: saved.tournamentId, code, teams: teams.length, entries: entered.length, matches: matches.length, entriesOpen, warnings }, 201);
    } catch (err) {
        return fail(err, context, req);
    }
}
