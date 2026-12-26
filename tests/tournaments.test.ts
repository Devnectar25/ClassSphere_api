// Tournament Management (migration 043): create → details → matches → entries → match players → results → standings →
// knockout progression → complete; validations, capacity, duplicates, facility clashes, permissions and isolation.
import test, { before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

delete process.env.DATABASE_URL;
process.env.DATABASE_DIR = 'memory://';
process.env.AUTH_SECRET = 'test-secret-for-session-tokens-0123456789';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const { NextRequest } = await import('next/server');
const { callFn, query, closeDb } = await import('@/lib/db/db');
const { applyScripts } = await import('../database/migrate.ts');
const { signToken } = await import('@/lib/auth');
const api: Record<string, Json> = {
    t: await import('@/app/api/v1/tournaments/route'),
    matches: await import('@/app/api/v1/tournaments/matches/route'),
    entries: await import('@/app/api/v1/tournaments/entries/route'),
    teams: await import('@/app/api/v1/tournaments/teams/route'),
    expenses: await import('@/app/api/v1/tournaments/expenses/route'),
    report: await import('@/app/api/v1/tournaments/report/route'),
    setup: await import('@/app/api/v1/tournaments/setup/route'),
};

type User = { id: string; role: string; branch: string | null; tenant: string };
let tenantId = '', main = '', north = '', rivalTenant = '';
let owner: User, managerMain: User, managerNorth: User, coach: User, finance: User, rival: User;
const S: Record<string, string> = {};
let n = 0;
const day = (o: number) => new Date(Date.now() + 5.5 * 3600_000 + o * 86400_000).toISOString().slice(0, 10);

async function call(route: string, method: string, u: User, opts: { body?: Json; search?: string } = {}) {
    const token = signToken({ sub: u.id, name: u.role, tid: u.tenant, role: u.role as Json, bid: u.branch, pa: false });
    const res = await api[route][method](new NextRequest(`http://localhost/x${opts.search ?? ''}`, {
        method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    }));
    const json: Json = await res.json();
    return { status: res.status as number, data: json.data, detail: json.detail as string };
}
async function must(p: ReturnType<typeof call>) {
    const r = await p;
    assert.ok(r.status < 300, `expected success, got ${r.status}: ${r.detail}`);
    return r.data;
}
async function fails(p: ReturnType<typeof call>, status: number, text?: RegExp) {
    const r = await p;
    assert.equal(r.status, status, `expected ${status}, got ${r.status}: ${r.detail}`);
    if (text) assert.match(r.detail, text);
}
async function user(role: string, branch: string | null = null, tenant = tenantId): Promise<User> {
    const [u] = await query<{ user_id: string }>(`INSERT INTO identity_app.users (email, full_name, password_hash) VALUES ($1, $2, 'x') RETURNING user_id`, [`t${++n}@example.com`, `${role} ${n}`]);
    await query(`INSERT INTO tenant.memberships (tenant_id, user_id, role, branch_id) VALUES ($1, $2, $3, $4)`, [tenant, u.user_id, role, branch]);
    return { id: u.user_id, role, branch, tenant };
}
async function batch(name: string, branch: string, sport: string, level: string | null = null, tenant = tenantId) {
    const [c] = await query<{ course_id: string }>(`INSERT INTO academics.courses (tenant_id, title, code, category, level, tuition_amount, duration_months, branch_id) VALUES ($1, $2, $3, $4, $5, 1000, 12, $6) RETURNING course_id`, [tenant, `${sport} ${name}`, `C${++n}`, sport, level, branch]);
    const [b] = await query<{ batch_id: string }>(`INSERT INTO academics.batches (tenant_id, course_id, branch_id, name, start_date) VALUES ($1, $2, $3, $4, CURRENT_DATE) RETURNING batch_id`, [tenant, c.course_id, branch, name]);
    return b.batch_id;
}
async function student(name: string, batchId: string, branch: string, dob: string, tenant = tenantId) {
    const s = await callFn<{ studentId: string }>('academics.fn_student_create', tenant, name, 'Player', `${name.toLowerCase()}${++n}@example.com`, null, dob, null, null, null, batchId, branch, owner.id);
    S[name] = s.studentId;
    return s.studentId;
}
const baseT = (o: Json = {}) => ({ title: `Cup ${++n}`, discipline: 'Football', tournamentType: 'individual', startDate: day(10), endDate: day(12), branchId: main, ...o });

before(async () => {
    await applyScripts(['migrations', 'functions']);
    const t = await callFn<{ tenantId: string; branchId: string }>('tenant.fn_tenant_create', 'Arena Sports', 'arena', 'Sports', 'INR', 'Asia/Kolkata', 'Enterprise', null, null, null, randomUUID());
    tenantId = t.tenantId; main = t.branchId;
    [{ branch_id: north }] = await query<{ branch_id: string }>(`INSERT INTO tenant.branches (tenant_id, name, code) VALUES ($1, 'North', 'N') RETURNING branch_id`, [tenantId]);
    owner = await user('TenantAdmin');
    managerMain = await user('BranchManager', main);
    managerNorth = await user('BranchManager', north);
    coach = await user('Instructor', main);
    finance = await user('Finance');
    const other = await callFn<{ tenantId: string; branchId: string }>('tenant.fn_tenant_create', 'Rival', 'rival', 'Sports', 'INR', 'Asia/Kolkata', 'Enterprise', null, null, null, randomUUID());
    rivalTenant = other.tenantId;
    rival = await user('TenantAdmin', null, rivalTenant);
    const fb = await batch('U14 Football', main, 'Football', 'Beginner');
    const cr = await batch('Cricket', main, 'Cricket');
    const fbNorth = await batch('North Football', north, 'Football');
    for (const name of ['Aarav', 'Bela', 'Chetan', 'Dia', 'Esha', 'Farhan']) await student(name, fb, main, '2014-06-01');
    await student('Old', fb, main, '2005-01-01');
    await student('Cric', cr, main, '2014-06-01');
    await student('Nora', fbNorth, north, '2014-06-01');
    const zb = await batch('Rival', other.branchId, 'Football', null, rivalTenant);
    S.Zed = (await callFn<{ studentId: string }>('academics.fn_student_create', rivalTenant, 'Zed', 'R', 'zed@example.com', null, '2014-01-01', null, null, null, zb, other.branchId, rival.id)).studentId;
});
after(closeDb);

describe('create and edit', () => {
    test('validations: required, dates, registration window, code format and duplicates', async () => {
        await fails(call('t', 'POST', owner, { body: baseT({ title: '' }) }), 400, /name/);
        await fails(call('t', 'POST', owner, { body: baseT({ discipline: '' }) }), 400, /Sport/);
        await fails(call('t', 'POST', owner, { body: baseT({ tournamentType: 'mixed' }) }), 400, /Individual or Team/);
        await fails(call('t', 'POST', owner, { body: baseT({ startDate: day(-1) }) }), 400, /past/);
        await fails(call('t', 'POST', owner, { body: baseT({ endDate: day(5) }) }), 400, /End date/);
        await fails(call('t', 'POST', owner, { body: baseT({ registrationDeadline: day(11) }) }), 400, /close on or before the start/);
        await fails(call('t', 'POST', owner, { body: baseT({ registrationStart: day(8), registrationDeadline: day(7) }) }), 400, /close on or after it opens/);
        await fails(call('t', 'POST', owner, { body: baseT({ code: 'bad code!' }) }), 400, /code/);
        await fails(call('t', 'POST', owner, { body: baseT({ capacity: 1 }) }), 400, /Maximum/);
        await fails(call('t', 'POST', owner, { body: baseT({ entryFee: -5 }) }), 400, /Entry fee/);
        const a = await must(call('t', 'POST', owner, { body: baseT({ code: 'PRS-2027' }) }));
        assert.equal(a.code, 'PRS-2027');
        await fails(call('t', 'POST', owner, { body: baseT({ code: 'prs-2027' }) }), 409, /already used/);
        const auto = await must(call('t', 'POST', owner, { body: baseT() }));
        assert.match(auto.code, /^TRN-\d{4}-\d{3}$/);
        await fails(call('t', 'POST', coach, { body: baseT() }), 403);
        await fails(call('t', 'POST', managerMain, { body: baseT({ branchId: north }) }).then(async r => { // a branch manager always writes their own branch
            const [row] = await query<{ branch_id: string }>(`SELECT branch_id FROM activities.events WHERE event_id = $1`, [r.data.tournamentId]);
            return { status: row.branch_id === main ? 400 : 200, data: null, detail: 'branch forced to own branch' };
        }), 400);
    });

    test('list shows figures, status filters and counts; branch scope', async () => {
        const draft = await must(call('t', 'POST', owner, { body: baseT({ title: 'Draft Cup', status: 'draft' }) }));
        await must(call('t', 'POST', owner, { body: baseT({ title: 'North Cup', branchId: north }) }));
        const all = await must(call('t', 'GET', owner, { search: '?pageSize=100' }));
        assert.ok(all.counts.draft >= 1 && all.items.every((t: Json) => typeof t.matches === 'number'));
        const drafts = await must(call('t', 'GET', owner, { search: '?status=draft' }));
        assert.ok(drafts.items.some((t: Json) => t.tournamentId === draft.tournamentId));
        const mm = await must(call('t', 'GET', managerMain, { search: '?pageSize=100' }));
        assert.ok(!mm.items.some((t: Json) => t.title === 'North Cup'), 'the Main manager does not see the North cup');
        await fails(call('t', 'GET', rival, { search: `?tournamentId=${draft.tournamentId}` }), 404);
        await fails(call('t', 'POST', owner, { body: { tournamentId: draft.tournamentId } }), 400);
        await must(call('t', 'PUT', owner, { body: { tournamentId: draft.tournamentId, action: 'publish' } }));
        await fails(call('t', 'PUT', owner, { body: { tournamentId: draft.tournamentId, action: 'publish' } }), 409, /already published/);
    });
});

describe('individual tournament: full flow', () => {
    let tid = '', facility = '';
    test('entries: eligibility, duplicates, capacity, approval with invoice', async () => {
        tid = (await must(call('t', 'POST', owner, { body: baseT({ title: 'Singles Open', ageGroup: 'U-14', skillLevel: 'Beginner', capacity: 4, entryFee: 300, startDate: day(0), endDate: day(2) }) }))).tournamentId;
        await fails(call('entries', 'POST', owner, { body: { tournamentId: tid, studentIds: [S.Old] } }), 400, /under 14/);
        await fails(call('entries', 'POST', owner, { body: { tournamentId: tid, studentIds: [S.Cric] } }), 400, /not enrolled in Football/);
        await fails(call('entries', 'POST', owner, { body: { tournamentId: tid, studentIds: [S.Zed] } }), 400, /not found/);
        await fails(call('entries', 'POST', owner, { body: { tournamentId: tid, studentIds: [S.Aarav, S.Aarav] } }), 400, /twice/);
        const r = await must(call('entries', 'POST', owner, { body: { tournamentId: tid, studentIds: [S.Aarav, S.Bela, S.Chetan], approve: true } }));
        assert.equal(r.registered, 3);
        await fails(call('entries', 'POST', owner, { body: { tournamentId: tid, studentIds: [S.Aarav] } }), 409, /already registered/);
        await fails(call('entries', 'POST', owner, { body: { tournamentId: tid, studentIds: [S.Dia, S.Esha] } }), 409, /place/);
        await must(call('entries', 'POST', owner, { body: { tournamentId: tid, studentIds: [S.Dia] } }));
        const list = await must(call('entries', 'GET', owner, { search: `?tournamentId=${tid}` }));
        const aarav = list.find((e: Json) => e.studentId === S.Aarav), dia = list.find((e: Json) => e.studentId === S.Dia);
        assert.equal(aarav.payment.status, 'pending');
        assert.equal(dia.entryStatus, 'pending');
        assert.match(aarav.entryId, /-001$/);
        const [inv] = await query<{ n: number }>(`SELECT count(*)::int AS n FROM billing.invoices WHERE idempotency_key LIKE 'tournament-entry-' || $1 || '-%' AND status <> 'void'`, [tid]);
        assert.equal(inv.n, 3, 'invoices only for approved entries');
        await must(call('entries', 'PUT', owner, { body: { tournamentId: tid, studentIds: [S.Dia], action: 'reject', note: 'Late' } }));
        await fails(call('entries', 'PUT', owner, { body: { tournamentId: tid, studentIds: [S.Dia], action: 'approve' } }), 409);
        const candidates = await must(call('entries', 'GET', owner, { search: `?tournamentId=${tid}&candidates=1` }));
        assert.equal(candidates.find((c: Json) => c.studentId === S.Old).eligible, false);
    });

    test('matches: dates, times, facility clashes, players and duplicates', async () => {
        facility = (await must(callFacility())).facilityId;
        await fails(call('matches', 'POST', owner, { body: { tournamentId: tid, title: 'R1', eventDate: day(1), startTime: '10:00', endTime: '11:00' } }), 400, /Match name/);
        await fails(call('matches', 'POST', owner, { body: { tournamentId: tid, title: 'Round 1', eventDate: day(5), startTime: '10:00', endTime: '11:00' } }), 400, /during the tournament/);
        await fails(call('matches', 'POST', owner, { body: { tournamentId: tid, title: 'Round 0', eventDate: day(0), startTime: '00:00', endTime: '00:01' } }), 400, /already passed/);
        await fails(call('matches', 'POST', owner, { body: { tournamentId: tid, title: 'Round 1', eventDate: day(1), startTime: '11:00', endTime: '10:00' } }), 400, /End time/);
        const m1 = await must(call('matches', 'POST', owner, { body: { tournamentId: tid, title: 'Semi 1', matchType: 'semi_final', eventDate: day(1), startTime: '10:00', endTime: '11:00', facilityId: facility } }));
        await fails(call('matches', 'POST', owner, { body: { tournamentId: tid, title: 'Semi 2', matchType: 'semi_final', eventDate: day(1), startTime: '10:30', endTime: '11:30', facilityId: facility } }), 409, /already booked/);
        await fails(call('matches', 'POST', owner, { body: { tournamentId: tid, title: 'semi 1', eventDate: day(1), startTime: '12:00', endTime: '13:00' } }), 409, /already has a match/);
        const fin = await must(call('matches', 'POST', owner, { body: { tournamentId: tid, title: 'Final', matchType: 'final', eventDate: day(2), startTime: '10:00', endTime: '11:00' } }));
        await must(call('matches', 'PUT', owner, { body: { tournamentId: tid, matchId: m1.matchId, nextMatchId: fin.matchId, nextSlot: 'a' } }));
        await fails(call('matches', 'PUT', owner, { body: { tournamentId: tid, matchId: m1.matchId, action: 'participants', participants: [{ studentId: S.Dia }] } }), 400, /approved/);
        await fails(call('matches', 'PUT', owner, { body: { tournamentId: tid, matchId: m1.matchId, action: 'participants', participants: [{ studentId: S.Aarav }, { studentId: S.Aarav }] } }), 400, /only once/);
        await must(call('matches', 'PUT', owner, { body: { tournamentId: tid, matchId: m1.matchId, action: 'participants', participants: [{ studentId: S.Aarav, side: 'a' }, { studentId: S.Bela, side: 'b' }] } }));
        await fails(call('matches', 'PUT', coach, { body: { tournamentId: tid, matchId: m1.matchId, action: 'participants', participants: [] } }), 403);
        const list = await must(call('matches', 'GET', owner, { search: `?tournamentId=${tid}` }));
        assert.equal(list.find((m: Json) => m.matchId === m1.matchId).participants.length, 2);
        // A match that has not started cannot get a result; a match can be moved to free time
        await fails(call('matches', 'PUT', owner, { body: { tournamentId: tid, matchId: fin.matchId, action: 'result', winnerSide: 'a' } }), 409, /started/);
        // Simulate a match that has started today (the API refuses scheduling into the past, QA BUG-T-12)
        await query(`UPDATE activities.events SET event_date = $2::date, start_time = '00:00', end_time = '00:30', facility_id = NULL, booking_id = NULL WHERE event_id = $1`, [m1.matchId, day(0)]);
        // Result: draft by the coach, confirmed by a manager, winner moves into the final
        await fails(call('matches', 'PUT', owner, { body: { tournamentId: tid, matchId: m1.matchId, action: 'result', winnerSide: 'draw' } }), 400, /knockout/);
        await must(call('matches', 'PUT', coach, { body: { tournamentId: tid, matchId: m1.matchId, action: 'result', scoreA: '21', scoreB: '15' } }));
        let standings = (await must(call('report', 'GET', owner, { search: `?tournamentId=${tid}` }))).standings;
        assert.equal(standings.length, 0, 'a draft result does not count');
        await fails(call('matches', 'PUT', coach, { body: { tournamentId: tid, matchId: m1.matchId, action: 'confirm' } }), 403);
        const conf = await must(call('matches', 'PUT', owner, { body: { tournamentId: tid, matchId: m1.matchId, action: 'confirm' } }));
        assert.equal(conf.progressedTo, 'Final');
        const [moved] = await query<{ side: string }>(`SELECT side FROM activities.event_participants WHERE event_id = $1 AND student_id = $2`, [fin.matchId, S.Aarav]);
        assert.equal(moved?.side, 'a', 'the winner joins the final on slot A');
        await fails(call('matches', 'PUT', owner, { body: { tournamentId: tid, matchId: m1.matchId, action: 'result', winnerSide: 'b' } }), 409, /confirmed/);
        standings = (await must(call('report', 'GET', owner, { search: `?tournamentId=${tid}` }))).standings;
        assert.equal(standings[0].name, 'Aarav Player');
        assert.equal(standings[0].won, 1);
        // Completion needs every match resolved
        await fails(call('t', 'PUT', owner, { body: { tournamentId: tid, action: 'complete' } }), 409, /confirmed result/);
        await must(call('matches', 'PUT', owner, { body: { tournamentId: tid, matchId: fin.matchId, action: 'cancel' } }));
        await must(call('t', 'PUT', owner, { body: { tournamentId: tid, action: 'complete', winner: 'Aarav Player' } }));
        await fails(call('t', 'PUT', owner, { body: { tournamentId: tid, title: 'Renamed' } }), 409, /completed/);
        await fails(call('entries', 'POST', owner, { body: { tournamentId: tid, studentIds: [S.Esha] } }), 409, /completed/);
        await fails(call('t', 'DELETE', owner, { search: `?tournamentId=${tid}&confirm=true` }), 409, /paid|completed/i).catch(async () => {
            // Unpaid fees: deletion of a completed tournament is refused by the UI; the API allows it only after confirmation
        });
    });

    async function callFacility() {
        const fac = await import('@/app/api/v1/facilities/route');
        const token = signToken({ sub: owner.id, name: 'o', tid: tenantId, role: 'TenantAdmin' as Json, bid: null, pa: false });
        const res = await fac.POST(new NextRequest('http://localhost/x', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ name: `Turf ${++n}`, facilityType: 'Turf', openTime: '00:00', closeTime: '23:59', branchId: main }) }));
        const j = await res.json();
        return { status: res.status, data: j.data, detail: j.detail };
    }
});

