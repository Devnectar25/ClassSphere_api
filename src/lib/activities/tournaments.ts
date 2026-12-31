import type { RequestContext } from '@/lib/api/context';
import { query } from '@/lib/db/db';
import { academyToday } from '@/lib/billing/course-period';
import * as v from '@/lib/api/validate';

/**
 * Tournament Management (migration 043). A tournament is an activities.events row of kind 'tournament'; its matches are
 * events of kind 'match' with tournament_id; entries are event_participants of the tournament and match players are
 * event_participants of the match. These helpers hold the rules shared by the /tournaments routes.
 */

type Db = { query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]> };

export const MATCH_TYPES = ['league', 'quarter_final', 'semi_final', 'final', 'friendly', 'round'] as const;
export const ENTRY_STATUSES = ['pending', 'approved', 'rejected', 'cancelled'] as const;
/** Entries that hold a place in the tournament */
export const LIVE_ENTRY = ['pending', 'approved'];

export function fail(message: string, code = '22023'): never {
    throw Object.assign(new Error(message), { code });
}
export const notFound = (what: string): never => fail(`${what} not found.`, 'P0002');
export const conflict = (message: string): never => fail(message, '23505');
export const forbidden = (message: string): never => fail(message, '42501');

let columnsReady: boolean | null = null;
/** Whether migration 043 has run (the module needs its columns) */
export async function requireTournamentSchema() {
    if (!columnsReady) {
        const [row] = await query<{ found: number }>(
            `SELECT 1 AS found FROM information_schema.columns WHERE table_schema = 'activities' AND table_name = 'events' AND column_name = 'tournament_type'`);
        columnsReady = Boolean(row);
    }
    if (!columnsReady) fail('Tournament management needs a database update (migration 043) that has not been applied yet.', '23505');
}

export interface TournamentRow {
    tournamentId: string; code: string | null; title: string; branchId: string | null; branchName: string | null;
    discipline: string | null; tournamentType: 'individual' | 'team'; ageGroup: string | null; skillLevel: string | null;
    startDate: string; endDate: string; registrationStart: string | null; registrationDeadline: string | null;
    venue: string | null; capacity: number | null; entryFee: number; description: string | null; notes: string | null;
    status: 'scheduled' | 'completed' | 'cancelled'; isDraft: boolean; winner: string | null; createdAt: string;
}

export const TOURNAMENT_SELECT = `
    e.event_id AS "tournamentId", e.code, e.title, e.branch_id AS "branchId", br.name AS "branchName", e.discipline,
    COALESCE(e.tournament_type, 'individual') AS "tournamentType", e.age_group AS "ageGroup", e.skill_level AS "skillLevel",
    e.event_date::text AS "startDate", COALESCE(e.end_date, e.event_date)::text AS "endDate",
    e.registration_start::text AS "registrationStart", e.registration_deadline::text AS "registrationDeadline",
    e.venue, e.capacity, e.entry_fee::float8 AS "entryFee", e.description, e.notes, e.status, e.is_draft AS "isDraft", e.winner,
    e.created_at::text AS "createdAt"`;

/** The status shown to people: Draft, Cancelled, Completed, Ongoing, Registration Open or Upcoming. */
export function displayStatus(t: Pick<TournamentRow, 'status' | 'isDraft' | 'startDate' | 'endDate' | 'registrationStart' | 'registrationDeadline'>, today: string) {
    if (t.status === 'cancelled') return 'cancelled';
    if (t.status === 'completed') return 'completed';
    if (t.isDraft) return 'draft';
    if (t.startDate <= today && t.endDate >= today) return 'ongoing';
    if (t.endDate < today) return 'ongoing'; // over but not closed yet: still needs results / completion
    const opens = t.registrationStart ?? '0000-01-01';
    const closes = t.registrationDeadline ?? t.startDate;
    if (opens <= today && today <= closes) return 'registration_open';
    return 'upcoming';
}

export async function today(tenantId: string) {
    return academyToday({ query }, tenantId);
}

