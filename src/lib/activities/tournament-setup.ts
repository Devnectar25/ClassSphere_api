import { query } from '@/lib/db/db';
import * as v from '@/lib/api/validate';
import { branchForWrite } from '@/lib/activities/scope';
import type { RequestContext } from '@/lib/api/context';
import { studentIdsVisible } from '@/lib/api/scope';
import { MATCH_TYPES, type TournamentRow, ageLimit, conflict, fail as invalid, nextTournamentCode } from '@/lib/activities/tournaments';

/**
 * Shared by POST/PUT /tournaments and POST /tournaments/setup (the Create Tournament wizard):
 * reading and checking the tournament fields and code, and listing students who may enter.
 */

/** Reads and checks the tournament fields. `saved` is the current tournament on edit (missing fields keep their value). */
export async function readFields(context: { tenantId: string; restrictedBranchId: string | null }, body: Record<string, unknown>, day: string, saved?: TournamentRow) {
    const has = (k: string) => Object.prototype.hasOwnProperty.call(body, k);
    const pick = <T>(k: string, read: () => T, keep: T) => (saved && !has(k) ? keep : read());
    const title = pick('title', () => v.requiredText(body.title, 'Tournament name', { min: 3, max: 160 }), saved?.title as string);
    const discipline = pick('discipline', () => v.requiredText(body.discipline, 'Sport', { min: 2, max: 80 }), saved?.discipline ?? '');
    const tournamentType = pick('tournamentType', () => {
        const t = String(body.tournamentType ?? '');
        if (t !== 'individual' && t !== 'team') invalid('Tournament type must be Individual or Team.');
        return t as 'individual' | 'team';
    }, saved?.tournamentType as 'individual' | 'team');
    const ageGroup = pick('ageGroup', () => v.text(body.ageGroup, 'Age group', { max: 40, optional: true }), saved?.ageGroup ?? null);
    const skillLevel = pick('skillLevel', () => v.text(body.skillLevel, 'Skill level', { max: 60, optional: true }), saved?.skillLevel ?? null);
    const startDate = pick('startDate', () => v.date(body.startDate, 'Start date') as string, saved?.startDate as string);
    const endDate = pick('endDate', () => v.date(body.endDate, 'End date') as string, saved?.endDate as string);
    const registrationStart = pick('registrationStart', () => v.date(body.registrationStart, 'Registration start date', { optional: true }), saved?.registrationStart ?? null);
    const registrationDeadline = pick('registrationDeadline', () => v.date(body.registrationDeadline, 'Registration closing date', { optional: true }), saved?.registrationDeadline ?? null);
    const venue = pick('venue', () => v.text(body.venue, 'Venue', { max: 160, optional: true }), saved?.venue ?? null);
    const capacity = pick('capacity', () => v.num(body.capacity, tournamentType === 'team' ? 'Maximum number of teams' : 'Maximum number of participants', { min: 2, max: 10000, integer: true, optional: true }), saved?.capacity ?? null);
    const entryFee = pick('entryFee', () => v.num(body.entryFee ?? 0, 'Entry fee', { min: 0, max: 1_000_000 }) as number, saved?.entryFee ?? 0);
    if (Math.round(entryFee * 100) !== entryFee * 100) invalid('Entry fee can have at most 2 decimal places.');
    const description = pick('description', () => {
        if (body.description !== undefined && body.description !== null && typeof body.description !== 'string') invalid('Description must be text.');
        const d = String(body.description ?? '').trim();
        if (d.length > 4000) invalid('Description and rules must be 4,000 characters or fewer.');
        return d || null;
    }, saved?.description ?? null);
    const branchId = saved && !has('branchId') && !context.restrictedBranchId ? saved.branchId : branchForWrite(context as never, body.branchId);
    if (branchId) {
        if (!v.UUID.test(branchId)) invalid('Branch is not a valid id.');
        const [b] = await query(`SELECT 1 FROM tenant.branches WHERE tenant_id = $1 AND branch_id = $2`, [context.tenantId, branchId]);
        if (!b) invalid('Branch not found.');
    }

    // Dates: a real period, not in the past when created, registration inside the allowed window
    if (endDate < startDate) invalid('End date must be on or after the start date.');
    const days = (Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / 86_400_000;
    if (days > 60) invalid('A tournament cannot last more than 60 days.');
    if (!saved && startDate < day) invalid('Start date cannot be in the past.');
    if (saved && startDate !== saved.startDate && startDate < day) invalid('A tournament cannot be moved into the past.');
    if ((Date.parse(`${startDate}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / 86_400_000 > 730) invalid('Start date cannot be more than 2 years ahead.');
    if (registrationStart && registrationStart > startDate) invalid('Registration must open on or before the start date.');
    if (registrationDeadline && registrationDeadline > startDate) invalid('Registration must close on or before the start date.');
    if (registrationStart && registrationDeadline && registrationDeadline < registrationStart) invalid('Registration must close on or after it opens.');
    if (!saved && registrationDeadline && registrationDeadline < day) invalid('Registration closing date cannot be in the past.');
    return { title, discipline, tournamentType, ageGroup, skillLevel, startDate, endDate, registrationStart, registrationDeadline, venue, capacity, entryFee, description, branchId };
}

export async function readCode(tenantId: string, raw: unknown, startDate: string, exceptId?: string) {
    let code = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
    if (!code) code = await nextTournamentCode(tenantId, startDate.slice(0, 4));
    if (!/^[A-Z0-9][A-Z0-9-]{1,29}$/.test(code)) invalid('Tournament code must be 2–30 letters, numbers or hyphens.');
    const [taken] = await query(`SELECT 1 FROM activities.events WHERE tenant_id = $1 AND lower(code) = lower($2) AND event_id IS DISTINCT FROM $3::uuid`, [tenantId, code, exceptId ?? null]);
    if (taken) conflict(`Tournament code ${code} is already used. Choose another code.`);
    return code;
}


/** What eligibility depends on: the sport, the age group on the start date and the branch (a tournament, or one being set up). */
export type EligibilityBasis = Pick<TournamentRow, 'discipline' | 'ageGroup' | 'startDate' | 'branchId'> & { tournamentId: string | null };

/**
 * Students who may be entered, with the reason when they are not eligible: active, of the user's (or the tournament's)
 * branch, enrolled in the sport, under the age limit on the start date. With a tournament, their current entry status too.
 */
export async function listCandidates(context: RequestContext, t: EligibilityBasis, opts: { search?: string; batchId?: string | null; branchId?: string | null } = {}) {
    const visible = await studentIdsVisible(context);
    const search = (opts.search ?? '').trim().toLowerCase().slice(0, 80);
    const branch = context.restrictedBranchId ?? t.branchId ?? opts.branchId ?? null;
    const rows = await query<{ student_id: string; name: string; enrollment_number: string; branch_name: string | null; date_of_birth: string | null; batches: string | null; sports: string | null; levels: string | null; entry_status: string | null; batch_ids: string[] | null; course_ids: string[] | null }>(
        `SELECT s.student_id, concat_ws(' ', s.first_name, s.last_name) AS name, s.enrollment_number, br.name AS branch_name, s.date_of_birth::text AS date_of_birth,
                string_agg(DISTINCT b.name, ', ') AS batches, string_agg(DISTINCT c.category, ',') AS sports, string_agg(DISTINCT c.level, ',') AS levels,
                array_remove(array_agg(DISTINCT b.batch_id::text), NULL) AS batch_ids, array_remove(array_agg(DISTINCT c.course_id::text), NULL) AS course_ids,
                (SELECT p.entry_status FROM activities.event_participants p WHERE p.event_id = $2::uuid AND p.student_id = s.student_id) AS entry_status
         FROM academics.students s
         LEFT JOIN tenant.branches br ON br.branch_id = s.branch_id
         LEFT JOIN academics.enrollments en ON en.student_id = s.student_id AND en.status IN ('enrolled', 'confirmed', 'active', 'approved')
         LEFT JOIN academics.batches b ON b.batch_id = en.batch_id
         LEFT JOIN academics.courses c ON c.course_id = b.course_id
         WHERE s.tenant_id = $1 AND s.status = 'active' AND ($3::uuid IS NULL OR s.branch_id = $3::uuid)
           AND ($4::uuid IS NULL OR EXISTS (SELECT 1 FROM academics.enrollments e2 WHERE e2.student_id = s.student_id AND e2.batch_id = $4::uuid AND e2.status IN ('enrolled', 'confirmed', 'active', 'approved')))
           AND ($5 = '' OR lower(concat_ws(' ', s.first_name, s.last_name, s.enrollment_number)) LIKE '%' || $5 || '%')
         GROUP BY s.student_id, br.name ORDER BY s.first_name, s.last_name LIMIT 300`,
        [context.tenantId, t.tournamentId, branch, opts.batchId ?? null, search]);
    const sport = (t.discipline ?? '').trim().toLowerCase();
    const limit = ageLimit(t.ageGroup);
    const ageAt = (dob: string) => {
        const [by, bm, bd] = dob.split('-').map(Number), [y, m, d] = t.startDate.split('-').map(Number);
        return y - by - (m < bm || (m === bm && d < bd) ? 1 : 0);
    };
    return rows.filter(r => !visible || visible.has(r.student_id)).map(r => {
        const sports = (r.sports ?? '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
        const ageAtStart = r.date_of_birth ? ageAt(r.date_of_birth) : null;
        let reason: string | null = null;
        if (sport && !sports.includes(sport)) reason = `Not enrolled in ${t.discipline}`;
        if (!reason && limit !== null) {
            if (ageAtStart === null) reason = 'No date of birth';
            else if (ageAtStart >= limit) reason = `Age ${ageAtStart} (over ${t.ageGroup})`;
        }
        return { studentId: r.student_id, name: r.name, enrollmentNumber: r.enrollment_number, branchName: r.branch_name, batches: r.batches, sports: r.sports, levels: r.levels, ageAtStart,
            batchIds: r.batch_ids ?? [], courseIds: r.course_ids ?? [], entryStatus: r.entry_status, eligible: !reason, reason };
    });
}

let customTypesReady: boolean | null = null;
/**
 * A match type typed in ("Other") needs migration 044; before it runs, the database accepts only the fixed types.
 * Refuses with a clear message instead of a database error.
 */
export async function requireMatchTypeAllowed(matchType: string) {
    if ((MATCH_TYPES as readonly string[]).includes(matchType)) return;
    if (!customTypesReady) {
        const [row] = await query<{ def: string }>(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'events_match_type_check'`);
        customTypesReady = !row || !row.def.includes('quarter_final');
    }
    if (!customTypesReady) invalid('Typed match types need a database update (migration 044) that has not been applied yet. Choose a match type from the list for now.');
}

type Db = { query: <R = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<R[]> };

/**
 * Team matches follow their teams: a team's approved players play on its side. Puts them into one match (skipping
 * players already in it).
 */
export async function fillTeamSide(db: Db, tournamentId: string, matchId: string, teamId: string, side: 'a' | 'b') {
    await db.query(
        `INSERT INTO activities.event_participants (event_id, student_id, side, participation_status)
         SELECT $2, p.student_id, $4, 'registered' FROM activities.event_participants p
         WHERE p.event_id = $1 AND p.team_id = $3 AND p.entry_status = 'approved'
         ON CONFLICT (event_id, student_id) DO NOTHING`, [tournamentId, matchId, teamId, side]);
}

/** Takes everyone off one side of a match (its team changed). */
export async function clearSide(db: Db, matchId: string, side: 'a' | 'b') {
    await db.query(`DELETE FROM activities.event_participants WHERE event_id = $1 AND side = $2`, [matchId, side]);
}

/** The academy's date and time now; read it before a transaction and pass it to the helpers below. */
export type AcademyNow = { date: string; time: string };

/** Adds newly approved players of a team to its matches that have not started yet. */
export async function joinUpcomingMatches(db: Db, now: AcademyNow, tournamentId: string, teamId: string, studentIds: string[]) {
    if (!studentIds.length) return;
    await db.query(
        `INSERT INTO activities.event_participants (event_id, student_id, side, participation_status)
         SELECT m.event_id, s.id, CASE WHEN m.team_id = $2 THEN 'a' ELSE 'b' END, 'registered'
         FROM activities.events m CROSS JOIN unnest($3::uuid[]) AS s(id)
         WHERE m.tournament_id = $1 AND m.kind = 'match' AND m.status = 'scheduled' AND (m.team_id = $2 OR m.team_b_id = $2)
           AND (m.event_date > $4::date OR (m.event_date = $4::date AND COALESCE(m.start_time, '00:00') > $5::time))
         ON CONFLICT (event_id, student_id) DO NOTHING`, [tournamentId, teamId, studentIds, now.date, now.time]);
}

/** Takes players off a team's matches that have not started yet (they moved to another team). */
export async function leaveUpcomingMatches(db: Db, now: AcademyNow, tournamentId: string, studentIds: string[]) {
    if (!studentIds.length) return;
    await db.query(
        `DELETE FROM activities.event_participants p USING activities.events m
         WHERE p.event_id = m.event_id AND m.tournament_id = $1 AND m.kind = 'match' AND m.status = 'scheduled' AND p.student_id = ANY($2::uuid[])
           AND (m.event_date > $3::date OR (m.event_date = $3::date AND COALESCE(m.start_time, '00:00') > $4::time))`, [tournamentId, studentIds, now.date, now.time]);
}