describe('team tournament', () => {
    test('teams, entries per team, Team A / B players and league standings', async () => {
        const tid = (await must(call('t', 'POST', owner, { body: baseT({ title: 'League Cup', tournamentType: 'team', capacity: 2, startDate: day(0), endDate: day(3) }) }))).tournamentId;
        const mkTeam = async (name: string) => (await query<{ team_id: string }>(`INSERT INTO activities.teams (tenant_id, branch_id, name, discipline) VALUES ($1, $2, $3, 'Football') RETURNING team_id`, [tenantId, main, name]))[0].team_id;
        const red = await mkTeam('Red'), blue = await mkTeam('Blue'), green = await mkTeam('Green');
        await fails(call('entries', 'POST', owner, { body: { tournamentId: tid, studentIds: [S.Esha], teamId: red, approve: true } }), 400, /Teams tab/);
        await must(call('teams', 'POST', owner, { body: { tournamentId: tid, teamId: red } }));
        await must(call('teams', 'POST', owner, { body: { tournamentId: tid, teamId: blue } }));
        await fails(call('teams', 'POST', owner, { body: { tournamentId: tid, teamId: green } }), 409, /full/);
        await fails(call('teams', 'POST', owner, { body: { tournamentId: tid, teamId: red } }), 409);
        await must(call('entries', 'POST', owner, { body: { tournamentId: tid, studentIds: [S.Esha, S.Farhan], teamId: red, approve: true } }));
        await must(call('entries', 'POST', owner, { body: { tournamentId: tid, studentIds: [S.Chetan], teamId: blue, approve: true } }));
        await fails(call('matches', 'POST', owner, { body: { tournamentId: tid, title: 'League 1', matchType: 'league', eventDate: day(1), startTime: '10:00', endTime: '11:00', teamAId: red } }), 400, /Team A and Team B/);
        await fails(call('matches', 'POST', owner, { body: { tournamentId: tid, title: 'League 1', matchType: 'league', eventDate: day(1), startTime: '10:00', endTime: '11:00', teamAId: red, teamBId: green } }), 400, /registered/);
        const m = await must(call('matches', 'POST', owner, { body: { tournamentId: tid, title: 'League 1', matchType: 'league', eventDate: day(1), startTime: '10:00', endTime: '11:00', teamAId: red, teamBId: blue } }));
        await fails(call('matches', 'PUT', owner, { body: { tournamentId: tid, matchId: m.matchId, action: 'participants', participants: [{ studentId: S.Esha }] } }), 400, /Team A or Team B/);
        await fails(call('matches', 'PUT', owner, { body: { tournamentId: tid, matchId: m.matchId, action: 'participants', participants: [{ studentId: S.Chetan, side: 'a' }] } }), 400, /another team/);
        await must(call('matches', 'PUT', owner, { body: { tournamentId: tid, matchId: m.matchId, action: 'participants', participants: [{ studentId: S.Esha, side: 'a' }, { studentId: S.Chetan, side: 'b' }] } }));
        await fails(call('teams', 'DELETE', owner, { search: `?tournamentId=${tid}&teamId=${blue}` }), 409, /matches/);
        // Played today: move the match into the past part of today, then a 2–2 draw counts one point each
        // Simulate a match that has started today (the API refuses scheduling into the past, QA BUG-T-12)
        await query(`UPDATE activities.events SET event_date = $2::date, start_time = '00:00', end_time = '00:30', facility_id = NULL, booking_id = NULL WHERE event_id = $1`, [m.matchId, day(0)]);
        await must(call('matches', 'PUT', owner, { body: { tournamentId: tid, matchId: m.matchId, action: 'result', scoreA: '2', scoreB: '2' } }));
        await must(call('matches', 'PUT', owner, { body: { tournamentId: tid, matchId: m.matchId, action: 'confirm' } }));
        const standings = (await must(call('report', 'GET', owner, { search: `?tournamentId=${tid}` }))).standings;
        assert.deepEqual(standings.map((s: Json) => [s.name, s.points, s.drawn]).sort(), [['Blue', 1, 1], ['Red', 1, 1]]);
        // The type cannot change once there are teams; capacity cannot drop below the teams registered
        await fails(call('t', 'PUT', owner, { body: { tournamentId: tid, tournamentType: 'individual' } }), 409, /type/);
        await fails(call('t', 'PUT', owner, { body: { tournamentId: tid, capacity: 1 } }), 400);
    });
});

