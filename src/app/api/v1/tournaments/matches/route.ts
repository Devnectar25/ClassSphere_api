import { requireModuleInAcademy } from '@/lib/activities/academy-type';
import { NextRequest } from 'next/server';
import { query, withTransaction } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { can } from '@/lib/auth';
import { ok, fail, problem } from '@/lib/api/respond';
import * as v from '@/lib/api/validate';
import { writeAudit } from '@/lib/billing/credit-ledger';
import { notifyGuardians } from '@/lib/notifications/service';
import { notifyEvent } from '@/lib/notifications/activity';
import { clearSide, fillTeamSide, requireMatchTypeAllowed } from '@/lib/activities/tournament-setup';
import {
    type TournamentRow, academyNow, bookFacility, conflict, fail as invalid, loadTournament, notFound, progressWinner, releaseBooking,
    requireOpen, requireTournamentManager, requireTournamentSchema,
} from '@/lib/activities/tournaments';

/**
 * Matches of a tournament (activities.events, kind 'match', tournament_id).
 * GET    ?tournamentId=        the tournament's matches with players, teams, facility and result
 * POST   { tournamentId, title, matchType, eventDate, startTime, endTime, facilityId?, venue?, teamAId?, teamBId?, description?, nextMatchId?, nextSlot? }
 * PUT    { tournamentId, matchId, ...fields }                       edit / reschedule (scheduled matches)
 *        { tournamentId, matchId, action: 'cancel' }
 *        { tournamentId, matchId, action: 'participants', participants: [{ studentId, side? }] }   before the match starts
 *        { tournamentId, matchId, action: 'attendance', studentId, participationStatus: 'played'|'absent' }
 *        { tournamentId, matchId, action: 'result', scoreA?, scoreB?, winnerSide?, winnerStudentId?, notes? }   saved as a draft
 *        { tournamentId, matchId, action: 'confirm' }               confirms the draft result: standings and knockout progression
 * DELETE ?tournamentId=&matchId=                                     a scheduled match without a result
 * Reads academics.read; changes students.write, except drafting a result and match attendance (attendance.write: coaches).
 */

const MATCH_SELECT = `
    m.event_id AS "matchId", m.title, m.match_type AS "matchType", m.event_date::text AS "matchDate",
    to_char(m.start_time, 'HH24:MI') AS "startTime", to_char(m.end_time, 'HH24:MI') AS "endTime", m.venue, m.facility_id AS "facilityId",
    f.name AS "facilityName", m.booking_id AS "bookingId", m.team_id AS "teamAId", ta.name AS "teamAName", m.team_b_id AS "teamBId", tb.name AS "teamBName",
    m.status, m.result_status AS "resultStatus", m.our_score AS "scoreA", m.opponent_score AS "scoreB", m.winner_side AS "winnerSide",
    m.winner_student_id AS "winnerStudentId", concat_ws(' ', ws.first_name, ws.last_name) AS "winnerStudentName", m.notes AS description,
    m.next_match_id AS "nextMatchId", nm.title AS "nextMatchTitle", m.next_slot AS "nextSlot"`;
const MATCH_FROM = `
    FROM activities.events m
    LEFT JOIN activities.facilities f ON f.facility_id = m.facility_id
    LEFT JOIN activities.teams ta ON ta.team_id = m.team_id
    LEFT JOIN activities.teams tb ON tb.team_id = m.team_b_id
    LEFT JOIN academics.students ws ON ws.student_id = m.winner_student_id
    LEFT JOIN activities.events nm ON nm.event_id = m.next_match_id`;

type MatchRow = {
    matchId: string; title: string; matchType: string | null; matchDate: string; startTime: string | null; endTime: string | null; venue: string | null;
    facilityId: string | null; bookingId: string | null; teamAId: string | null; teamBId: string | null; teamAName: string | null; teamBName: string | null;
    status: string; resultStatus: string | null; winnerSide: string | null; winnerStudentId: string | null; nextMatchId: string | null; nextSlot: string | null;
};

