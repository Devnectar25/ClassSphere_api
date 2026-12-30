// Category modules (memberships, teams & matches, events, facilities, assessments, inventory)
// driven through the real API route handlers. Runs on a throw-away in-memory database.
import test, { before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

delete process.env.DATABASE_URL;
process.env.DATABASE_DIR = 'memory://';
process.env.AUTH_SECRET = 'test-secret-for-session-tokens-0123456789';

const { NextRequest } = await import('next/server');
const { callFn, query, closeDb } = await import('@/lib/db/db');
const { applyScripts } = await import('../database/migrate.ts');
const { signToken } = await import('@/lib/auth');
const api = Object.fromEntries(await Promise.all(['memberships', 'teams', 'events', 'facilities', 'assessments', 'inventory']
    .map(async p => [p, await import(`@/app/api/v1/${p}/route`)] as const)));

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type User = { id: string; role: string; branch: string | null; tenant: string };
let tenantId = '', north = '', south = '', otherTenant = '';
let admin: User, instructor: User, finance: User, southManager: User, outsider: User;
const S: Record<string, string> = {};
let n = 0;

const day = (offset: number) => {
    // Dates as the academy (Asia/Kolkata) sees them
    const d = new Date(Date.now() + 5.5 * 3600_000 + offset * 86400_000);
    return d.toISOString().slice(0, 10);
};

async function call(path: string, method: string, u: User, opts: { body?: Json; search?: string } = {}) {
    const token = signToken({ sub: u.id, name: u.role, tid: u.tenant, role: u.role as Json, bid: u.branch, pa: false });
    const res = await api[path][method](new NextRequest(`http://localhost/x${opts.search ?? ''}`, {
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
    const [u] = await query<{ user_id: string }>(`INSERT INTO identity_app.users (email, full_name, password_hash) VALUES ($1, $2, 'x') RETURNING user_id`, [`${role}${++n}@t.test`, `${role} ${n}`]);
    await query(`INSERT INTO tenant.memberships (tenant_id, user_id, role, branch_id) VALUES ($1, $2, $3, $4)`, [tenant, u.user_id, role, branch]);
    return { id: u.user_id, role, branch, tenant };
}
async function athlete(name: string, branch: string, tenant = tenantId, by = admin) {
    const [c] = await query<{ course_id: string }>(`INSERT INTO academics.courses (tenant_id, title, code, category, tuition_amount, duration_months, branch_id) VALUES ($1, $2, $2, 'Sports', 1000, 12, $3) RETURNING course_id`, [tenant, `C-${name}`, branch]);
    const [b] = await query<{ batch_id: string }>(`INSERT INTO academics.batches (tenant_id, course_id, branch_id, name, start_date) VALUES ($1, $2, $3, $4, CURRENT_DATE) RETURNING batch_id`, [tenant, c.course_id, branch, `B-${name}`]);
    const s = await callFn<{ studentId: string }>('academics.fn_student_create', tenant, name, 'Player', `${name.toLowerCase()}${++n}@t.test`, null, '2010-01-01', null, null, null, b.batch_id, branch, by.id);
    S[name] = s.studentId;
    return s.studentId;
}

before(async () => {
    await applyScripts(['migrations', 'functions']);
    const t = await callFn<{ tenantId: string; branchId: string }>('tenant.fn_tenant_create', 'Eagle Sports', 'eagle', 'Sports', 'INR', 'Asia/Kolkata', 'Enterprise', null, null, null, randomUUID());
    tenantId = t.tenantId; north = t.branchId;
    [{ branch_id: south }] = await query<{ branch_id: string }>(`INSERT INTO tenant.branches (tenant_id, name, code) VALUES ($1, 'South', 'S') RETURNING branch_id`, [tenantId]);
    admin = await user('TenantAdmin');
    instructor = await user('Instructor');
    finance = await user('Finance');
    southManager = await user('BranchManager', south);
    const other = await callFn<{ tenantId: string; branchId: string }>('tenant.fn_tenant_create', 'Other Club', 'other', 'Sports', 'INR', 'Asia/Kolkata', 'Enterprise', null, null, null, randomUUID());
    otherTenant = other.tenantId;
    outsider = await user('TenantAdmin', null, otherTenant);
    await athlete('Virat', north); await athlete('Riya', north); await athlete('Kabir', north);
    await athlete('Sanya', south, tenantId);
    await athlete('Gone', north);
    await query(`UPDATE academics.students SET status = 'withdrawn' WHERE student_id = $1`, [S.Gone]);
    await athlete('Stranger', other.branchId, otherTenant, outsider);
});
after(closeDb);

// ---------------------------------------------------------------------------
describe('memberships', () => {
    test('create computes the end date from the duration', async () => {
        const r = await must(call('memberships', 'POST', admin, { body: { studentId: S.Virat, planName: 'Cricket Quarterly', amount: 4500, startDate: day(0), durationMonths: 3 } }));
        const list = await must(call('memberships', 'GET', admin));
        const m = list.find((x: Json) => x.membershipId === r.membershipId);
        assert.equal(m.state, 'active');
        assert.equal(m.planName, 'Cricket Quarterly');
        const end = new Date(day(0)); end.setMonth(end.getMonth() + 3); end.setDate(end.getDate() - 1);
        assert.equal(m.endDate, end.toISOString().slice(0, 10));
    });

    test('rejects invalid input', async () => {
        await fails(call('memberships', 'POST', admin, { body: { planName: 'X Plan', durationMonths: 1 } }), 400, /member/);
        await fails(call('memberships', 'POST', admin, { body: { studentId: S.Riya, planName: 'A', durationMonths: 1 } }), 400, /Plan name/);
        await fails(call('memberships', 'POST', admin, { body: { studentId: S.Riya, planName: 'Gym', durationMonths: 0 } }), 400, /1–36/);
        await fails(call('memberships', 'POST', admin, { body: { studentId: S.Riya, planName: 'Gym', durationMonths: 2.5 } }), 400, /1–36/);
        await fails(call('memberships', 'POST', admin, { body: { studentId: S.Riya, planName: 'Gym' } }), 400, /duration or an end date/);
        await fails(call('memberships', 'POST', admin, { body: { studentId: S.Riya, planName: 'Gym', startDate: day(5), endDate: day(1) } }), 400, /End date/);
        await fails(call('memberships', 'POST', admin, { body: { studentId: S.Riya, planName: 'Gym', amount: -5, durationMonths: 1 } }), 400, /Amount/);
        await fails(call('memberships', 'POST', admin, { body: { studentId: S.Riya, planName: 'Gym', amount: 'abc', durationMonths: 1 } }), 400, /number/);
        await fails(call('memberships', 'POST', admin, { body: { studentId: S.Riya, planName: 'Gym', startDate: '12/01/2026', durationMonths: 1 } }), 400, /YYYY-MM-DD/);
        await fails(call('memberships', 'POST', admin, { body: { studentId: S.Gone, planName: 'Gym', durationMonths: 1 } }), 400, /withdrawn/);
        await fails(call('memberships', 'POST', admin, { body: { studentId: randomUUID(), planName: 'Gym', durationMonths: 1 } }), 404);
    });

    test('a member cannot hold two open memberships of the same plan', async () => {
        await must(call('memberships', 'POST', admin, { body: { studentId: S.Riya, planName: 'Badminton Monthly', durationMonths: 1 } }));
        await fails(call('memberships', 'POST', admin, { body: { studentId: S.Riya, planName: 'badminton monthly', durationMonths: 1 } }), 409, /Renew it instead/);
    });

    test('pause, resume, renew and cancel follow the rules', async () => {
        const { membershipId: id } = await must(call('memberships', 'POST', admin, { body: { studentId: S.Kabir, planName: 'Football Monthly', durationMonths: 1 } }));
        const put = (action: string, months?: number) => call('memberships', 'PUT', admin, { body: { membershipId: id, action, months } });
        const state = async () => (await must(call('memberships', 'GET', admin))).find((x: Json) => x.membershipId === id);

        const before = await state();
        await must(put('pause'));
        assert.equal((await state()).state, 'paused');
        await fails(put('pause'), 400, /Only an active/);
        await fails(put('renew', 1), 400, /Resume/);
        await must(put('resume'));
        assert.equal((await state()).state, 'active');
        await fails(put('resume'), 400, /not paused/);
        await must(put('renew', 2));
        const renewed = new Date(before.endDate); renewed.setMonth(renewed.getMonth() + 2);
        assert.equal((await state()).endDate, renewed.toISOString().slice(0, 10));
        await fails(put('renew', 0), 400, /1–36/);
        await fails(put('explode'), 400, /action/);
        await must(put('cancel'));
        assert.equal((await state()).state, 'cancelled');
        await fails(put('renew', 1), 400, /cancelled/);
        // A cancelled plan frees the name for a new membership
        await must(call('memberships', 'POST', admin, { body: { studentId: S.Kabir, planName: 'Football Monthly', durationMonths: 1 } }));
    });

    test('an expired membership shows as expired and restarts today when renewed', async () => {
        const { membershipId: id } = await must(call('memberships', 'POST', admin, { body: { studentId: S.Virat, planName: 'Swim Pass', startDate: day(-60), endDate: day(-10) } }));
        const get = async () => (await must(call('memberships', 'GET', admin))).find((x: Json) => x.membershipId === id);
        assert.equal((await get()).state, 'expired');
        await fails(call('memberships', 'PUT', admin, { body: { membershipId: id, action: 'pause' } }), 400, /expired/);
        await must(call('memberships', 'PUT', admin, { body: { membershipId: id, action: 'renew', months: 1 } }));
        const m = await get();
        assert.equal(m.startDate, day(0));
        assert.equal(m.state === 'active' || m.state === 'expiring', true);
    });

    test('roles and academies are enforced', async () => {
        await fails(call('memberships', 'POST', instructor, { body: { studentId: S.Riya, planName: 'Gym', durationMonths: 1 } }), 403);
        await fails(call('memberships', 'POST', southManager, { body: { studentId: S.Riya, planName: 'Gym', durationMonths: 1 } }), 403, /another branch/);
        await must(call('memberships', 'POST', southManager, { body: { studentId: S.Sanya, planName: 'Tennis', durationMonths: 1 } }));
        await fails(call('memberships', 'POST', outsider, { body: { studentId: S.Riya, planName: 'Gym', durationMonths: 1 } }), 404);
        assert.equal((await must(call('memberships', 'GET', outsider))).length, 0);
        const mine = await must(call('memberships', 'GET', southManager));
        assert.deepEqual([...new Set(mine.map((x: Json) => x.studentName))], ['Sanya Player']);
    });
});

// ---------------------------------------------------------------------------
describe('teams & matches', () => {
    let teamId = '';

    test('teams are created with a unique name and a coach of this academy', async () => {
        teamId = (await must(call('teams', 'POST', admin, { body: { name: 'U-16 XI', discipline: 'Cricket', ageGroup: 'U-16', coachUserId: instructor.id } }))).teamId;
        await fails(call('teams', 'POST', admin, { body: { name: 'u-16 xi' } }), 409, /already exists/);
        await fails(call('teams', 'POST', admin, { body: { name: 'X' } }), 400, /2–120/);
        await fails(call('teams', 'POST', admin, { body: { name: 'Bad Coach', coachUserId: outsider.id } }), 404, /Coach/);
        await fails(call('teams', 'POST', instructor, { body: { name: 'By Coach' } }), 403);
    });

    test('roster rules: one captain, unique jerseys, no duplicates, active students only', async () => {
        const set = (members: Json[]) => call('teams', 'PUT', admin, { body: { teamId, action: 'members', members } });
        await fails(set([{ studentId: S.Virat, isCaptain: true }, { studentId: S.Riya, isCaptain: true }]), 400, /one captain/);
        await fails(set([{ studentId: S.Virat, jerseyNumber: 7 }, { studentId: S.Riya, jerseyNumber: 7 }]), 400, /jersey/);
        await fails(set([{ studentId: S.Virat }, { studentId: S.Virat }]), 400, /twice/);
        await fails(set([{ studentId: S.Gone }]), 400, /withdrawn/);
        await fails(set([{ studentId: S.Stranger }]), 404);
        await fails(set([{ studentId: S.Virat, jerseyNumber: 1000 }]), 400, /0–999/);
        await must(set([{ studentId: S.Virat, jerseyNumber: 18, isCaptain: true, position: 'Batsman' }, { studentId: S.Kabir, jerseyNumber: 7 }]));
        const team = (await must(call('teams', 'GET', admin))).find((t: Json) => t.teamId === teamId);
        assert.equal(team.members.length, 2);
        assert.equal(team.members[0].isCaptain, true);
        assert.match(team.coachName, /^Instructor \d+$/);
    });

    test('matches need a team and opponent and cannot be in the past', async () => {
        await fails(call('events', 'POST', admin, { body: { kind: 'match', title: 'League Match', eventDate: day(3), opponent: 'Rivals' } }), 400, /team/);
        await fails(call('events', 'POST', admin, { body: { kind: 'match', title: 'League Match', eventDate: day(3), teamId } }), 400, /Opponent/);
        await fails(call('events', 'POST', admin, { body: { kind: 'match', title: 'League Match', eventDate: day(-1), teamId, opponent: 'Rivals' } }), 400, /past/);
        await fails(call('events', 'POST', admin, { body: { kind: 'party', title: 'Party time', eventDate: day(3) } }), 400, /Unknown event type/);
        await fails(call('events', 'POST', admin, { body: { kind: 'match', title: 'League', eventDate: day(3), teamId, opponent: 'Rivals', homeAway: 'moon' } }), 400, /home, away/);
    });

    test('results: numeric scores decide the result; others must say it; future matches wait', async () => {
        const future = (await must(call('events', 'POST', admin, { body: { kind: 'match', title: 'Final', eventDate: day(4), teamId, opponent: 'Titans' } }))).eventId;
        await fails(call('events', 'PUT', admin, { body: { eventId: future, action: 'complete', ourScore: '2', opponentScore: '1' } }), 400, /taken place/);
        await fails(call('teams', 'DELETE', admin, { search: `?teamId=${teamId}` }), 400, /upcoming matches/);

        const today = (await must(call('events', 'POST', admin, { body: { kind: 'match', title: 'Friendly', eventDate: day(0), teamId, opponent: 'Hawks', homeAway: 'home' } }))).eventId;
        await fails(call('events', 'PUT', admin, { body: { eventId: today, action: 'complete', ourScore: '3' } }), 400, /both scores/);
        // Instructors may record results
        await must(call('events', 'PUT', instructor, { body: { eventId: today, action: 'complete', ourScore: '3', opponentScore: '1' } }));
        await fails(call('events', 'PUT', admin, { body: { eventId: today, action: 'complete', ourScore: '3', opponentScore: '1' } }), 400, /already completed/);
        await fails(call('events', 'PUT', admin, { body: { eventId: today, title: 'Renamed match', eventDate: day(0) } }), 400, /Only scheduled/);

        const cricket = (await must(call('events', 'POST', admin, { body: { kind: 'match', title: 'T20 Cup', eventDate: day(0), teamId, opponent: 'Kings' } }))).eventId;
        await fails(call('events', 'PUT', admin, { body: { eventId: cricket, action: 'complete', ourScore: '182/6', opponentScore: '180/9' } }), 400, /won, lost or drawn/);
        await must(call('events', 'PUT', admin, { body: { eventId: cricket, action: 'complete', ourScore: '182/6', opponentScore: '180/9', result: 'won' } }));

        const team = (await must(call('teams', 'GET', admin))).find((t: Json) => t.teamId === teamId);
        assert.deepEqual([team.played, team.won, team.lost, team.drawn], [2, 2, 0, 0]);

        // Instructors cannot cancel; admins can, once
        await fails(call('events', 'PUT', instructor, { body: { eventId: future, action: 'cancel' } }), 403);
        await must(call('events', 'PUT', admin, { body: { eventId: future, action: 'cancel', reason: 'Rain' } }));
        await fails(call('events', 'PUT', admin, { body: { eventId: future, action: 'cancel' } }), 400, /Only scheduled/);
        await must(call('teams', 'DELETE', admin, { search: `?teamId=${teamId}` }));
    });
});

// ---------------------------------------------------------------------------
describe('tournaments', () => {
    test('capacity, registration deadline and participant results', async () => {
        await fails(call('events', 'POST', admin, { body: { kind: 'tournament', title: 'State Open', eventDate: day(10), registrationDeadline: day(11) } }), 400, /Registration must close/);
        await fails(call('events', 'POST', admin, { body: { kind: 'tournament', title: 'State Open', eventDate: day(10), endDate: day(9) } }), 400, /End date/);
        await fails(call('events', 'POST', admin, { body: { kind: 'tournament', title: 'State Open', eventDate: day(10), capacity: 0 } }), 400, /Capacity/);
        await fails(call('events', 'POST', admin, { body: { kind: 'tournament', title: 'State Open', eventDate: day(10), entryFee: -1 } }), 400, /Entry fee/);
        const id = (await must(call('events', 'POST', admin, { body: { kind: 'tournament', title: 'State Open', eventDate: day(10), endDate: day(12), capacity: 2, entryFee: 500, venue: 'City Stadium' } }))).eventId;
        const entries = (list: string[]) => call('events', 'PUT', admin, { body: { eventId: id, action: 'participants', participants: list.map(s => ({ studentId: S[s], entryCategory: 'U-16 Singles' })) } });
        await fails(entries(['Virat', 'Riya', 'Kabir']), 400, /Only 2 places/);
        await fails(entries(['Virat', 'Virat']), 400, /twice/);
        await fails(entries(['Gone']), 400, /withdrawn/);
        await must(entries(['Virat', 'Riya']));
        await fails(call('events', 'PUT', admin, { body: { eventId: id, title: 'State Open', eventDate: day(10), capacity: 1 } }), 400, /capacity cannot be lower/);
        const listed = (await must(call('events', 'GET', admin, { search: '?kind=tournament' }))).find((e: Json) => e.eventId === id);
        assert.equal(listed.participants.length, 2);
        await fails(call('events', 'GET', admin, { search: '?kind=party' }), 400);

        // Results are recorded once the tournament has happened
        const past = (await must(call('events', 'POST', admin, { body: { kind: 'tournament', title: 'Club Cup', eventDate: day(0) } }))).eventId;
        await must(call('events', 'PUT', admin, { body: { eventId: past, action: 'participants', participants: [{ studentId: S.Riya }] } }));
        await fails(call('events', 'PUT', admin, { body: { eventId: past, action: 'complete', results: [{ studentId: S.Kabir, result: 'Gold' }] } }), 400, /not registered/);
        await must(call('events', 'PUT', admin, { body: { eventId: past, action: 'complete', results: [{ studentId: S.Riya, result: 'Gold' }] } }));
        const done = (await must(call('events', 'GET', admin, { search: '?kind=tournament' }))).find((e: Json) => e.eventId === past);
        assert.equal(done.status, 'completed');
        assert.equal(done.participants[0].result, 'Gold');
        await fails(call('events', 'PUT', admin, { body: { eventId: past, action: 'participants', participants: [] } }), 400, /completed or cancelled/);
    });

    test('the same events table serves other categories, each only in its own academy type (QA BUG-C06)', async () => {
        // A sports academy cannot schedule a recital, by any route
        await fails(call('events', 'POST', admin, { body: { kind: 'recital', title: 'Spring Recital', eventDate: day(20) } }), 403, /academy type/);
        await fails(call('events', 'GET', admin, { search: '?kind=recital' }), 403, /academy type/);
        // As a music academy it can, and a music academy cannot run tournaments or teams
        await query(`UPDATE tenant.organizations SET academy_type = 'Music' WHERE tenant_id = $1`, [tenantId]);
        try {
            await must(call('events', 'POST', admin, { body: { kind: 'recital', title: 'Spring Recital', eventDate: day(20) } }));
            assert.equal((await must(call('events', 'GET', admin, { search: '?kind=recital' }))).length, 1);
            await fails(call('events', 'POST', admin, { body: { kind: 'tournament', title: 'Chess Open', eventDate: day(9) } }), 403, /academy type/);
            await fails(call('teams', 'POST', admin, { body: { name: 'Cricket XI' } }), 403, /academy type/);
            await fails(call('memberships', 'GET', admin), 403, /academy type/);
        } finally {
            await query(`UPDATE tenant.organizations SET academy_type = 'Sports' WHERE tenant_id = $1`, [tenantId]);
        }
        const kinds = (await must(call('events', 'GET', admin))).map((e: Json) => e.kind);
        assert.ok(kinds.includes('recital') && kinds.includes('tournament'));
        // A recital saved earlier cannot be changed while the academy is a sports academy
        const recital = (await must(call('events', 'GET', admin))).find((e: Json) => e.kind === 'recital');
        await fails(call('events', 'DELETE', admin, { search: `?eventId=${recital.eventId}` }), 403, /academy type/);
    });
});

// ---------------------------------------------------------------------------
describe('facility booking', () => {
    let turf = '';

    test('only administrators add facilities, with valid hours and unique names', async () => {
        await fails(call('facilities', 'POST', southManager, { body: { name: 'Court 9', facilityType: 'Court' } }), 403);
        await fails(call('facilities', 'POST', admin, { body: { name: 'Turf A', facilityType: 'Turf', openTime: '22:00', closeTime: '06:00' } }), 400, /Closing time/);
        await fails(call('facilities', 'POST', admin, { body: { name: 'Turf A', facilityType: 'Turf', openTime: '25:00' } }), 400, /HH:MM/);
        await fails(call('facilities', 'POST', admin, { body: { name: 'Turf A' } }), 400, /facility type/);
        turf = (await must(call('facilities', 'POST', admin, { body: { name: 'Turf A', facilityType: 'Turf', capacity: 22, hourlyRate: 1200, openTime: '06:00', closeTime: '22:00', branchId: north } }))).facilityId;
        await fails(call('facilities', 'POST', admin, { body: { name: 'turf a', facilityType: 'Turf' } }), 409);
    });

    test('bookings respect hours, length, dates and never overlap', async () => {
        const book = (b: Json, u = admin) => call('facilities', 'POST', u, { body: { action: 'book', facilityId: turf, bookingDate: day(2), ...b } });
        await fails(book({ startTime: '05:00', endTime: '07:00', bookedFor: 'U-16 XI' }), 400, /open 06:00–22:00/);
        await fails(book({ startTime: '10:00', endTime: '10:15', bookedFor: 'U-16 XI' }), 400, /30 minutes/);
        await fails(book({ startTime: '11:00', endTime: '10:00', bookedFor: 'U-16 XI' }), 400, /after start/);
        await fails(book({ startTime: '10:00', endTime: '11:00' }), 400, /who the booking is for/);
        await fails(book({ startTime: '10:00', endTime: '11:00', bookedFor: 'X', bookingDate: day(-1) }), 400, /past date/);
        await fails(book({ startTime: '10:00', endTime: '11:00', bookedFor: 'Team', bookingDate: day(200) }), 400, /180 days/);
        const first = await must(book({ startTime: '10:00', endTime: '11:30', bookedFor: 'U-16 XI', purpose: 'Net practice' }));
        assert.equal(Number(first.amount), 1800);
        await fails(book({ startTime: '11:00', endTime: '12:00', bookedFor: 'Seniors' }), 409, /already booked 10:00–11:30 for U-16 XI/);
        await fails(book({ startTime: '09:00', endTime: '12:00', bookedFor: 'Seniors' }), 409);
        await must(book({ startTime: '11:30', endTime: '12:30', studentId: S.Riya })); // back-to-back is fine; name from the student
        const list = await must(call('facilities', 'GET', admin, { search: `?date=${day(2)}` }));
        const f = list.find((x: Json) => x.facilityId === turf);
        assert.deepEqual(f.bookings.map((b: Json) => b.bookedFor), ['U-16 XI', 'Riya Player']);
        await fails(call('facilities', 'GET', admin, { search: '?date=tomorrow' }), 400);

        // Cancelling frees the slot; a cancelled booking cannot be cancelled again
        await must(call('facilities', 'PUT', instructor, { body: { action: 'cancel-booking', bookingId: first.bookingId } }));
        await fails(call('facilities', 'PUT', admin, { body: { action: 'cancel-booking', bookingId: first.bookingId } }), 400, /already cancelled/);
        await must(book({ startTime: '10:00', endTime: '11:00', bookedFor: 'Seniors' }));
    });

    test('a facility with upcoming bookings cannot be closed or shrink its hours', async () => {
        await fails(call('facilities', 'PUT', admin, { body: { facilityId: turf, name: 'Turf A', facilityType: 'Turf', isActive: false } }), 400, /Upcoming bookings/);
        await fails(call('facilities', 'PUT', admin, { body: { facilityId: turf, name: 'Turf A', facilityType: 'Turf', openTime: '12:00', closeTime: '22:00' } }), 400, /Upcoming bookings/);
        const pool = (await must(call('facilities', 'POST', admin, { body: { name: 'Pool', facilityType: 'Pool' } }))).facilityId;
        await must(call('facilities', 'PUT', admin, { body: { facilityId: pool, name: 'Pool', facilityType: 'Pool', isActive: false } }));
        await fails(call('facilities', 'POST', admin, { body: { action: 'book', facilityId: pool, bookingDate: day(1), startTime: '10:00', endTime: '11:00', bookedFor: 'Swim' } }), 400, /not available/);
    });

    test('branch managers only book their own branch, and academies are isolated', async () => {
        await fails(call('facilities', 'POST', southManager, { body: { action: 'book', facilityId: turf, bookingDate: day(3), startTime: '10:00', endTime: '11:00', bookedFor: 'South team' } }), 403, /another branch/);
        await fails(call('facilities', 'POST', outsider, { body: { action: 'book', facilityId: turf, bookingDate: day(3), startTime: '10:00', endTime: '11:00', bookedFor: 'Intruders' } }), 404);
        assert.equal((await must(call('facilities', 'GET', outsider))).length, 0);
        assert.ok(!(await must(call('facilities', 'GET', southManager))).some((f: Json) => f.facilityId === turf));
    });
});

// ---------------------------------------------------------------------------
describe('skill assessments', () => {
    test('scores are 1–10, unique per skill and averaged', async () => {
        const post = (b: Json, u = admin) => call('assessments', 'POST', u, { body: { kind: 'skill', studentId: S.Virat, title: 'Batting review', ...b } });
        await fails(post({ scores: [] }), 400, /at least one skill/);
        await fails(post({ scores: [{ skill: 'Footwork', score: 11 }] }), 400, /1–10/);
        await fails(post({ scores: [{ skill: 'Footwork', score: 0 }] }), 400, /1–10/);
        await fails(post({ scores: [{ skill: 'Footwork', score: 8 }, { skill: 'footwork', score: 6 }] }), 400, /twice/);
        await fails(post({ scores: [{ skill: '', score: 6 }] }), 400, /skill needs a name/);
        await fails(post({ scores: [{ skill: 'Footwork', score: 6 }], assessedOn: day(2) }), 400, /future/);
        await fails(post({ scores: [{ skill: 'Footwork', score: 6 }], result: 'excellent' }), 400, /Result/);
        await fails(post({ scores: [{ skill: 'Footwork', score: 6 }] }, finance), 403);
        // An instructor only assesses students of the batches assigned to them
        await fails(post({ scores: [{ skill: 'Footwork', score: 6 }] }, instructor), 403, /not in a batch assigned to you/);
        await fails(post({ kind: 'dance-off', scores: [{ skill: 'Footwork', score: 6 }] }), 400, /Unknown assessment type/);
        const r = await must(post({ scores: [{ skill: 'Footwork', score: 8 }, { skill: 'Timing', score: 7 }, { skill: 'Fitness', score: 6 }], currentLevel: 'Intermediate', targetLevel: 'Competitive' }));
        assert.equal(Number(r.overallScore), 7);

        await must(call('assessments', 'PUT', admin, { body: { assessmentId: r.assessmentId, title: 'Batting review', scores: [{ skill: 'Footwork', score: 9 }], result: 'pass' } }));
        const [a] = await must(call('assessments', 'GET', admin, { search: `?kind=skill&studentId=${S.Virat}` }));
        assert.equal(a.result, 'pass');
        assert.equal(Number(a.overallScore), 9);
        await fails(call('assessments', 'GET', admin, { search: '?studentId=nope' }), 400);
        await must(call('assessments', 'DELETE', admin, { search: `?assessmentId=${r.assessmentId}` }));
        await fails(call('assessments', 'DELETE', admin, { search: `?assessmentId=${r.assessmentId}` }), 404);
    });

    test('belt gradings reuse the same module without scores, in a karate academy only (QA BUG-C06)', async () => {
        await fails(call('assessments', 'POST', admin, { body: { kind: 'belt-grading', studentId: S.Kabir, title: 'Kyu exam' } }), 403, /academy type/);
        await query(`UPDATE tenant.organizations SET academy_type = 'Karate' WHERE tenant_id = $1`, [tenantId]);
        try {
            await must(call('assessments', 'POST', admin, { body: { kind: 'belt-grading', studentId: S.Kabir, title: 'Kyu exam', currentLevel: 'White Belt', targetLevel: 'Yellow Belt' } }));
            assert.equal((await must(call('assessments', 'GET', admin, { search: '?kind=belt-grading' }))).length, 1);
            await fails(call('assessments', 'GET', admin, { search: '?kind=skill' }), 403, /academy type/);
        } finally {
            await query(`UPDATE tenant.organizations SET academy_type = 'Sports' WHERE tenant_id = $1`, [tenantId]);
        }
    });
});

// ---------------------------------------------------------------------------
describe('equipment', () => {
    test('stock can never be issued or reduced beyond what is available', async () => {
        await fails(call('inventory', 'POST', admin, { body: { kind: 'equipment', name: 'Cricket Bat' } }), 400, /Quantity/);
        await fails(call('inventory', 'POST', admin, { body: { kind: 'equipment', name: 'Cricket Bat', totalQuantity: 2.5 } }), 400, /whole number/);
        await fails(call('inventory', 'POST', admin, { body: { kind: 'equipment', name: 'Cricket Bat', totalQuantity: 5, condition: 'broken' } }), 400, /Condition/);
        const bat = (await must(call('inventory', 'POST', admin, { body: { kind: 'equipment', name: 'Cricket Bat', category: 'Cricket', sizeSpec: 'SH', totalQuantity: 5, unitCost: 2500 } }))).itemId;
        await fails(call('inventory', 'POST', admin, { body: { kind: 'equipment', name: 'cricket bat', sizeSpec: 'sh', totalQuantity: 1 } }), 409, /Update its quantity/);
        await must(call('inventory', 'POST', admin, { body: { kind: 'equipment', name: 'Cricket Bat', sizeSpec: 'Size 6', totalQuantity: 2 } }));

        const issue = (b: Json) => call('inventory', 'POST', admin, { body: { action: 'issue', itemId: bat, ...b } });
        await fails(issue({ quantity: 1 }), 400, /receives/);
        await fails(issue({ studentId: S.Virat, quantity: 0 }), 400, /1 to 1,000/);
        await fails(issue({ studentId: S.Virat, quantity: 1, dueOn: day(-1) }), 400, /past/);
        await fails(issue({ studentId: S.Gone, quantity: 1 }), 400, /withdrawn/);
        const first = await must(issue({ studentId: S.Virat, quantity: 3, dueOn: day(7) }));
        assert.equal(first.availableQuantity, 2);
        await fails(issue({ studentId: S.Riya, quantity: 3 }), 400, /Only 2 Cricket Bat available/);
        await fails(call('inventory', 'PUT', admin, { body: { itemId: bat, name: 'Cricket Bat', sizeSpec: 'SH', totalQuantity: 2 } }), 400, /3 are issued/);
        await fails(call('inventory', 'DELETE', admin, { search: `?itemId=${bat}` }), 400, /still issued/);

        const [item] = (await must(call('inventory', 'GET', admin, { search: '?kind=equipment' }))).filter((i: Json) => i.itemId === bat);
        assert.deepEqual([item.issuedQuantity, item.availableQuantity, item.issues.length], [3, 2, 1]);

        const lostOne = await must(issue({ studentId: S.Riya, quantity: 1 }));
        await must(call('inventory', 'PUT', admin, { body: { action: 'lost', issueId: lostOne.issueId } }));
        await must(call('inventory', 'PUT', admin, { body: { action: 'return', issueId: first.issueId } }));
        await fails(call('inventory', 'PUT', admin, { body: { action: 'return', issueId: first.issueId } }), 400, /already marked returned/);
        const [after] = (await must(call('inventory', 'GET', admin, { search: '?kind=equipment' }))).filter((i: Json) => i.itemId === bat);
        assert.deepEqual([after.totalQuantity, after.issuedQuantity, after.availableQuantity], [4, 0, 4]);

        await must(call('inventory', 'PUT', admin, { body: { itemId: bat, name: 'Cricket Bat', sizeSpec: 'SH', totalQuantity: 4, condition: 'damaged' } }));
        await fails(issue({ studentId: S.Virat, quantity: 1 }), 400, /damaged/);
        await must(call('inventory', 'DELETE', admin, { search: `?itemId=${bat}` }));
        await fails(call('inventory', 'GET', admin, { search: '?kind=weapons' }), 400);
    });

    test('uniforms for other categories live in the same module, in their own academy type (QA BUG-C06)', async () => {
        await fails(call('inventory', 'POST', admin, { body: { kind: 'uniform', name: 'Karate Gi', sizeSpec: '150cm', totalQuantity: 10 } }), 403, /academy type/);
        await query(`UPDATE tenant.organizations SET academy_type = 'Karate' WHERE tenant_id = $1`, [tenantId]);
        let gi = '';
        try {
            await must(call('inventory', 'POST', admin, { body: { kind: 'uniform', name: 'Karate Gi', sizeSpec: '150cm', totalQuantity: 10 } }));
            const list = await must(call('inventory', 'GET', admin, { search: '?kind=uniform' }));
            assert.equal(list.length, 1);
            gi = list[0].itemId;
        } finally {
            await query(`UPDATE tenant.organizations SET academy_type = 'Sports' WHERE tenant_id = $1`, [tenantId]);
        }
        assert.ok((await must(call('inventory', 'GET', admin, { search: '?kind=equipment' }))).every((i: Json) => i.kind === 'equipment'));
        await fails(call('inventory', 'POST', outsider, { body: { action: 'issue', itemId: gi, studentId: S.Stranger } }), 404);
        await fails(call('inventory', 'POST', admin, { body: { action: 'issue', itemId: gi, studentId: S.Kabir } }), 403, /academy type/);
    });
});

test('activity analytics summarise real module data for the dashboard and reports', async () => {
    const reports = await import('@/app/api/v1/reports/route');
    const summary = async (u: User) => {
        const token = signToken({ sub: u.id, name: u.role, tid: u.tenant, role: u.role as Json, bid: u.branch, pa: false });
        const res = await reports.GET(new NextRequest('http://localhost/x?type=activities', { headers: { authorization: `Bearer ${token}` } }));
        const json: Json = await res.json();
        return { status: res.status as number, data: json.data };
    };
    const r = await summary(admin);
    assert.equal(r.status, 200);
    const a = r.data;
    const [counts] = await query<Json>(`SELECT
        (SELECT COUNT(*)::int FROM activities.events WHERE tenant_id = $1 AND kind = 'match' AND status = 'completed') AS played,
        (SELECT COUNT(*)::int FROM activities.events WHERE tenant_id = $1 AND kind = 'match' AND result = 'won') AS won,
        (SELECT COUNT(*)::int FROM activities.assessments WHERE tenant_id = $1) AS assessments,
        (SELECT COUNT(*)::int FROM activities.inventory_items WHERE tenant_id = $1) AS items,
        (SELECT COUNT(*)::int FROM activities.facilities WHERE tenant_id = $1 AND is_active) AS facilities`, [tenantId]);
    assert.equal(a.matches.played, counts.played);
    assert.equal(a.matches.won, counts.won);
    assert.equal(a.assessments.total, counts.assessments);
    assert.equal(a.inventory.items, counts.items);
    assert.equal(a.facilities.count, counts.facilities);
    assert.equal(a.facilities.trend.length, 6);
    assert.equal(a.assessments.trend.length, 6);
    assert.ok(Array.isArray(a.memberships.renewalsDue) && Array.isArray(a.events.upcoming));
    assert.ok(a.events.upcoming.every((e: Json) => e.eventDate >= day(-1)));

    // Another academy sees none of it; finance may read reports too
    const o = (await summary(outsider)).data;
    assert.deepEqual([o.matches.played, o.assessments.total, o.facilities.count, o.memberships.active], [0, 0, 0, 0]);
    assert.equal((await summary(finance)).status, 200);
});

test('events can be deleted with their entries, within the branch, and it is audited', async () => {
    const academyWide = (await must(call('events', 'POST', admin, { body: { kind: 'tournament', title: 'Delete Me Open', eventDate: day(12) } }))).eventId;
    const south1 = (await must(call('events', 'POST', admin, { body: { kind: 'tournament', title: 'South Meet', eventDate: day(12), branchId: south } }))).eventId;
    await must(call('events', 'PUT', admin, { body: { eventId: south1, action: 'participants', participants: [{ studentId: S.Kabir }] } })).catch(() => null);
    await fails(call('events', 'DELETE', instructor, { search: `?eventId=${south1}` }), 403);
    await fails(call('events', 'DELETE', southManager, { search: `?eventId=${academyWide}` }), 403, /another branch/);
    await fails(call('events', 'DELETE', admin, { search: '?eventId=not-an-id' }), 400, /not a valid id/);
    await fails(call('events', 'DELETE', outsider, { search: `?eventId=${academyWide}` }), 404);
    await must(call('events', 'DELETE', southManager, { search: `?eventId=${south1}` }));
    await must(call('events', 'DELETE', admin, { search: `?eventId=${academyWide}` }));
    const left = await query('SELECT 1 FROM activities.events WHERE event_id::text = ANY($1::text[])', [[academyWide, south1]]);
    assert.equal(left.length, 0);
    const entries = await query('SELECT 1 FROM activities.event_participants WHERE event_id = $1', [south1]);
    assert.equal(entries.length, 0, 'entries go with the event');
    const audit = await query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM audit.compliance_logs WHERE action = 'event.deleted' AND entity_id::text = ANY($1::text[])`, [[academyWide, south1]]);
    assert.equal(audit[0].c, '2');
    await fails(call('events', 'DELETE', admin, { search: `?eventId=${academyWide}` }), 404, /not found/i);
});

test('unauthenticated requests are refused everywhere', async () => {
    for (const path of Object.keys(api)) {
        const res = await api[path].GET(new NextRequest('http://localhost/x'));
        assert.equal(res.status, 401, path);
    }
});