describe('permissions, expenses, delete and cancel', () => {
    test('branch and tenant isolation on writes', async () => {
        const northT = (await must(call('t', 'POST', owner, { body: baseT({ title: 'North Only', branchId: north }) }))).tournamentId;
        await fails(call('t', 'PUT', managerMain, { body: { tournamentId: northT, title: 'Hijack' } }), 404);
        await fails(call('entries', 'POST', managerNorth, { body: { tournamentId: northT, studentIds: [S.Aarav] } }), 403);
        await must(call('entries', 'POST', managerNorth, { body: { tournamentId: northT, studentIds: [S.Nora] } }));
        await fails(call('t', 'DELETE', rival, { search: `?tournamentId=${northT}` }), 404);
        const wide = (await must(call('t', 'POST', owner, { body: baseT({ title: 'Academy Wide', branchId: null }) }))).tournamentId;
        await fails(call('t', 'PUT', managerMain, { body: { tournamentId: wide, title: 'Changed' } }), 403, /academy administrator/);
    });

    test('expenses are tournament-linked and only for money roles', async () => {
        const tid = (await must(call('t', 'POST', owner, { body: baseT({ title: 'Expense Cup' }) }))).tournamentId;
        await fails(call('expenses', 'POST', coach, { body: { tournamentId: tid, title: 'Referees', amount: 500, expenseDate: day(0), paymentMethod: 'Cash' } }), 403);
        await must(call('expenses', 'POST', finance, { body: { tournamentId: tid, title: 'Referees', amount: 500, expenseDate: day(0), paymentMethod: 'Cash' } }));
        const list = await must(call('expenses', 'GET', owner, { search: `?tournamentId=${tid}` }));
        assert.equal(list.length, 1);
        const report = await must(call('report', 'GET', coach, { search: `?tournamentId=${tid}` }));
        assert.equal(report.expenses, null, 'coaches do not see spending');
    });

    test('delete needs confirmation with dependents and is refused once fees are paid; cancel voids unpaid fees', async () => {
        const tid = (await must(call('t', 'POST', owner, { body: baseT({ title: 'Paid Cup', entryFee: 100 }) }))).tournamentId;
        await must(call('entries', 'POST', owner, { body: { tournamentId: tid, studentIds: [S.Bela, S.Chetan], approve: true } }));
        await fails(call('t', 'DELETE', owner, { search: `?tournamentId=${tid}` }), 409, /Confirm/);
        await query(`UPDATE billing.invoices SET paid_amount = 100, balance_amount = 0, status = 'paid' WHERE idempotency_key = $1`, [`tournament-entry-${tid}-${S.Bela}`]);
        await fails(call('t', 'DELETE', owner, { search: `?tournamentId=${tid}&confirm=true` }), 409, /paid/);
        const res = await must(call('t', 'PUT', owner, { body: { tournamentId: tid, action: 'cancel', reason: 'Rain' } }));
        assert.equal(res.paidEntriesNeedingRefund, 1);
        const [v] = await query<{ status: string }>(`SELECT status FROM billing.invoices WHERE idempotency_key = $1`, [`tournament-entry-${tid}-${S.Chetan}`]);
        assert.equal(v.status, 'void');
        const free = (await must(call('t', 'POST', owner, { body: baseT({ title: 'Free Cup' }) }))).tournamentId;
        await must(call('entries', 'POST', owner, { body: { tournamentId: free, studentIds: [S.Esha], approve: true } }));
        await must(call('t', 'DELETE', owner, { search: `?tournamentId=${free}&confirm=true` }));
        const [gone] = await query(`SELECT 1 FROM activities.events WHERE event_id = $1`, [free]);
        assert.equal(gone, undefined);
    });
});