async function loadMatch(t: TournamentRow, matchId: unknown): Promise<MatchRow> {
    if (typeof matchId !== 'string' || !v.UUID.test(matchId)) invalid('matchId is not a valid id.');
    const [m] = await query<MatchRow>(`SELECT ${MATCH_SELECT} ${MATCH_FROM} WHERE m.event_id = $1 AND m.tournament_id = $2 AND m.kind = 'match'`, [matchId, t.tournamentId]);
    if (!m) notFound('Match');
    return m;
}

async function players(matchIds: string[]) {
    if (!matchIds.length) return [];
    return query<{ matchId: string; studentId: string; name: string; enrollmentNumber: string; side: string | null; participationStatus: string }>(
        `SELECT p.event_id AS "matchId", p.student_id AS "studentId", concat_ws(' ', s.first_name, s.last_name) AS name, s.enrollment_number AS "enrollmentNumber",
                p.side, p.participation_status AS "participationStatus"
         FROM activities.event_participants p JOIN academics.students s ON s.student_id = p.student_id
         WHERE p.event_id = ANY($1::uuid[]) ORDER BY p.side NULLS LAST, s.first_name`, [matchIds]);
}

export async function GET(req: NextRequest) {
    const context = await authorize(req, 'academics.read');
    if (context instanceof Response) return context;
    try {
        await requireModuleInAcademy(context, 'tournaments');
        await requireTournamentSchema();
        const t = await loadTournament(context, req.nextUrl.searchParams.get('tournamentId'));
        const rows = await query<MatchRow>(`SELECT ${MATCH_SELECT} ${MATCH_FROM} WHERE m.tournament_id = $1 AND m.kind = 'match' ORDER BY m.event_date, m.start_time NULLS LAST, m.title`, [t.tournamentId]);
        const list = await players(rows.map(r => r.matchId));
        return ok(context, rows.map(r => ({ ...r, participants: list.filter(p => p.matchId === r.matchId) })));
    } catch (err) {
        return fail(err, context, req);
    }
}