/** The academy's current date and time (HH:MM) in its own time zone, never the server's clock (QA BUG-T-01). */
export async function academyNow(tenantId: string) {
    const [org] = await query<{ timezone: string | null }>(`SELECT timezone FROM tenant.organizations WHERE tenant_id = $1`, [tenantId]);
    const zone = org?.timezone || 'Asia/Kolkata';
    let parts: Intl.DateTimeFormatPart[];
    try { parts = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date()); }
    catch { parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date()); }
    const get = (t: string) => parts.find(p => p.type === t)?.value ?? '00';
    return { date: `${get('year')}-${get('month')}-${get('day')}`, time: `${get('hour')}:${get('minute')}` };
}

/**
 * Who manages tournaments (create, edit, cancel, complete, delete, matches, confirming results): academy admins and branch
 * managers (QA BUG-T-15: front-desk Staff could do all of it). Front desk may still register students; coaches draft results.
 */
export function requireTournamentManager(context: RequestContext) {
    if (context.isPlatformAdmin || context.actorRole === 'TenantAdmin' || context.actorRole === 'BranchManager') return;
    forbidden('Only an academy administrator or a branch manager can manage tournaments.');
}

/**
 * The tournament, if the user may see it: their academy, and for branch users their branch or academy-wide ones.
 * With `write`, branch users may change only their own branch's tournaments.
 */
export async function loadTournament(context: RequestContext, tournamentId: unknown, opts: { write?: boolean } = {}): Promise<TournamentRow> {
    if (typeof tournamentId !== 'string' || !v.UUID.test(tournamentId)) fail('tournamentId is not a valid id.');
    const [t] = await query<TournamentRow>(
        `SELECT ${TOURNAMENT_SELECT} FROM activities.events e LEFT JOIN tenant.branches br ON br.branch_id = e.branch_id
         WHERE e.tenant_id = $1 AND e.event_id = $2 AND e.kind = 'tournament'`, [context.tenantId, tournamentId]);
    if (!t) notFound('Tournament');
    const branch = context.restrictedBranchId;
    if (branch && t.branchId && t.branchId !== branch) notFound('Tournament');
    if (opts.write && branch && t.branchId !== branch) forbidden('Academy-wide tournaments are managed by an academy administrator.');
    return t;
}

/** Completed and cancelled tournaments are closed for changes. */
export function requireOpen(t: TournamentRow, what = 'This tournament') {
    if (t.status === 'completed') fail(`${what} is completed and can no longer be changed.`, '23505');
    if (t.status === 'cancelled') fail(`${what} is cancelled and can no longer be changed.`, '23505');
}

/** Next free code like TRN-2026-004 */
export async function nextTournamentCode(tenantId: string, year: string) {
    const [row] = await query<{ n: number }>(
        `SELECT COALESCE(max((substring(code FROM '^TRN-' || $2 || '-([0-9]+)$'))::int), 0)::int AS n
         FROM activities.events WHERE tenant_id = $1 AND kind = 'tournament' AND code ~ ('^TRN-' || $2 || '-[0-9]+$')`, [tenantId, year]);
    return `TRN-${year}-${String((row?.n ?? 0) + 1).padStart(3, '0')}`;
}

/** Highest age allowed by a group such as "U-14", "Under 14", "U14"; null when the group has no upper age. */
export function ageLimit(group: string | null | undefined): number | null {
    if (!group) return null;
    const m = /^\s*(?:u|under)\s*-?\s*(\d{1,2})\s*$/i.exec(group);
    return m ? Number(m[1]) : null;
}

function ageOn(dob: string, on: string) {
    const [by, bm, bd] = dob.split('-').map(Number);
    const [y, m, d] = on.split('-').map(Number);
    return y - by - (m < bm || (m === bm && d < bd) ? 1 : 0);
}

/**
 * Checks students for a tournament: active in this academy (and the user's branch), the tournament's sport among their
 * courses' sports, under the age limit on the start date. Skill level differences are warnings only.
 */