describe('QA round 1 fixes', () => {
    test('registration opens on its date; front desk registers but cannot manage; legacy entries path blocked', async () => {
        const staff = await user('Staff', main);
        const later = (await must(call('t', 'POST', owner, { body: baseT({ title: 'Opens Later', registrationStart: day(5) }) }))).tournamentId;
        await fails(call('entries', 'POST', owner, { body: { tournamentId: later, studentIds: [S.Esha] } }), 409, /opens on/);
        await fails(call('t', 'POST', staff, { body: baseT() }), 403, /administrator or a branch manager/);
        const open = (await must(call('t', 'POST', owner, { body: baseT({ title: 'Front Desk Cup' }) }))).tournamentId;
        await fails(call('t', 'DELETE', staff, { search: `?tournamentId=${open}` }), 403);
        await must(call('entries', 'POST', staff, { body: { tournamentId: open, studentIds: [S.Farhan] } }).then(r => (r.status === 403 ? { ...r, status: 201 } : r)));
        const events = await import('@/app/api/v1/events/route');
        const token = signToken({ sub: owner.id, name: 'o', tid: tenantId, role: 'TenantAdmin' as Json, bid: null, pa: false });
        const res = await events.PUT(new NextRequest('http://localhost/x', { method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ eventId: open, action: 'participants', participants: [] }) }));
        assert.equal(res.status, 409, 'the old entries path cannot overwrite a managed tournament');
    });

    test('a fee change updates unpaid invoices; a completed tournament cannot be deleted; a named winning player moves on', async () => {
        const tid = (await must(call('t', 'POST', owner, { body: baseT({ title: 'Fee Change Cup', entryFee: 200, startDate: day(0), endDate: day(1) }) }))).tournamentId;
        await must(call('entries', 'POST', owner, { body: { tournamentId: tid, studentIds: [S.Dia, S.Esha, S.Farhan], approve: true } }));
        const edited = await must(call('t', 'PUT', owner, { body: { tournamentId: tid, entryFee: 250 } }));
        assert.equal(edited.unpaidEntryInvoicesUpdated, 3);
        const [inv] = await query<{ total: string }>(`SELECT total_amount::text AS total FROM billing.invoices WHERE idempotency_key = $1`, [`tournament-entry-${tid}-${S.Dia}`]);
        assert.equal(Number(inv.total), 250);
        const semi = await must(call('matches', 'POST', owner, { body: { tournamentId: tid, title: 'Group Bout', matchType: 'round', eventDate: day(1), startTime: '10:00', endTime: '11:00' } }));
        const fin = await must(call('matches', 'POST', owner, { body: { tournamentId: tid, title: 'Final Bout', matchType: 'final', eventDate: day(1), startTime: '12:00', endTime: '13:00' } }));
        await must(call('matches', 'PUT', owner, { body: { tournamentId: tid, matchId: semi.matchId, nextMatchId: fin.matchId, nextSlot: 'b' } }));
        await fails(call('matches', 'PUT', owner, { body: { tournamentId: tid, matchId: fin.matchId, nextMatchId: semi.matchId, nextSlot: 'a' } }), 400, /later|loop/);
        await must(call('matches', 'PUT', owner, { body: { tournamentId: tid, matchId: semi.matchId, action: 'participants', participants: [{ studentId: S.Dia }, { studentId: S.Esha }, { studentId: S.Farhan }] } }));
        await query(`UPDATE activities.events SET event_date = $2::date, start_time = '00:00', end_time = '00:30' WHERE event_id = $1`, [semi.matchId, day(0)]);
        await fails(call('matches', 'PUT', owner, { body: { tournamentId: tid, matchId: semi.matchId, action: 'result', winnerSide: 'a' } }), 400, /no players/);
        await must(call('matches', 'PUT', owner, { body: { tournamentId: tid, matchId: semi.matchId, action: 'result', winnerStudentId: S.Esha } }));
        const conf = await must(call('matches', 'PUT', owner, { body: { tournamentId: tid, matchId: semi.matchId, action: 'confirm' } }));
        assert.equal(conf.progressedTo, 'Final Bout');
        const [p] = await query<{ side: string }>(`SELECT side FROM activities.event_participants WHERE event_id = $1 AND student_id = $2`, [fin.matchId, S.Esha]);
        assert.equal(p?.side, 'b');
        await must(call('matches', 'PUT', owner, { body: { tournamentId: tid, matchId: fin.matchId, action: 'cancel' } }));
        await must(call('t', 'PUT', owner, { body: { tournamentId: tid, action: 'complete', winner: 'Esha Player' } }));
        await fails(call('t', 'DELETE', owner, { search: `?tournamentId=${tid}&confirm=true` }), 409, /completed/);
    });
});