/** Reads and checks the match fields; on edit, missing fields keep their saved value. */
async function readMatch(tenantId: string, t: TournamentRow, body: Record<string, unknown>, saved?: MatchRow) {
    const has = (k: string) => Object.prototype.hasOwnProperty.call(body, k);
    const pick = <T>(k: string, read: () => T, keep: T) => (saved && !has(k) ? keep : read());
    const title = pick('title', () => v.requiredText(body.title, 'Match name / number', { min: 3, max: 160 }), saved?.title as string);
    const matchType = pick('matchType', () => {
        const mt = String(body.matchType ?? 'league').trim();
        if (!mt || mt.length > 60) invalid('Match type must be 1–60 characters.');
        return mt;
    }, saved?.matchType ?? 'league');
    if (matchType !== saved?.matchType) await requireMatchTypeAllowed(matchType);
    const matchDate = pick('eventDate', () => v.date(body.eventDate, 'Match date') as string, saved?.matchDate as string);
    const startTime = pick('startTime', () => v.time(body.startTime, 'Start time'), saved?.startTime as string);
    const endTime = pick('endTime', () => v.time(body.endTime, 'End time'), saved?.endTime as string);
    const venue = pick('venue', () => v.text(body.venue, 'Venue', { max: 160, optional: true }), saved?.venue ?? null);
    const facilityId = pick('facilityId', () => v.uuid(body.facilityId, 'Facility', { optional: true }), saved?.facilityId ?? null);
    const description = pick('description', () => v.text(body.description, 'Description', { max: 2000, optional: true }), (saved as unknown as { description?: string | null })?.description ?? null);
    if (!startTime || !endTime) invalid('Start time and end time are required.');
    if (endTime <= startTime) invalid('End time must be after the start time.');
    if (matchDate < t.startDate || matchDate > t.endDate) invalid(`The match must be played during the tournament (${t.startDate} to ${t.endDate}).`);

    let teamAId: string | null = null, teamBId: string | null = null, teamBName: string | null = null;
    if (t.tournamentType === 'team') {
        teamAId = pick('teamAId', () => v.uuid(body.teamAId, 'Team A', { optional: true }), saved?.teamAId ?? null);
        teamBId = pick('teamBId', () => v.uuid(body.teamBId, 'Team B', { optional: true }), saved?.teamBId ?? null);
        if (teamAId && teamAId === teamBId) invalid('Team A and Team B must be different teams.');
        const ids = [teamAId, teamBId].filter(Boolean) as string[];
        if (ids.length) {
            const reg = await query<{ team_id: string; name: string }>(
                `SELECT tt.team_id, tm.name FROM activities.tournament_teams tt JOIN activities.teams tm ON tm.team_id = tt.team_id WHERE tt.tournament_id = $1 AND tt.team_id = ANY($2::uuid[])`,
                [t.tournamentId, ids]);
            if (reg.length !== ids.length) invalid('Both teams must be registered in this tournament (Teams tab).');
            teamBName = reg.find(r => r.team_id === teamBId)?.name ?? null;
        }
        // Knockout slots may wait for the winners of earlier rounds; league and friendly matches name both teams
        if ((matchType === 'league' || matchType === 'friendly') && (!teamAId || !teamBId)) invalid('Choose Team A and Team B for a league or friendly match.');
    } else if (has('teamAId') || has('teamBId')) {
        if (body.teamAId || body.teamBId) invalid('Individual tournaments have no teams; add the players to the match instead.');
    }

    const nextMatchId = pick('nextMatchId', () => v.uuid(body.nextMatchId, 'Next match', { optional: true }), saved?.nextMatchId ?? null);
    const nextSlot = pick('nextSlot', () => (body.nextSlot === undefined || body.nextSlot === null || body.nextSlot === '' ? null : String(body.nextSlot)), saved?.nextSlot ?? null);
    if (nextMatchId) {
        if (nextSlot !== 'a' && nextSlot !== 'b') invalid('Choose which slot (A or B) the winner takes in the next match.');
        if (saved && nextMatchId === saved.matchId) invalid('A match cannot feed into itself.');
        const [next] = await query<{ event_date: string; status: string }>(`SELECT event_date::text, status FROM activities.events WHERE event_id = $1 AND tournament_id = $2`, [nextMatchId, t.tournamentId]);
        if (!next) invalid('The next match must belong to this tournament.');
        if (next.event_date < matchDate) invalid('The next match cannot be played before this one.');
        const [slotTaken] = await query(`SELECT 1 FROM activities.events WHERE next_match_id = $1 AND next_slot = $2 AND status <> 'cancelled' AND event_id IS DISTINCT FROM $3::uuid`, [nextMatchId, nextSlot, saved?.matchId ?? null]);
        if (slotTaken) conflict(`Slot ${nextSlot.toUpperCase()} of the next match is already fed by another match.`);
        // No loops: following the winners onwards must never come back to this match (QA BUG-T-10)
        if (saved) {
            let cursor: string | null = nextMatchId;
            for (let i = 0; cursor && i < 64; i++) {
                if (cursor === saved.matchId) invalid('This would make the knockout path loop back to this match.');
                const rows: Array<{ next_match_id: string | null }> = await query<{ next_match_id: string | null }>(`SELECT next_match_id FROM activities.events WHERE event_id = $1`, [cursor]);
                cursor = rows[0]?.next_match_id ?? null;
            }
        }
    } else if (nextSlot) invalid('Choose the next match for the winner first.');
    // Not in the past: players are fixed at kick-off, so a match cannot start at a time already gone (QA BUG-T-12)
    const moved = !saved || matchDate !== saved.matchDate || startTime !== saved.startTime;
    if (moved) {
        const now = await academyNow(tenantId);
        if (matchDate < now.date || (matchDate === now.date && startTime < now.time)) invalid('The match cannot be scheduled at a time that has already passed.');
    }
    return { title, matchType, matchDate, startTime, endTime, venue, facilityId, description, teamAId, teamBId, teamBName, nextMatchId, nextSlot: nextMatchId ? nextSlot : null };
}