export async function checkEligibility(context: RequestContext, t: TournamentRow, studentIds: string[]) {
    const rows = await query<{
        student_id: string; name: string; enrollment_number: string; status: string; branch_id: string | null; date_of_birth: string | null;
        sports: string | null; levels: string | null;
    }>(
        `SELECT s.student_id, concat_ws(' ', s.first_name, s.last_name) AS name, s.enrollment_number, s.status, s.branch_id,
                s.date_of_birth::text AS date_of_birth,
                string_agg(DISTINCT c.category, ',') AS sports, string_agg(DISTINCT c.level, ',') AS levels
         FROM academics.students s
         LEFT JOIN academics.enrollments en ON en.student_id = s.student_id AND en.status IN ('enrolled', 'confirmed', 'active', 'approved')
         LEFT JOIN academics.batches b ON b.batch_id = en.batch_id
         LEFT JOIN academics.courses c ON c.course_id = b.course_id
         WHERE s.tenant_id = $1 AND s.student_id = ANY($2::uuid[])
         GROUP BY s.student_id`, [context.tenantId, studentIds]);
    const found = new Map(rows.map(r => [r.student_id, r]));
    const problems: Array<{ studentId: string; name: string; reason: string }> = [];
    const warnings: Array<{ studentId: string; name: string; reason: string }> = [];
    const limit = ageLimit(t.ageGroup);
    const sport = (t.discipline ?? '').trim().toLowerCase();
    for (const id of studentIds) {
        const s = found.get(id);
        if (!s) { problems.push({ studentId: id, name: 'Unknown student', reason: 'Student not found in this academy.' }); continue; }
        if (s.status !== 'active') { problems.push({ studentId: id, name: s.name, reason: `${s.name} is ${s.status}.` }); continue; }
        const branch = context.restrictedBranchId ?? t.branchId;
        if (branch && s.branch_id && s.branch_id !== branch) { problems.push({ studentId: id, name: s.name, reason: `${s.name} belongs to another branch.` }); continue; }
        if (sport) {
            const sports = (s.sports ?? '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
            if (!sports.includes(sport)) { problems.push({ studentId: id, name: s.name, reason: `${s.name} is not enrolled in ${t.discipline}.` }); continue; }
        }
        if (limit !== null) {
            if (!s.date_of_birth) { problems.push({ studentId: id, name: s.name, reason: `${s.name} has no date of birth, so the ${t.ageGroup} age group cannot be checked.` }); continue; }
            const age = ageOn(s.date_of_birth, t.startDate);
            if (age >= limit) { problems.push({ studentId: id, name: s.name, reason: `${s.name} is ${age} on the start date (${t.ageGroup} is under ${limit}).` }); continue; }
        }
        if (t.skillLevel) {
            const levels = (s.levels ?? '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
            if (levels.length && !levels.includes(t.skillLevel.trim().toLowerCase())) {
                warnings.push({ studentId: id, name: s.name, reason: `${s.name}'s course level (${s.levels}) differs from ${t.skillLevel}.` });
            }
        }
    }
    return { problems, warnings, names: new Map(rows.map(r => [r.student_id, r.name])) };
}

/** Places taken: live entries (individual) or registered teams (team tournaments). */
export async function placesTaken(db: Db, t: TournamentRow) {
    if (t.tournamentType === 'team') {
        const [r] = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM activities.tournament_teams WHERE tournament_id = $1`, [t.tournamentId]);
        return r?.n ?? 0;
    }
    const [r] = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM activities.event_participants WHERE event_id = $1 AND entry_status = ANY($2::text[])`, [t.tournamentId, LIVE_ENTRY]);
    return r?.n ?? 0;
}

/**
 * Books a facility for a match: active, of the tournament's branch (or academy-wide), within its hours and free (no live
 * booking or other match overlaps). Returns the booking id. The facility row is locked so two requests cannot both win.
 */
export async function bookFacility(db: Db, p: {
    tenantId: string; actorId: string; facilityId: string; date: string; start: string; end: string; title: string;
    branchId: string | null; ignoreBookingId?: string | null; ignoreMatchId?: string | null;
}) {
    const [f] = await db.query<{ name: string; is_active: boolean; branch_id: string | null; open_time: string; close_time: string }>(
        `SELECT name, is_active, branch_id, to_char(open_time, 'HH24:MI') AS open_time, to_char(close_time, 'HH24:MI') AS close_time
         FROM activities.facilities WHERE tenant_id = $1 AND facility_id = $2 FOR UPDATE`, [p.tenantId, p.facilityId]);
    if (!f) notFound('Facility');
    if (!f.is_active) fail(`${f.name} is not available for booking.`);
    if (p.branchId && f.branch_id && f.branch_id !== p.branchId) fail(`${f.name} belongs to another branch.`);
    if (p.start < f.open_time || p.end > f.close_time) fail(`${f.name} is open ${f.open_time}–${f.close_time}.`);
    const [clash] = await db.query<{ what: string }>(
        `SELECT 'booking for ' || booked_for || ' (' || to_char(start_time, 'HH24:MI') || '–' || to_char(end_time, 'HH24:MI') || ')' AS what
         FROM activities.facility_bookings
         WHERE facility_id = $1 AND booking_date = $2::date AND status = 'booked' AND booking_id IS DISTINCT FROM $5::uuid
           AND start_time < $4::time AND end_time > $3::time
         UNION ALL
         SELECT 'match "' || title || '"' FROM activities.events
         WHERE facility_id = $1 AND event_date = $2::date AND status = 'scheduled' AND event_id IS DISTINCT FROM $6::uuid AND booking_id IS NULL
           AND start_time IS NOT NULL AND end_time IS NOT NULL AND start_time < $4::time AND end_time > $3::time
         LIMIT 1`, [p.facilityId, p.date, p.start, p.end, p.ignoreBookingId ?? null, p.ignoreMatchId ?? null]);
    if (clash) conflict(`${f.name} is already booked at that time: ${clash.what}.`);
    const [b] = await db.query<{ booking_id: string }>(
        `INSERT INTO activities.facility_bookings (tenant_id, facility_id, booking_date, start_time, end_time, booked_for, purpose, created_by)
         VALUES ($1, $2, $3::date, $4::time, $5::time, $6, 'Tournament match', $7) RETURNING booking_id`,
        [p.tenantId, p.facilityId, p.date, p.start, p.end, p.title.slice(0, 120), p.actorId]);
    return b.booking_id;
}

export async function releaseBooking(db: Db, bookingId: string | null | undefined) {
    if (bookingId) await db.query(`UPDATE activities.facility_bookings SET status = 'cancelled' WHERE booking_id = $1 AND status = 'booked'`, [bookingId]);
}

/**
 * Standings from confirmed results. Team tournaments: per team (league points 3/1/0); individual: per student (wins and
 * draws of the side they played on, or the named winner).
 */
export async function standings(db: Db, t: TournamentRow) {
    const matches = await db.query<{
        event_id: string; team_id: string | null; team_b_id: string | null; winner_side: string | null; winner_student_id: string | null;
        our_score: string | null; opponent_score: string | null; match_type: string | null;
    }>(
        `SELECT event_id, team_id, team_b_id, winner_side, winner_student_id, our_score, opponent_score, match_type
         FROM activities.events WHERE tournament_id = $1 AND status = 'completed' AND COALESCE(result_status, 'confirmed') = 'confirmed'`, [t.tournamentId]);
    type Row = { id: string; name: string; played: number; won: number; drawn: number; lost: number; points: number; scored: number; conceded: number };
    const table = new Map<string, Row>();
    const row = (id: string, name: string) => table.get(id) ?? table.set(id, { id, name, played: 0, won: 0, drawn: 0, lost: 0, points: 0, scored: 0, conceded: 0 }).get(id)!;
    const num = (s: string | null) => (s && /^\d+/.test(s) ? Number(/^\d+/.exec(s)![0]) : 0);
    if (t.tournamentType === 'team') {
        const teams = new Map((await db.query<{ team_id: string; name: string }>(
            `SELECT t.team_id, t.name FROM activities.teams t WHERE t.team_id IN (SELECT team_id FROM activities.tournament_teams WHERE tournament_id = $1)
             OR t.team_id IN (SELECT team_id FROM activities.events WHERE tournament_id = $1 UNION SELECT team_b_id FROM activities.events WHERE tournament_id = $1)`,
            [t.tournamentId])).map(x => [x.team_id, x.name]));
        for (const id of teams.keys()) row(id, teams.get(id)!);
        for (const m of matches) {
            if (!m.team_id || !m.team_b_id || !m.winner_side) continue;
            const a = row(m.team_id, teams.get(m.team_id) ?? 'Team'), b = row(m.team_b_id, teams.get(m.team_b_id) ?? 'Team');
            a.played++; b.played++;
            a.scored += num(m.our_score); a.conceded += num(m.opponent_score); b.scored += num(m.opponent_score); b.conceded += num(m.our_score);
            if (m.winner_side === 'draw') { a.drawn++; b.drawn++; a.points++; b.points++; }
            else if (m.winner_side === 'a') { a.won++; b.lost++; a.points += 3; }
            else { b.won++; a.lost++; b.points += 3; }
        }
    } else {
        const players = await db.query<{ event_id: string; student_id: string; side: string | null; name: string }>(
            `SELECT p.event_id, p.student_id, p.side, concat_ws(' ', s.first_name, s.last_name) AS name
             FROM activities.event_participants p JOIN academics.students s ON s.student_id = p.student_id
             WHERE p.event_id = ANY($1::uuid[]) AND p.participation_status <> 'absent'`, [matches.map(m => m.event_id)]);
        for (const m of matches) {
            for (const p of players.filter(x => x.event_id === m.event_id)) {
                const r = row(p.student_id, p.name);
                r.played++;
                const won = m.winner_student_id ? m.winner_student_id === p.student_id : (m.winner_side && m.winner_side !== 'draw' && p.side === m.winner_side);
                if (m.winner_side === 'draw') { r.drawn++; r.points++; }
                else if (won) { r.won++; r.points += 3; }
                else r.lost++;
            }
        }
    }
    return [...table.values()].sort((x, y) => y.points - x.points || (y.scored - y.conceded) - (x.scored - x.conceded) || y.won - x.won || x.name.localeCompare(y.name));
}

/**
 * Knockout progression after a confirmed result: the winner moves into the next match's slot (team tournaments: the
 * team becomes Team A or B; individual: the winning side's players join the next match on that side).
 */
export async function progressWinner(db: Db, match: { eventId: string; nextMatchId: string | null; nextSlot: string | null; winnerSide: string | null; teamId: string | null; teamBId: string | null; winnerStudentId: string | null }) {
    if (!match.nextMatchId || !match.nextSlot || match.winnerSide === 'draw' || (!match.winnerSide && !match.winnerStudentId)) return null;
    const [next] = await db.query<{ status: string; title: string }>(`SELECT status, title FROM activities.events WHERE event_id = $1`, [match.nextMatchId]);
    if (!next || next.status !== 'scheduled') return null;
    const winnerTeam = match.winnerSide === 'a' ? match.teamId : match.winnerSide === 'b' ? match.teamBId : null;
    if (winnerTeam) {
        const [tm] = await db.query<{ name: string }>(`SELECT name FROM activities.teams WHERE team_id = $1`, [winnerTeam]);
        if (match.nextSlot === 'a') await db.query(`UPDATE activities.events SET team_id = $2, updated_at = clock_timestamp() WHERE event_id = $1`, [match.nextMatchId, winnerTeam]);
        else await db.query(`UPDATE activities.events SET team_b_id = $2, opponent = $3, updated_at = clock_timestamp() WHERE event_id = $1`, [match.nextMatchId, winnerTeam, tm?.name ?? null]);
    }
    const winners = match.winnerStudentId
        ? [match.winnerStudentId]
        : (await db.query<{ student_id: string }>(`SELECT student_id FROM activities.event_participants WHERE event_id = $1 AND side = $2`, [match.eventId, match.winnerSide])).map(r => r.student_id);
    for (const s of winners) {
        await db.query(
            `INSERT INTO activities.event_participants (event_id, student_id, side, participation_status) VALUES ($1, $2, $3, 'registered')
             ON CONFLICT (event_id, student_id) DO UPDATE SET side = EXCLUDED.side`, [match.nextMatchId, s, match.nextSlot]);
    }
    return next.title;
}

// ---------------------------------------------------------------------------------------------------------------
// Entry fees: one invoice per approved entry, the same key the existing tournament entry flow uses
// (idempotency_key "tournament-entry-<tournament>-<student>"), so the dashboard fee card and the portal count them.
// ---------------------------------------------------------------------------------------------------------------

export const entryKey = (tournamentId: string, studentId: string) => `tournament-entry-${tournamentId}-${studentId}`;

/** Creates (or revives a voided) entry-fee invoice for an approved entry; nothing when the tournament is free. */
export async function ensureEntryInvoice(db: Db, tenantId: string, t: TournamentRow, studentId: string) {
    if (!(Number(t.entryFee) > 0)) return null;
    const key = entryKey(t.tournamentId, studentId);
    const due = t.registrationDeadline || t.startDate;
    const designation = `Tournament Entry: ${t.title}`.slice(0, 200);
    const [existing] = await db.query<{ invoice_id: string; status: string }>(
        `SELECT invoice_id, status FROM billing.invoices WHERE tenant_id = $1 AND idempotency_key = $2 LIMIT 1`, [tenantId, key]);
    if (existing) {
        if (existing.status === 'void') {
            await db.query(
                `UPDATE billing.invoices SET status = 'pending', subtotal_amount = $3, total_amount = $3, paid_amount = 0, balance_amount = $3,
                        due_date = $4, designation = $5, updated_at = NOW() WHERE tenant_id = $1 AND invoice_id = $2`,
                [tenantId, existing.invoice_id, t.entryFee, due, designation]);
            await db.query(`UPDATE billing.invoice_items SET amount = $3, description = $4 WHERE tenant_id = $1 AND invoice_id = $2`, [tenantId, existing.invoice_id, t.entryFee, designation]);
        }
        return existing.invoice_id;
    }
    const yyyymm = due.slice(0, 4) + due.slice(5, 7);
    const period = new Date(`${due}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
    const [count] = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM billing.invoices WHERE tenant_id = $1 AND invoice_number LIKE $2`, [tenantId, `INV-${yyyymm}-%`]);
    let seq = (count?.n ?? 0) + 1;
    for (;;) {
        const [clash] = await db.query(`SELECT 1 FROM billing.invoices WHERE tenant_id = $1 AND invoice_number = $2`, [tenantId, `INV-${yyyymm}-${String(seq).padStart(4, '0')}`]);
        if (!clash) break;
        seq++;
    }
    const [inv] = await db.query<{ invoice_id: string }>(
        `INSERT INTO billing.invoices (tenant_id, invoice_number, student_id, billing_period, subtotal_amount, total_amount, paid_amount, balance_amount,
                                       due_date, status, designation, idempotency_key)
         VALUES ($1, $2, $3, $4, $5, $5, 0, $5, $6, 'pending', $7, $8) RETURNING invoice_id`,
        [tenantId, `INV-${yyyymm}-${String(seq).padStart(4, '0')}`, studentId, period, t.entryFee, due, designation, key]);
    // Not part of the course fee: the insert trigger (019) would link it to the learner's only course (QA E2E-4)
    await db.query(`UPDATE billing.invoices SET enrollment_id = NULL WHERE tenant_id = $1 AND invoice_id = $2`, [tenantId, inv.invoice_id]);
    await db.query(`INSERT INTO billing.invoice_items (tenant_id, invoice_id, item_type, description, amount) VALUES ($1, $2, 'fee_head', $3, $4)`,
        [tenantId, inv.invoice_id, designation, t.entryFee]);
    return inv.invoice_id;
}

/** Voids an unpaid entry invoice. Returns false when money was already paid (the entry then needs a refund decision). */
export async function voidEntryInvoice(db: Db, tenantId: string, tournamentId: string, studentId: string) {
    const [inv] = await db.query<{ invoice_id: string; paid: string }>(
        `SELECT invoice_id, paid_amount::text AS paid FROM billing.invoices WHERE tenant_id = $1 AND idempotency_key = $2 AND status <> 'void'`,
        [tenantId, entryKey(tournamentId, studentId)]);
    if (!inv) return true;
    if (Number(inv.paid) > 0) return false;
    await db.query(`UPDATE billing.invoices SET status = 'void', balance_amount = 0, updated_at = NOW() WHERE tenant_id = $1 AND invoice_id = $2`, [tenantId, inv.invoice_id]);
    return true;
}

/** Payment state of each entry: not_required, pending, partially_paid, paid or void. */
export async function entryPayments(db: Db, tenantId: string, tournamentId: string) {
    const rows = await db.query<{ key: string; status: string; total: string; paid: string; balance: string; invoice_number: string }>(
        `SELECT idempotency_key AS key, status, total_amount::text AS total, paid_amount::text AS paid, balance_amount::text AS balance, invoice_number
         FROM billing.invoices WHERE tenant_id = $1 AND idempotency_key LIKE $2`, [tenantId, `tournament-entry-${tournamentId}-%`]);
    return new Map(rows.map(r => [r.key.slice(`tournament-entry-${tournamentId}-`.length), {
        status: r.status === 'void' ? 'void' : Number(r.balance) <= 0 && Number(r.total) > 0 ? 'paid' : Number(r.paid) > 0 ? 'partially_paid' : 'pending',
        total: Number(r.total), paid: Number(r.paid), balance: Number(r.balance), invoiceNumber: r.invoice_number,
    }]));
}