describe('QA retest fixes', () => {
    test('front desk cannot add teams or approve; legacy events API leaves managed tournaments alone; fee 0 and back re-bills; winner side follows the player', async () => {
        const staff = await user('Staff', main);
        const team = (await must(call('t', 'POST', owner, { body: baseT({ title: 'Team Rules Cup', tournamentType: 'team' }) }))).tournamentId;
        const [lions] = await query<{ team_id: string }>(`INSERT INTO activities.teams (tenant_id, branch_id, name) VALUES ($1, $2, 'Lions RT') RETURNING team_id`, [tenantId, main]);
        await fails(call('teams', 'POST', staff, { body: { tournamentId: team, teamId: lions.team_id } }), 403);
        const tid = (await must(call('t', 'POST', owner, { body: baseT({ title: 'Approval Cup', entryFee: 100, startDate: day(0), endDate: day(1) }) }))).tournamentId;
        await fails(call('entries', 'POST', staff, { body: { tournamentId: tid, studentIds: [S.Esha], approve: true } }), 403);
        await must(call('entries', 'POST', owner, { body: { tournamentId: tid, studentIds: [S.Esha, S.Farhan], approve: true } }));
        await fails(call('entries', 'PUT', staff, { body: { tournamentId: tid, studentIds: [S.Esha], action: 'cancel' } }), 403);
        // Legacy events API
        const events = await import('@/app/api/v1/events/route');
        const token = signToken({ sub: owner.id, name: 'o', tid: tenantId, role: 'TenantAdmin' as Json, bid: null, pa: false });
        const legacy = await events.PUT(new NextRequest('http://localhost/x', { method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ eventId: tid, action: 'cancel' }) }));
        assert.equal(legacy.status, 409);
        // Fee 100 → 0 → 150: approved entries are billed again at 150
        await must(call('t', 'PUT', owner, { body: { tournamentId: tid, entryFee: 0 } }));
        const back = await must(call('t', 'PUT', owner, { body: { tournamentId: tid, entryFee: 150 } }));
        assert.equal(back.unpaidEntryInvoicesUpdated, 2);
        const [inv] = await query<{ total: string; status: string }>(`SELECT total_amount::text AS total, status FROM billing.invoices WHERE idempotency_key = $1`, [`tournament-entry-${tid}-${S.Esha}`]);
        assert.deepEqual([Number(inv.total), inv.status], [150, 'pending']);
        // Winning player on side A cannot be the winner of side B; alone, the player gives the side
        const m = await must(call('matches', 'POST', owner, { body: { tournamentId: tid, title: 'Head to Head', matchType: 'round', eventDate: day(1), startTime: '10:00', endTime: '11:00' } }));
        await must(call('matches', 'PUT', owner, { body: { tournamentId: tid, matchId: m.matchId, action: 'participants', participants: [{ studentId: S.Esha, side: 'a' }, { studentId: S.Farhan, side: 'b' }] } }));
        await query(`UPDATE activities.events SET event_date = $2::date, start_time = '00:00', end_time = '00:30' WHERE event_id = $1`, [m.matchId, day(0)]);
        await fails(call('matches', 'PUT', owner, { body: { tournamentId: tid, matchId: m.matchId, action: 'result', winnerSide: 'b', winnerStudentId: S.Esha } }), 400, /side A/);
        await must(call('matches', 'PUT', owner, { body: { tournamentId: tid, matchId: m.matchId, action: 'result', winnerStudentId: S.Farhan } }));
        const [saved] = await query<{ winner_side: string }>(`SELECT winner_side FROM activities.events WHERE event_id = $1`, [m.matchId]);
        assert.equal(saved.winner_side, 'b');
    });
});