export async function POST(req: NextRequest) {
    const context = await authorize(req, 'students.write');
    if (context instanceof Response) return context;
    try {
        await requireModuleInAcademy(context, 'tournaments');
        await requireTournamentSchema();
        const body = await req.json();
        requireTournamentManager(context);
        const t = await loadTournament(context, body?.tournamentId, { write: true });
        requireOpen(t);
        const f = await readMatch(context.tenantId, t, body);
        const [dup] = await query(`SELECT 1 FROM activities.events WHERE tournament_id = $1 AND lower(title) = lower($2) AND status <> 'cancelled'`, [t.tournamentId, f.title]);
        if (dup) return problem(context, req, 409, 'Conflict', `This tournament already has a match called "${f.title}".`);
        const matchId = await withTransaction(async tx => {
            const bookingId = f.facilityId
                ? await bookFacility(tx, { tenantId: context.tenantId, actorId: context.actorId, facilityId: f.facilityId, date: f.matchDate, start: f.startTime, end: f.endTime, title: `${t.title}: ${f.title}`, branchId: t.branchId })
                : null;
            const [row] = await tx.query<{ event_id: string }>(
                `INSERT INTO activities.events (tenant_id, branch_id, kind, title, discipline, event_date, start_time, end_time, venue, facility_id, booking_id,
                                                team_id, team_b_id, opponent, home_away, match_type, notes, tournament_id, next_match_id, next_slot, created_by)
                 VALUES ($1, $2, 'match', $3, $4, $5::date, $6::time, $7::time, $8, $9, $10, $11, $12, $13, 'neutral', $14, $15, $16, $17, $18, $19) RETURNING event_id`,
                [context.tenantId, t.branchId, f.title, t.discipline, f.matchDate, f.startTime, f.endTime, f.venue, f.facilityId, bookingId,
                    f.teamAId, f.teamBId, f.teamBName, f.matchType, f.description, t.tournamentId, f.nextMatchId, f.nextSlot, context.actorId]);
            // Each team's approved players play on its side
            if (f.teamAId) await fillTeamSide(tx, t.tournamentId, row.event_id, f.teamAId, 'a');
            if (f.teamBId) await fillTeamSide(tx, t.tournamentId, row.event_id, f.teamBId, 'b');
            await writeAudit(tx, { tenantId: context.tenantId, actorId: context.actorId, action: 'tournament.match_created', entityType: 'event', entityId: row.event_id, details: { tournamentId: t.tournamentId, ...f } });
            return row.event_id;
        });
        if (!t.isDraft) await notifyEvent(context, matchId, 'created');
        return ok(context, { matchId }, 201);
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function PUT(req: NextRequest) {
    // Coaches may draft results and mark who played; everything else needs students.write
    const context = await authorize(req, 'attendance.write');
    if (context instanceof Response) return context;
    try {
        await requireModuleInAcademy(context, 'tournaments');
        await requireTournamentSchema();
        const body = await req.json();
        const action = body?.action as string | undefined;
        const managerOnly = !['result', 'attendance'].includes(String(action));
        if (managerOnly && !context.isPlatformAdmin && !can(context.actorRole, 'students.write')) {
            return problem(context, req, 403, 'Forbidden', 'Only a manager can change matches. Coaches can record results and who played.');
        }
        if (managerOnly) requireTournamentManager(context);
        const t = await loadTournament(context, body?.tournamentId, { write: managerOnly });
        requireOpen(t);
        const m = await loadMatch(t, body?.matchId);
        const clock = await academyNow(context.tenantId);
        const started = m.matchDate < clock.date || (m.matchDate === clock.date && (m.startTime ?? '00:00') <= clock.time);

        if (action === 'cancel') {
            if (m.status !== 'scheduled') return problem(context, req, 409, 'Conflict', `This match is already ${m.status}.`);
            await withTransaction(async tx => {
                await tx.query(`UPDATE activities.events SET status = 'cancelled', updated_at = clock_timestamp() WHERE event_id = $1`, [m.matchId]);
                await releaseBooking(tx, m.bookingId);
                await writeAudit(tx, { tenantId: context.tenantId, actorId: context.actorId, action: 'tournament.match_cancelled', entityType: 'event', entityId: m.matchId, details: { title: m.title } });
            });
            await notifyEvent(context, m.matchId, 'cancelled');
            const ids = (await players([m.matchId])).map(p => p.studentId);
            if (ids.length) await notifyGuardians({ tenantId: context.tenantId, studentIds: ids, page: 'tournaments', module: 'students', eventType: 'event.cancelled.parent', title: 'Match cancelled', message: `"${m.title}" in ${t.title} has been cancelled.`, entityType: 'event', entityId: m.matchId, createdBy: context.actorId });
            return ok(context, { matchId: m.matchId, cancelled: true });
        }

        if (action === 'participants') {
            if (m.status !== 'scheduled') return problem(context, req, 409, 'Conflict', 'Players can only be changed on a scheduled match.');
            if (started) return problem(context, req, 409, 'Conflict', 'This match has started; its players can no longer be changed.');
            if (!Array.isArray(body.participants)) return problem(context, req, 400, 'Validation Error', 'participants must be a list.');
            if (body.participants.length > 200) return problem(context, req, 400, 'Validation Error', 'A match can have at most 200 players.');
            const list = body.participants.map((p: { studentId?: unknown; side?: unknown }) => ({
                studentId: v.uuid(p?.studentId, 'Student') as string,
                side: p?.side === undefined || p?.side === null || p?.side === '' ? null : String(p.side),
            }));
            const ids = list.map((p: { studentId: string }) => p.studentId);
            if (new Set(ids).size !== ids.length) return problem(context, req, 400, 'Validation Error', 'A student can be added to a match only once.');
            if (list.some((p: { side: string | null }) => p.side !== null && p.side !== 'a' && p.side !== 'b')) return problem(context, req, 400, 'Validation Error', 'Side must be A or B.');
            if (t.tournamentType === 'team' && list.some((p: { side: string | null }) => !p.side)) return problem(context, req, 400, 'Validation Error', 'Put every player in Team A or Team B.');
            // Only approved entrants of this tournament; in team tournaments a player plays for their own team
            const entries = await query<{ student_id: string; name: string; team_id: string | null }>(
                `SELECT p.student_id, concat_ws(' ', s.first_name, s.last_name) AS name, p.team_id FROM activities.event_participants p JOIN academics.students s ON s.student_id = p.student_id
                 WHERE p.event_id = $1 AND p.entry_status = 'approved' AND p.student_id = ANY($2::uuid[])`, [t.tournamentId, ids]);
            const byId = new Map(entries.map(e => [e.student_id, e]));
            const missing = ids.filter((id: string) => !byId.has(id));
            if (missing.length) return problem(context, req, 400, 'Validation Error', `Only approved entries of this tournament can play. ${missing.length} selected student(s) have no approved entry.`);
            if (t.tournamentType === 'team') {
                for (const p of list) {
                    const team = p.side === 'a' ? m.teamAId : m.teamBId;
                    const entry = byId.get(p.studentId)!;
                    if (!team) return problem(context, req, 400, 'Validation Error', `Team ${p.side.toUpperCase()} of this match is not decided yet.`);
                    if (entry.team_id && entry.team_id !== team) return problem(context, req, 400, 'Validation Error', `${entry.name} is entered for another team.`);
                }
            }
            await withTransaction(async tx => {
                await tx.query(`DELETE FROM activities.event_participants WHERE event_id = $1 AND NOT (student_id = ANY($2::uuid[]))`, [m.matchId, ids]);
                for (const p of list) {
                    await tx.query(
                        `INSERT INTO activities.event_participants (event_id, student_id, side, participation_status) VALUES ($1, $2, $3, 'registered')
                         ON CONFLICT (event_id, student_id) DO UPDATE SET side = EXCLUDED.side`, [m.matchId, p.studentId, p.side]);
                }
                await writeAudit(tx, { tenantId: context.tenantId, actorId: context.actorId, action: 'tournament.match_players', entityType: 'event', entityId: m.matchId, details: { players: list } });
            });
            return ok(context, { matchId: m.matchId, players: list.length });
        }

        if (action === 'attendance') {
            const studentId = v.uuid(body.studentId, 'Student') as string;
            const ps = String(body.participationStatus ?? '');
            if (ps !== 'played' && ps !== 'absent' && ps !== 'registered') return problem(context, req, 400, 'Validation Error', 'participationStatus must be played, absent or registered.');
            if (!started && ps !== 'registered') return problem(context, req, 409, 'Conflict', 'Who played can be recorded once the match has started.');
            const [row] = await query(`UPDATE activities.event_participants SET participation_status = $3 WHERE event_id = $1 AND student_id = $2 RETURNING student_id`, [m.matchId, studentId, ps]);
            if (!row) return problem(context, req, 404, 'Not Found', 'This student is not in the match.');
            return ok(context, { matchId: m.matchId, studentId, participationStatus: ps });
        }

        if (action === 'result') {
            if (m.status === 'cancelled') return problem(context, req, 409, 'Conflict', 'This match is cancelled.');
            if (m.resultStatus === 'confirmed' || (m.status === 'completed' && !m.resultStatus)) return problem(context, req, 409, 'Conflict', 'This result is confirmed and can no longer be changed.');
            if (!started) return problem(context, req, 409, 'Conflict', 'A result can be recorded once the match has started.');
            const scoreA = v.text(body.scoreA, 'Score A', { max: 40, optional: true });
            const scoreB = v.text(body.scoreB, 'Score B', { max: 40, optional: true });
            let winnerSide = body.winnerSide === undefined || body.winnerSide === null || body.winnerSide === '' ? null : String(body.winnerSide);
            const winnerStudentId = v.uuid(body.winnerStudentId, 'Winner', { optional: true });
            if (winnerSide && !['a', 'b', 'draw'].includes(winnerSide)) return problem(context, req, 400, 'Validation Error', 'Winner must be A, B or draw.');
            if (!winnerSide && !winnerStudentId && scoreA && scoreB && /^\d+$/.test(scoreA) && /^\d+$/.test(scoreB)) {
                winnerSide = Number(scoreA) > Number(scoreB) ? 'a' : Number(scoreA) < Number(scoreB) ? 'b' : 'draw';
            }
            if (!winnerSide && !winnerStudentId) return problem(context, req, 400, 'Validation Error', 'Choose the winner (or draw), or enter both scores.');
            const knockout = ['quarter_final', 'semi_final', 'final'].includes(m.matchType ?? '') || Boolean(m.nextMatchId);
            if (knockout && winnerSide === 'draw') return problem(context, req, 400, 'Validation Error', 'A knockout match needs a winner (no draw).');
            if (t.tournamentType === 'team' && (!m.teamAId || !m.teamBId)) return problem(context, req, 409, 'Conflict', 'Both teams must be set before a result can be recorded.');
            if (winnerStudentId) {
                const [p] = await query<{ side: string | null }>(`SELECT side FROM activities.event_participants WHERE event_id = $1 AND student_id = $2`, [m.matchId, winnerStudentId]);
                if (!p) return problem(context, req, 400, 'Validation Error', 'The winner must be one of the match players.');
                // The winning player decides the side, and must not contradict it (QA retest NEW-3/NEW-4)
                if (winnerSide === 'draw') return problem(context, req, 400, 'Validation Error', 'A draw has no winning player.');
                if (p.side && winnerSide && winnerSide !== p.side) return problem(context, req, 400, 'Validation Error', `The winning player is on side ${p.side.toUpperCase()}, not side ${winnerSide.toUpperCase()}.`);
                if (p.side && !winnerSide) winnerSide = p.side;
            }
            // Individual matches: a winning side must have players on it (QA BUG-T-03)
            if (t.tournamentType === 'individual' && (winnerSide === 'a' || winnerSide === 'b') && !winnerStudentId) {
                const [onSide] = await query(`SELECT 1 FROM activities.event_participants WHERE event_id = $1 AND side = $2`, [m.matchId, winnerSide]);
                if (!onSide) return problem(context, req, 400, 'Validation Error', `Side ${winnerSide.toUpperCase()} has no players. Put the players on sides A and B, or choose the winning player.`);
            }
            const result = winnerSide === 'draw' ? 'draw' : winnerSide === 'a' ? 'won' : winnerSide === 'b' ? 'lost' : null;
            await query(
                `UPDATE activities.events SET our_score = $2, opponent_score = $3, winner_side = $4, winner_student_id = $5, result = $6, status = 'completed', result_status = 'draft',
                        updated_at = clock_timestamp() WHERE event_id = $1`,
                [m.matchId, scoreA, scoreB, winnerSide, winnerStudentId, result]);
            await writeAudit({ query }, { tenantId: context.tenantId, actorId: context.actorId, action: 'tournament.result_drafted', entityType: 'event', entityId: m.matchId, details: { scoreA, scoreB, winnerSide, winnerStudentId } });
            return ok(context, { matchId: m.matchId, resultStatus: 'draft' });
        }

        if (action === 'confirm') {
            if (m.status !== 'completed' || m.resultStatus !== 'draft') return problem(context, req, 409, 'Conflict', 'There is no draft result to confirm.');
            const progressed = await withTransaction(async tx => {
                await tx.query(`UPDATE activities.events SET result_status = 'confirmed', updated_at = clock_timestamp() WHERE event_id = $1`, [m.matchId]);
                const next = await progressWinner(tx, { eventId: m.matchId, nextMatchId: m.nextMatchId, nextSlot: m.nextSlot, winnerSide: m.winnerSide, teamId: m.teamAId, teamBId: m.teamBId, winnerStudentId: m.winnerStudentId });
                await writeAudit(tx, { tenantId: context.tenantId, actorId: context.actorId, action: 'tournament.result_confirmed', entityType: 'event', entityId: m.matchId, details: { winnerSide: m.winnerSide, next } });
                return next;
            });
            await notifyEvent(context, m.matchId, 'result');
            const ids = (await players([m.matchId])).map(p => p.studentId);
            if (ids.length) await notifyGuardians({ tenantId: context.tenantId, studentIds: ids, page: 'tournaments', module: 'students', eventType: 'event.result.parent', title: 'Match result', message: `The result of "${m.title}" (${t.title}) is published.`, entityType: 'event', entityId: m.matchId, createdBy: context.actorId });
            return ok(context, { matchId: m.matchId, resultStatus: 'confirmed', progressedTo: progressed });
        }

        if (action) return problem(context, req, 400, 'Validation Error', 'action must be cancel, participants, attendance, result or confirm.');

        // Edit / reschedule
        if (m.status !== 'scheduled') return problem(context, req, 409, 'Conflict', 'Only a scheduled match can be edited.');
        const f = await readMatch(context.tenantId, t, body, m);
        const [dup] = await query(`SELECT 1 FROM activities.events WHERE tournament_id = $1 AND lower(title) = lower($2) AND status <> 'cancelled' AND event_id <> $3`, [t.tournamentId, f.title, m.matchId]);
        if (dup) return problem(context, req, 409, 'Conflict', `This tournament already has a match called "${f.title}".`);
        const moved = f.matchDate !== m.matchDate || f.startTime !== m.startTime || f.endTime !== m.endTime || f.facilityId !== m.facilityId;
        await withTransaction(async tx => {
            let bookingId = m.bookingId;
            if (moved) {
                await releaseBooking(tx, m.bookingId);
                bookingId = f.facilityId
                    ? await bookFacility(tx, { tenantId: context.tenantId, actorId: context.actorId, facilityId: f.facilityId, date: f.matchDate, start: f.startTime, end: f.endTime, title: `${t.title}: ${f.title}`, branchId: t.branchId, ignoreBookingId: m.bookingId, ignoreMatchId: m.matchId })
                    : null;
            }
            await tx.query(
                `UPDATE activities.events SET title = $2, match_type = $3, event_date = $4::date, start_time = $5::time, end_time = $6::time, venue = $7, facility_id = $8, booking_id = $9,
                        team_id = $10, team_b_id = $11, opponent = $12, notes = $13, next_match_id = $14, next_slot = $15, updated_at = clock_timestamp() WHERE event_id = $1`,
                [m.matchId, f.title, f.matchType, f.matchDate, f.startTime, f.endTime, f.venue, f.facilityId, bookingId, f.teamAId, f.teamBId, f.teamBName, f.description, f.nextMatchId, f.nextSlot]);
            // A side whose team changed takes the new team's players
            if (t.tournamentType === 'team') {
                for (const [side, before, after] of [['a', m.teamAId, f.teamAId], ['b', m.teamBId, f.teamBId]] as const) {
                    if (before === after) continue;
                    await clearSide(tx, m.matchId, side);
                    if (after) await fillTeamSide(tx, t.tournamentId, m.matchId, after, side);
                }
            }
            await writeAudit(tx, { tenantId: context.tenantId, actorId: context.actorId, action: 'tournament.match_updated', entityType: 'event', entityId: m.matchId, details: f });
        });
        if (!t.isDraft) {
            await notifyEvent(context, m.matchId, moved ? 'rescheduled' : 'updated');
            const ids = moved ? (await players([m.matchId])).map(p => p.studentId) : [];
            if (ids.length) await notifyGuardians({ tenantId: context.tenantId, studentIds: ids, page: 'tournaments', module: 'students', eventType: 'event.moved.parent', title: 'Match rescheduled', message: `"${f.title}" (${t.title}) is now on ${f.matchDate} at ${f.startTime}.`, entityType: 'event', entityId: m.matchId, createdBy: context.actorId });
        }
        return ok(context, { matchId: m.matchId });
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
        const m = await loadMatch(t, sp.get('matchId'));
        if (m.status === 'completed') return problem(context, req, 409, 'Conflict', 'A match with a result cannot be deleted.');
        const [feeds] = await query<{ title: string }>(`SELECT title FROM activities.events WHERE next_match_id = $1 AND status = 'completed' LIMIT 1`, [m.matchId]);
        if (feeds) return problem(context, req, 409, 'Conflict', `The winner of "${feeds.title}" has already moved into this match.`);
        await withTransaction(async tx => {
            await releaseBooking(tx, m.bookingId);
            await tx.query(`UPDATE activities.events SET next_match_id = NULL, next_slot = NULL WHERE next_match_id = $1`, [m.matchId]);
            await tx.query(`DELETE FROM activities.events WHERE event_id = $1`, [m.matchId]);
            await writeAudit(tx, { tenantId: context.tenantId, actorId: context.actorId, action: 'tournament.match_deleted', entityType: 'event', entityId: m.matchId, details: { title: m.title, tournamentId: t.tournamentId } });
        });
        return ok(context, { matchId: m.matchId, deleted: true });
    } catch (err) {
        return fail(err, context, req);
    }
}