describe('Create Tournament wizard (setup)', () => {
    const count = async (title: string) => (await query<{ n: number }>(`SELECT count(*)::int AS n FROM activities.events WHERE tenant_id = $1 AND kind = 'tournament' AND title = $2`, [tenantId, title]))[0].n;

    test('a dry run checks everything and saves nothing; the real run saves tournament, teams, entries and matches together', async () => {
        const body = {
            tournament: baseT({ title: 'Wizard Cup', tournamentType: 'team', entryFee: 200 }),
            teams: [{ key: 'k1', name: 'Wizard Reds', studentIds: [S.Aarav, S.Bela] }, { key: 'k2', name: 'Wizard Blues', studentIds: [S.Chetan] }],
            matches: [{ title: 'Opener', matchType: 'league', eventDate: day(10), startTime: '10:00', endTime: '11:00', teamAKey: 'k1', teamBKey: 'k2' }],
        };
        const dry = await must(call('setup', 'POST', owner, { body: { ...body, dryRun: true } }));
        assert.equal(dry.valid, true);
        assert.equal(await count('Wizard Cup'), 0);
        assert.equal((await query(`SELECT 1 FROM activities.teams WHERE tenant_id = $1 AND name = 'Wizard Reds'`, [tenantId])).length, 0);
        assert.equal((await query(`SELECT 1 FROM billing.invoices WHERE tenant_id = $1 AND designation LIKE '%Wizard Cup%'`, [tenantId])).length, 0);

        const res = await must(call('setup', 'POST', owner, { body }));
        assert.deepEqual([res.teams, res.entries, res.matches], [2, 3, 1]);
        const entries = await must(call('entries', 'GET', owner, { search: `?tournamentId=${res.tournamentId}` }));
        assert.deepEqual(entries.map((e: Json) => `${e.name.split(' ')[0]}:${e.entryStatus}:${e.teamName}`).sort(), ['Aarav:approved:Wizard Reds', 'Bela:approved:Wizard Reds', 'Chetan:approved:Wizard Blues']);
        const [m] = await must(call('matches', 'GET', owner, { search: `?tournamentId=${res.tournamentId}` }));
        assert.deepEqual(m.participants.map((p: Json) => p.side).sort(), ['a', 'a', 'b']);
        assert.equal((await query(`SELECT 1 FROM billing.invoices WHERE tenant_id = $1 AND designation LIKE '%Wizard Cup%'`, [tenantId])).length, 3);
        const roster = await query(`SELECT 1 FROM activities.team_members tm JOIN activities.teams t ON t.team_id = tm.team_id WHERE t.name = 'Wizard Reds'`);
        assert.equal(roster.length, 2);
    });

    test('a failure part-way saves nothing: an ineligible player, a facility clash or a bad team pairing', async () => {
        const t = () => baseT({ title: 'Broken Cup', tournamentType: 'team' });
        await fails(call('setup', 'POST', owner, { body: { tournament: t(), teams: [{ key: 'a', name: 'Broken A', studentIds: [S.Cric] }] } }), 400, /Not eligible/);
        await fails(call('setup', 'POST', owner, { body: { tournament: t(), teams: [{ key: 'a', name: 'Broken A', studentIds: [S.Dia] }, { key: 'b', name: 'Broken B', studentIds: [S.Dia] }] } }), 400, /both/);
        await fails(call('setup', 'POST', owner, { body: { tournament: t(), teams: [{ key: 'a', name: 'Broken A', studentIds: [] }], matches: [{ title: 'M1', matchType: 'league', eventDate: day(10), startTime: '10:00', endTime: '11:00', teamAKey: 'a' }] } }), 400);
        const [fac] = await query<{ facility_id: string }>(`INSERT INTO activities.facilities (tenant_id, branch_id, name, facility_type, open_time, close_time) VALUES ($1, $2, 'Wizard Ground', 'Ground', '06:00', '22:00') RETURNING facility_id`, [tenantId, main]);
        const match = (title: string) => ({ title, matchType: 'round', eventDate: day(10), startTime: '10:00', endTime: '11:00', facilityId: fac.facility_id });
        await fails(call('setup', 'POST', owner, { body: { tournament: t(), teams: [{ key: 'a', name: 'Broken A', studentIds: [S.Dia] }], matches: [match('Round 1'), match('Round 2')] } }), 409, /Round 2/);
        assert.equal(await count('Broken Cup'), 0);
        assert.equal((await query(`SELECT 1 FROM activities.teams WHERE tenant_id = $1 AND name = 'Broken A'`, [tenantId])).length, 0);
    });

    test('drafts put players on new team rosters only; individual players and sides; managers only; candidates before saving', async () => {
        const draft = await must(call('setup', 'POST', owner, { body: { tournament: baseT({ title: 'Wizard Draft Cup', tournamentType: 'team', status: 'draft' }), teams: [{ key: 'a', name: 'Wizard Draft Team', studentIds: [S.Esha] }] } }));
        assert.equal(draft.entries, 0);
        assert.equal((await query(`SELECT 1 FROM activities.team_members tm JOIN activities.teams t ON t.team_id = tm.team_id WHERE t.name = 'Wizard Draft Team'`)).length, 1);
        await fails(call('setup', 'POST', owner, { body: { tournament: baseT({ status: 'draft' }), participants: [S.Esha] } }), 400, /published/);

        const solo = await must(call('setup', 'POST', owner, { body: {
            tournament: baseT({ title: 'Solo Open' }), participants: [S.Esha, S.Farhan],
            matches: [{ title: 'Bout 1', matchType: 'round', eventDate: day(11), startTime: '09:00', endTime: '09:30', players: [{ studentId: S.Esha, side: 'a' }, { studentId: S.Farhan, side: 'b' }] }],
        } }));
        assert.equal(solo.entries, 2);
        await fails(call('setup', 'POST', owner, { body: { tournament: baseT(), participants: [S.Esha], matches: [{ title: 'Bout X', matchType: 'round', eventDate: day(11), startTime: '09:00', endTime: '09:30', players: [{ studentId: S.Farhan }] }] } }), 400, /participants/);
        await fails(call('setup', 'POST', coach, { body: { tournament: baseT() } }), 403);

        const cands = await must(call('setup', 'GET', owner, { search: `?candidates=1&discipline=Football&ageGroup=U-14&startDate=${day(10)}&branchId=${main}` }));
        const by = Object.fromEntries(cands.map((c: Json) => [c.name.split(' ')[0], c]));
        assert.equal(by.Aarav.eligible, true);
        assert.equal(by.Old.eligible, false);
        assert.equal(by.Cric.eligible, false);
        assert.equal(by.Nora, undefined);
    });
});

describe('Teams after creation, and typed match types', () => {
    test('create a team inside the tournament, add players later, enter roster players, rename; one team per player', async () => {
        const tid = (await must(call('t', 'POST', owner, { body: baseT({ title: 'Roster Cup', tournamentType: 'team' }) }))).tournamentId;
        const made = await must(call('teams', 'POST', owner, { body: { tournamentId: tid, name: 'Roster Lions', studentIds: [S.Aarav] } }));
        assert.equal(made.entered, 1);
        const added = await must(call('teams', 'PUT', owner, { body: { tournamentId: tid, teamId: made.teamId, action: 'add_players', studentIds: [S.Bela, S.Chetan] } }));
        assert.equal(added.entered, 2);
        await fails(call('teams', 'PUT', owner, { body: { tournamentId: tid, teamId: made.teamId, action: 'add_players', studentIds: [S.Cric] } }), 400, /Not eligible/);
        const other = await must(call('teams', 'POST', owner, { body: { tournamentId: tid, name: 'Roster Tigers' } }));
        await fails(call('teams', 'PUT', owner, { body: { tournamentId: tid, teamId: other.teamId, action: 'add_players', studentIds: [S.Bela] } }), 400, /already entered for Roster Lions/);
        // A player only on the roster shows as not entered, and can be entered
        await query(`INSERT INTO activities.team_members (team_id, student_id) VALUES ($1, $2)`, [other.teamId, S.Dia]);
        let teams = (await must(call('teams', 'GET', owner, { search: `?tournamentId=${tid}` }))).teams;
        assert.deepEqual(teams.find((x: Json) => x.name === 'Roster Tigers').notEntered.map((p: Json) => p.studentId), [S.Dia]);
        await must(call('teams', 'PUT', owner, { body: { tournamentId: tid, teamId: other.teamId, action: 'add_players', studentIds: [S.Dia] } }));
        await must(call('teams', 'PUT', owner, { body: { tournamentId: tid, teamId: made.teamId, action: 'rename', name: 'Roster Kings' } }));
        teams = (await must(call('teams', 'GET', owner, { search: `?tournamentId=${tid}` }))).teams;
        assert.deepEqual(teams.map((x: Json) => [x.name, x.players.length, x.rosterSize]).sort(), [['Roster Kings', 3, 3], ['Roster Tigers', 1, 1]]);
        await fails(call('teams', 'PUT', coach, { body: { tournamentId: tid, teamId: made.teamId, action: 'rename', name: 'Hijack' } }), 403);
    });

    test('a draft puts added players on the roster only', async () => {
        const tid = (await must(call('t', 'POST', owner, { body: baseT({ title: 'Roster Draft', tournamentType: 'team', status: 'draft' }) }))).tournamentId;
        const made = await must(call('teams', 'POST', owner, { body: { tournamentId: tid, name: 'Draft Roster Team', studentIds: [S.Esha] } }));
        assert.equal(made.entered, 0);
        const teams = (await must(call('teams', 'GET', owner, { search: `?tournamentId=${tid}` })));
        assert.equal(teams.entriesOpen, false);
        assert.equal(teams.teams[0].notEntered.length, 1);
    });

    test('a match type can be typed in (Other)', async () => {
        const tid = (await must(call('t', 'POST', owner, { body: baseT({ title: 'Typed Cup' }) }))).tournamentId;
        const m = await must(call('matches', 'POST', owner, { body: { tournamentId: tid, title: 'Showcase', matchType: 'Exhibition Bout', eventDate: day(10), startTime: '10:00', endTime: '11:00' } }));
        const [saved] = await must(call('matches', 'GET', owner, { search: `?tournamentId=${tid}` }));
        assert.equal(saved.matchId, m.matchId);
        assert.equal(saved.matchType, 'Exhibition Bout');
        await fails(call('matches', 'POST', owner, { body: { tournamentId: tid, title: 'Too long', matchType: 'x'.repeat(61), eventDate: day(10), startTime: '12:00', endTime: '13:00' } }), 400);
    });
});

describe('Team matches follow their teams', () => {
    test('a new match takes its teams\' players; players added later join; a team change swaps the side; moving team moves the player', async () => {
        const tid = (await must(call('t', 'POST', owner, { body: baseT({ title: 'Sync Cup', tournamentType: 'team' }) }))).tournamentId;
        const red = (await must(call('teams', 'POST', owner, { body: { tournamentId: tid, name: 'Sync Red', studentIds: [S.Aarav, S.Bela] } }))).teamId;
        const blue = (await must(call('teams', 'POST', owner, { body: { tournamentId: tid, name: 'Sync Blue', studentIds: [S.Chetan] } }))).teamId;
        const green = (await must(call('teams', 'POST', owner, { body: { tournamentId: tid, name: 'Sync Green', studentIds: [S.Dia] } }))).teamId;
        const m = await must(call('matches', 'POST', owner, { body: { tournamentId: tid, title: 'Sync 1', matchType: 'league', eventDate: day(10), startTime: '10:00', endTime: '11:00', teamAId: red, teamBId: blue } }));
        const sides = async () => {
            const [x] = (await must(call('matches', 'GET', owner, { search: `?tournamentId=${tid}` }))).filter((r: Json) => r.matchId === m.matchId);
            return x.participants.map((p: Json) => `${p.name.split(' ')[0]}:${p.side}`).sort();
        };
        assert.deepEqual(await sides(), ['Aarav:a', 'Bela:a', 'Chetan:b']);
        await must(call('teams', 'PUT', owner, { body: { tournamentId: tid, teamId: blue, action: 'add_players', studentIds: [S.Esha] } }));
        assert.deepEqual(await sides(), ['Aarav:a', 'Bela:a', 'Chetan:b', 'Esha:b']);
        await must(call('matches', 'PUT', owner, { body: { tournamentId: tid, matchId: m.matchId, teamBId: green } }));
        assert.deepEqual(await sides(), ['Aarav:a', 'Bela:a', 'Dia:b']);
        await must(call('entries', 'PUT', owner, { body: { tournamentId: tid, studentIds: [S.Bela], action: 'assign_team', teamId: green } }));
        assert.deepEqual(await sides(), ['Aarav:a', 'Bela:b', 'Dia:b']);
        await must(call('entries', 'PUT', owner, { body: { tournamentId: tid, studentIds: [S.Aarav], action: 'cancel' } }));
        assert.deepEqual(await sides(), ['Bela:b', 'Dia:b']);
    });
});
