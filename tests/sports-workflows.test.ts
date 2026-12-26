// Sports workflows end to end through the real API handlers: membership payment status and edits, tournament fixtures and
// winners, corrected results, equipment held by coaches, damaged and part returns. In-memory database only.
import test, { before, after } from 'node:test';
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


const eventOf = async (id: string, kind: string) => (await must(call('events', 'GET', admin, { search: `?kind=${kind}` }))).find((e: Json) => e.eventId === id);
const membershipOf = async (id: string) => (await must(call('memberships', 'GET', admin))).find((m: Json) => m.membershipId === id);
const itemOf = async (id: string) => (await must(call('inventory', 'GET', admin))).find((i: Json) => i.itemId === id);

test('repeated renewals keep a month-end membership on the last day of the month', async () => {
    const { membershipId } = await must(call('memberships', 'POST', admin, { body: { studentId: S.Virat, planName: 'Month end', startDate: day(0), durationMonths: 1 } }));
    // Always in the future, so a renewal extends instead of restarting
    const year = Number(day(0).slice(0, 4)) + 1, leap = new Date(Date.UTC(year, 1, 29)).getUTCMonth() === 1;
    await query(`UPDATE activities.memberships SET start_date = $2, end_date = $3 WHERE membership_id = $1`, [membershipId, `${year}-01-01`, `${year}-01-31`]);
    const ends: string[] = [];
    for (let i = 0; i < 3; i++) { await must(call('memberships', 'PUT', admin, { body: { membershipId, action: 'renew', months: 1 } })); ends.push((await membershipOf(membershipId)).endDate); }
    assert.deepEqual(ends, [`${year}-02-${leap ? 29 : 28}`, `${year}-03-31`, `${year}-04-30`]);
});

test('membership payment status: recorded, reset by a renewal, and editable with the plan', async () => {
    const { membershipId } = await must(call('memberships', 'POST', admin, { body: { studentId: S.Riya, planName: 'Gold', amount: 1500, durationMonths: 1 } }));
    assert.equal((await membershipOf(membershipId)).paymentStatus, 'unpaid');
    const update = (body: Json, u = admin) => call('memberships', 'PUT', u, { body: { membershipId, action: 'update', ...body } });
    await must(update({ paymentStatus: 'paid' }));
    assert.deepEqual([(await membershipOf(membershipId)).paymentStatus, (await membershipOf(membershipId)).paidOn], ['paid', day(0)]);
    await must(update({ planName: 'Gold Plus', amount: 1800, notes: 'corrected' }));
    let m = await membershipOf(membershipId);
    assert.deepEqual([m.planName, Number(m.amount), m.notes, m.paymentStatus], ['Gold Plus', 1800, 'corrected', 'paid']);
    await must(call('memberships', 'PUT', admin, { body: { membershipId, action: 'renew', months: 1 } }));
    m = await membershipOf(membershipId);
    assert.deepEqual([m.paymentStatus, m.paidOn], ['unpaid', null]);
    await fails(update({ paymentStatus: 'maybe' }), 400, /paid or unpaid/);
    await fails(update({ amount: -1 }), 400, /Amount/);
    await fails(update({ planName: ' ' }), 400, /Plan name/);
    await must(call('memberships', 'POST', admin, { body: { studentId: S.Riya, planName: 'Silver', durationMonths: 1, paymentStatus: 'paid' } }));
    await fails(update({ planName: 'silver' }), 409, /already has/);
    for (const u of [finance, instructor, southManager]) await fails(update({ paymentStatus: 'paid' }, u), 403);
    await fails(update({ paymentStatus: 'paid' }, outsider), 404);
    await must(call('memberships', 'PUT', admin, { body: { membershipId, action: 'cancel' } }));
    await fails(update({ paymentStatus: 'paid' }), 400, /cancelled/);
});

test('membership payment method: kept while paid, cleared when unpaid or renewed; test ids refused in production', async () => {
    const created = await must(call('memberships', 'POST', admin, { body: { studentId: S.Riya, planName: 'Method plan', amount: 900, durationMonths: 1, paymentStatus: 'paid', paymentMethod: 'upi', paymentReference: 'UPI-4411' } }));
    const membershipId = created.membershipId;
    let m = await membershipOf(membershipId);
    assert.deepEqual([m.paymentStatus, m.paymentMethod, m.paymentReference], ['paid', 'upi', 'UPI-4411']);
    const update = (body: Json) => call('memberships', 'PUT', admin, { body: { membershipId, action: 'update', ...body } });
    await must(update({ paymentMethod: 'cash', paymentReference: 'ignored for cash' }));
    m = await membershipOf(membershipId);
    assert.deepEqual([m.paymentMethod, m.paymentReference], ['cash', null], 'cash keeps no reference');
    await fails(update({ paymentMethod: 'online', paymentReference: null }), 400, /transaction ID/);
    await fails(update({ paymentMethod: 'barter' }), 400, /Payment method/);
    await fails(update({ paymentMethod: 'cheque', paymentReference: 'x'.repeat(101) }), 400, /at most 100/);
    await must(update({ paymentMethod: 'online', paymentReference: 'pay_TEST_ABC123' }));
    assert.equal((await membershipOf(membershipId)).paymentMethod, 'online');
    await must(update({ planName: 'Method plan 2' }));
    assert.equal((await membershipOf(membershipId)).paymentReference, 'pay_TEST_ABC123', 'other edits keep the payment');
    await must(update({ paymentStatus: 'unpaid' }));
    m = await membershipOf(membershipId);
    assert.deepEqual([m.paymentStatus, m.paymentMethod, m.paymentReference], ['unpaid', null, null]);
    await must(update({ paymentStatus: 'paid', paymentMethod: 'card', paymentReference: 'CARD-1' }));
    await must(call('memberships', 'PUT', admin, { body: { membershipId, action: 'renew', months: 1 } }));
    m = await membershipOf(membershipId);
    assert.deepEqual([m.paymentStatus, m.paymentMethod, m.paymentReference], ['unpaid', null, null], 'a renewal starts unpaid');
    const unpaid = await must(call('memberships', 'POST', admin, { body: { studentId: S.Riya, planName: 'Unpaid plan', amount: 100, durationMonths: 1, paymentMethod: 'upi', paymentReference: 'X' } }));
    assert.equal((await membershipOf(unpaid.membershipId)).paymentMethod, null, 'no method without payment');
    const env = process.env as Record<string, string | undefined>; const was = env.NODE_ENV;
    env.NODE_ENV = 'production';
    try {
        await fails(update({ paymentStatus: 'paid', paymentMethod: 'online', paymentReference: 'pay_TEST_XYZ' }), 400, /Test payments/);
        await fails(call('memberships', 'POST', admin, { body: { studentId: S.Riya, planName: 'Prod', amount: 5, durationMonths: 1, paymentStatus: 'paid', paymentMethod: 'online', paymentReference: 'pay_TEST_1' } }), 400, /Test payments/);
    } finally { env.NODE_ENV = was; }
});

test('tournament: fixtures inside its dates, corrected results, winner, cancellation', async () => {
    const { teamId } = await must(call('teams', 'POST', admin, { body: { name: 'Cup Team' } }));
    const cup = (await must(call('events', 'POST', admin, { body: { kind: 'tournament', title: 'City Cup', eventDate: day(0), endDate: day(3) } }))).eventId;
    const fixture = (b: Json) => call('events', 'POST', admin, { body: { kind: 'match', title: 'Semi final', teamId, opponent: 'Hawks', eventDate: day(0), tournamentId: cup, ...b } });
    await fails(fixture({ eventDate: day(4) }), 400, /during the tournament/);
    await fails(fixture({ tournamentId: randomUUID() }), 404, /Tournament/);
    await fails(call('events', 'POST', admin, { body: { kind: 'tournament', title: 'Nested', eventDate: day(1), tournamentId: cup } }), 400, /Only a match/);
    const semi = (await must(fixture({}))).eventId, final = (await must(fixture({ title: 'Final', eventDate: day(3) }))).eventId;
    // Editing a match without mentioning the tournament keeps it a fixture
    await must(call('events', 'PUT', admin, { body: { eventId: semi, title: 'Semi final 1', teamId, opponent: 'Hawks', eventDate: day(0) } }));
    assert.deepEqual((await eventOf(cup, 'tournament')).fixtures.map((f: Json) => f.title), ['Semi final 1', 'Final']);
    assert.equal((await eventOf(semi, 'match')).tournamentTitle, 'City Cup');
    await fails(call('events', 'PUT', admin, { body: { eventId: cup, title: 'City Cup', eventDate: day(0), endDate: day(1) } }), 400, /outside these dates/);

    // A wrong score can be corrected by a manager, not by a coach, and only when asked for explicitly
    const score = (u: User, b: Json) => call('events', 'PUT', u, { body: { eventId: semi, action: 'complete', ...b } });
    await must(score(instructor, { ourScore: '1', opponentScore: '2' }));
    await fails(score(admin, { ourScore: '3', opponentScore: '2' }), 400, /already completed/);
    await fails(score(instructor, { ourScore: '3', opponentScore: '2', correct: true }), 403);
    await must(score(admin, { ourScore: '3', opponentScore: '2', correct: true }));
    assert.deepEqual([(await eventOf(semi, 'match')).result, (await eventOf(cup, 'tournament')).fixtures[0].result], ['won', 'won']);
    assert.deepEqual((await must(call('teams', 'GET', admin))).filter((t: Json) => t.teamId === teamId).map((t: Json) => [t.played, t.won, t.lost]), [[1, 1, 0]]);

    await fails(call('events', 'PUT', admin, { body: { eventId: cup, action: 'complete', winner: 'Cup Team' } }), 400, /last day/);
    await query(`UPDATE activities.events SET event_date = event_date - 3, end_date = end_date - 3 WHERE event_id = $1 OR tournament_id = $1`, [cup]);
    await must(call('events', 'PUT', admin, { body: { eventId: cup, action: 'complete', winner: 'Cup Team', results: [] } }));
    assert.equal((await eventOf(cup, 'tournament')).winner, 'Cup Team');
    await fails(fixture({}), 400, /already completed/);

    const wet = (await must(call('events', 'POST', admin, { body: { kind: 'tournament', title: 'Rain Cup', eventDate: day(2), endDate: day(3) } }))).eventId;
    const lost = (await must(fixture({ tournamentId: wet, eventDate: day(2), title: 'Opening' }))).eventId;
    await must(call('events', 'PUT', admin, { body: { eventId: wet, action: 'cancel', reason: 'Rain' } }));
    await fails(call('teams', 'PUT', admin, { body: { teamId, name: '' } }), 400);
    assert.deepEqual([(await eventOf(lost, 'match')).status, (await eventOf(final, 'match')).status], ['cancelled', 'scheduled']);
});

test('a player who leaves the academy does not block the roster or entry list, and can be removed', async () => {
    const { teamId } = await must(call('teams', 'POST', admin, { body: { name: 'Leavers' } }));
    const cup = (await must(call('events', 'POST', admin, { body: { kind: 'tournament', title: 'Leaver Cup', eventDate: day(2) } }))).eventId;
    const left = await athlete('Lefty', north);
    const roster = (ids: string[]) => call('teams', 'PUT', admin, { body: { teamId, action: 'members', members: ids.map(studentId => ({ studentId })) } });
    const entries = (ids: string[]) => call('events', 'PUT', admin, { body: { eventId: cup, action: 'participants', participants: ids.map(studentId => ({ studentId })) } });
    await must(roster([left])); await must(entries([left]));
    await query(`UPDATE academics.students SET status = 'withdrawn' WHERE student_id = $1`, [left]);
    await must(roster([left, S.Virat])); await must(entries([left, S.Virat]));
    await must(roster([S.Virat])); await must(entries([S.Virat]));
    await fails(roster([S.Virat, left]), 400, /withdrawn/); await fails(entries([S.Virat, left]), 400, /withdrawn/);
});

test('saving without a branch keeps the branch of an event, facility or item', async () => {
    const event = (await must(call('events', 'POST', admin, { body: { kind: 'tournament', title: 'South Cup', eventDate: day(2), branchId: south } }))).eventId;
    const facility = (await must(call('facilities', 'POST', admin, { body: { name: 'South Court', facilityType: 'Court', branchId: south } }))).facilityId;
    const item = (await must(call('inventory', 'POST', admin, { body: { kind: 'equipment', name: 'South Ball', totalQuantity: 3, branchId: south } }))).itemId;
    await must(call('events', 'PUT', admin, { body: { eventId: event, title: 'South Cup 2', eventDate: day(2) } }));
    await must(call('facilities', 'PUT', admin, { body: { facilityId: facility, name: 'South Court 2', facilityType: 'Court' } }));
    await must(call('inventory', 'PUT', admin, { body: { itemId: item, name: 'South Ball 2', totalQuantity: 3 } }));
    const rows = await query<{ b: string }>(`SELECT branch_id::text b FROM activities.events WHERE event_id = $1 UNION ALL SELECT branch_id::text FROM activities.facilities WHERE facility_id = $2
        UNION ALL SELECT branch_id::text FROM activities.inventory_items WHERE item_id = $3`, [event, facility, item]);
    assert.deepEqual(rows.map(r => r.b), [south, south, south]);
});

test('equipment: issued to a coach, returned in parts, damaged and lost written off, with history', async () => {
    const item = (await must(call('inventory', 'POST', admin, { body: { kind: 'equipment', name: 'Cone', totalQuantity: 10 } }))).itemId;
    const issue = (b: Json) => call('inventory', 'POST', admin, { body: { action: 'issue', itemId: item, ...b } });
    const close = (issueId: string, action: string, quantity?: Json) => call('inventory', 'PUT', admin, { body: { action, issueId, quantity } });
    await fails(issue({ studentId: S.Virat, staffUserId: instructor.id }), 400, /receives/);
    await fails(issue({ staffUserId: outsider.id }), 400, /staff member/);
    const { issueId } = await must(issue({ staffUserId: instructor.id, quantity: 6 }));
    let it = await itemOf(item);
    assert.deepEqual([it.issues[0].studentName, it.issues[0].studentId, it.availableQuantity], [`Instructor 2`, null, 4]);
    await fails(close(issueId, 'return', 7), 400, /1–6/);
    await fails(close(issueId, 'return', 1.5), 400, /whole number/);
    await must(close(issueId, 'return', 3)); await must(close(issueId, 'damaged', 1)); await must(close(issueId, 'lost'));
    it = await itemOf(item);
    assert.deepEqual([it.totalQuantity, it.issuedQuantity, it.availableQuantity, it.lostQuantity, it.damagedQuantity], [7, 0, 7, 2, 1]);
    assert.deepEqual(it.history.map((h: Json) => [h.status, h.quantity]).sort(), [['damaged', 1], ['lost', 2], ['returned', 3]]);
    // An item can only go to staff of its own branch
    const southItem = (await must(call('inventory', 'POST', admin, { body: { kind: 'equipment', name: 'South Cone', totalQuantity: 2, branchId: south } }))).itemId;
    const northCoach = await user('Instructor', north);
    await fails(call('inventory', 'POST', admin, { body: { action: 'issue', itemId: southItem, staffUserId: northCoach.id } }), 400, /this item's branch/);
    await must(call('inventory', 'POST', admin, { body: { action: 'issue', itemId: southItem, staffUserId: southManager.id, dueOn: day(1) } }));
    await query(`UPDATE activities.inventory_issues SET issued_on = issued_on - 9, due_on = $2 WHERE item_id = $1`, [southItem, day(-2)]);
    const summary = await callFn<Json>('activities.fn_activity_summary', tenantId, null);
    assert.ok(summary.inventory.overdueList.some((o: Json) => o.item === 'South Cone' && /BranchManager/.test(o.studentName)));
});

// ------------------------------------------------------------------ QA round S6
test('renewal: new price, the old period in the audit log, and nobody who has left (S6-06, 09, 10)', async () => {
    const left = await athlete('Quitter', north);
    const { membershipId } = await must(call('memberships', 'POST', admin, { body: { studentId: left, planName: 'Quarter', amount: 700, durationMonths: 1 } }));
    const active = async () => (await callFn<Json>('activities.fn_activity_summary', tenantId, null)).memberships.active;
    await fails(call('memberships', 'PUT', admin, { body: { membershipId, action: 'renew', months: 3, amount: -5 } }), 400, /Amount/);
    await must(call('memberships', 'PUT', admin, { body: { membershipId, action: 'renew', months: 3, amount: 2000 } }));
    assert.equal(Number((await membershipOf(membershipId)).amount), 2000);
    const [log] = await query<{ details: Json }>(`SELECT details FROM audit.compliance_logs WHERE action = 'membership.renew' AND entity_id = $1`, [membershipId]);
    assert.deepEqual([log.details.before.amount, log.details.before.startDate], [700, day(0)]);
    const before = await active();
    await query(`UPDATE academics.students SET status = 'withdrawn' WHERE student_id = $1`, [left]);
    assert.equal(await active(), before - 1);
    assert.equal((await membershipOf(membershipId)).studentStatus, 'withdrawn');
    await fails(call('memberships', 'PUT', admin, { body: { membershipId, action: 'renew', months: 1 } }), 400, /withdrawn/);
});

test('a student training in two branches is visible to both managers (S6-07)', async () => {
    const both = await athlete('Bridge', north);
    const [b] = await query<{ batch_id: string }>(`SELECT batch_id FROM academics.batches WHERE tenant_id = $1 AND branch_id = $2 LIMIT 1`, [tenantId, south]);
    await query(`INSERT INTO academics.enrollments (tenant_id, student_id, batch_id, status) VALUES ($1, $2, $3, 'confirmed')`, [tenantId, both, b.batch_id]);
    const m = await must(call('memberships', 'POST', southManager, { body: { studentId: both, planName: 'Two sites', durationMonths: 1 } }));
    const a = await must(call('assessments', 'POST', southManager, { body: { kind: 'skill', studentId: both, title: 'Two sites', scores: [{ skill: 'Speed', score: 7 }] } }));
    assert.ok((await must(call('memberships', 'GET', southManager))).some((x: Json) => x.membershipId === m.membershipId));
    assert.ok((await must(call('assessments', 'GET', southManager))).some((x: Json) => x.assessmentId === a.assessmentId));
    assert.ok(!(await must(call('memberships', 'GET', southManager))).some((x: Json) => x.studentName.startsWith('Virat')));
});

test('two branches may use the same name; one branch, or the whole academy, may not repeat it (S6-15)', async () => {
    const add = (path: string, body: Json) => call(path, 'POST', admin, { body });
    for (const [path, body] of [['teams', { name: 'Twins' }], ['facilities', { name: 'Twins', facilityType: 'Court' }], ['inventory', { kind: 'equipment', name: 'Twins', totalQuantity: 1 }]] as const) {
        await must(add(path, { ...body, branchId: north })); await must(add(path, { ...body, branchId: south }));
        await fails(add(path, { ...body, branchId: south, name: 'TWINS' }), 409); await fails(add(path, body), 409);
    }
});

test('a team moves with its upcoming matches and keeps its name in past results (S6-18, 23)', async () => {
    const { teamId } = await must(call('teams', 'POST', admin, { body: { name: 'Movers', branchId: north } }));
    const next = (await must(call('events', 'POST', admin, { body: { kind: 'match', title: 'Next', teamId, opponent: 'Hawks', eventDate: day(3) } }))).eventId;
    const past = (await must(call('events', 'POST', admin, { body: { kind: 'match', title: 'Past', teamId, opponent: 'Hawks', eventDate: day(0) } }))).eventId;
    await must(call('events', 'PUT', admin, { body: { eventId: past, action: 'complete', ourScore: '1', opponentScore: '0' } }));
    await must(call('teams', 'PUT', admin, { body: { teamId, name: 'Movers', branchId: south } }));
    assert.deepEqual([(await eventOf(next, 'match')).branchId, (await eventOf(past, 'match')).branchId], [south, north]);
    await must(call('events', 'DELETE', admin, { search: `?eventId=${next}` }));
    await must(call('teams', 'DELETE', admin, { search: `?teamId=${teamId}` }));
    assert.equal((await eventOf(past, 'match')).teamName, 'Movers');
});

test('results wait for kick-off and entries close when an event has started (S6-13, 21)', async () => {
    const { teamId } = await must(call('teams', 'POST', admin, { body: { name: 'Timers' } }));
    const [{ late }] = await query<{ late: boolean }>(`SELECT activities.local_now($1)::time > '23:55' AS late`, [tenantId]);
    const match = (await must(call('events', 'POST', admin, { body: { kind: 'match', title: 'Late', teamId, opponent: 'Hawks', eventDate: day(0), startTime: '23:59' } }))).eventId;
    if (!late) await fails(call('events', 'PUT', admin, { body: { eventId: match, action: 'complete', ourScore: '1', opponentScore: '0' } }), 400, /not started/);
    const cup = (await must(call('events', 'POST', admin, { body: { kind: 'tournament', title: 'Gone Cup', eventDate: day(0) } }))).eventId;
    await fails(call('events', 'POST', admin, { body: { kind: 'tournament', title: 'gone cup', eventDate: day(0) } }), 409, /already scheduled/);
    await query(`UPDATE activities.events SET event_date = event_date - 1 WHERE event_id = $1`, [cup]);
    await fails(call('events', 'PUT', admin, { body: { eventId: cup, action: 'participants', participants: [{ studentId: S.Virat }] } }), 400, /closed/);
});

test('bookings: ended sessions are refused, facilities keep fitting their bookings, academy-wide is read-only for branch staff (S6-04, 12, 19)', async () => {
    const [b] = await query<{ batch_id: string }>(`SELECT batch_id FROM academics.batches WHERE tenant_id = $1 AND branch_id = $2 AND name = 'B-Virat'`, [tenantId, north]);
    const hall = (await must(call('facilities', 'POST', admin, { body: { name: 'Hall 9', facilityType: 'Hall', capacity: 5, branchId: north } }))).facilityId;
    const book = (extra: Json) => call('facilities', 'POST', admin, { body: { action: 'book', facilityId: hall, bookingDate: day(1), startTime: '10:00', endTime: '11:00', batchId: b.batch_id, ...extra } });
    await query(`UPDATE academics.batches SET status = 'cancelled' WHERE batch_id = $1`, [b.batch_id]);
    await fails(book({}), 400, /ended or was cancelled/);
    await query(`UPDATE academics.batches SET status = 'active' WHERE batch_id = $1`, [b.batch_id]);
    await must(book({}));
    await fails(call('facilities', 'PUT', admin, { body: { facilityId: hall, name: 'Hall 9', facilityType: 'Hall', capacity: 5, branchId: south } }), 400, /another branch/);
    const list = await must(call('facilities', 'GET', southManager));
    assert.ok(list.length > 0 && list.every((f: Json) => f.canEdit === (f.branchId === south)));
});

test('assessments: duplicates, decimals and corrections after the student has left (S6-29, 30, 31)', async () => {
    const left = await athlete('Alum', north);
    const save = (b: Json, method = 'POST') => call('assessments', method, admin, { body: { kind: 'skill', studentId: left, title: 'Review', scores: [{ skill: 'Speed', score: 7 }], ...b } });
    const { assessmentId } = await must(save({}));
    await fails(save({ title: 'review' }), 409, /already recorded/);
    await fails(save({ title: 'R2', scores: [{ skill: 'Speed', score: 7.55 }] }), 400, /one decimal/);
    await fails(save({ title: 'R3', remarks: 'x'.repeat(501) }), 400, /500/);
    await query(`UPDATE academics.students SET status = 'withdrawn' WHERE student_id = $1`, [left]);
    await must(save({ assessmentId, scores: [{ skill: 'Speed', score: 8 }] }, 'PUT'));
    await fails(save({ title: 'R4' }), 400, /withdrawn/);
});

test('malformed requests get a clear 400 (S6-25, 26)', async () => {
    for (const p of ['memberships', 'teams', 'events', 'facilities', 'assessments', 'inventory']) for (const method of ['POST', 'PUT']) await fails(call(p, method, admin, { body: null }), 400, /JSON object/);
    const { teamId } = await must(call('teams', 'POST', admin, { body: { name: 'Strict' } }));
    await fails(call('teams', 'PUT', admin, { body: { teamId, action: 'members', members: [null] } }), 400, /valid student/);
    await fails(call('teams', 'PUT', admin, { body: { teamId, action: 'members', members: [{ studentId: S.Virat, isCaptain: 'abc' }] } }), 400, /true or false/);
    await fails(call('teams', 'GET', admin, { search: '?action=coaches&branchId=abc' }), 400, /valid id/);
    await fails(call('memberships', 'POST', southManager, { body: { studentId: 'abc', planName: 'Bad', durationMonths: 1 } }), 400, /valid id/);
    await fails(call('events', 'POST', admin, { body: { kind: 'tournament', title: 'Long one', eventDate: day(1), opponent: 'x'.repeat(200) } }), 400, /Opponent/);
});

test('parents hear when a match is moved or cancelled (S6-05)', async () => {
    const child = await athlete('Heard', north);
    const parent = await user('Guardian');
    const g = await callFn<{ guardianId: string }>('academics.fn_guardian_create', tenantId, 'Pa', 'Heard', 'Father', '9812345678', 'pa.heard@t.test', [child], admin.id);
    await query(`UPDATE academics.guardians SET user_id = $2 WHERE guardian_id = $1`, [g.guardianId, parent.id]);
    const { teamId } = await must(call('teams', 'POST', admin, { body: { name: 'Heard XI' } }));
    await must(call('teams', 'PUT', admin, { body: { teamId, action: 'members', members: [{ studentId: child }] } }));
    const base = { kind: 'match', title: 'Heard match', teamId, opponent: 'Hawks' };
    const { eventId } = await must(call('events', 'POST', admin, { body: { ...base, eventDate: day(2) } }));
    await must(call('events', 'PUT', admin, { body: { eventId, ...base, eventDate: day(2), notes: 'bring water' } }));
    await must(call('events', 'PUT', admin, { body: { eventId, ...base, eventDate: day(4) } }));
    await must(call('events', 'PUT', admin, { body: { eventId, action: 'cancel', reason: 'Rain' } }));
    const rows = await query<{ event_type: string }>(`SELECT event_type FROM engagement.notifications WHERE tenant_id = $1 AND event_type LIKE 'event.%.parent' AND entity_id::text = $2 ORDER BY created_at`, [tenantId, eventId]);
    assert.deepEqual(rows.map(r => r.event_type), ['event.scheduled.parent', 'event.moved.parent', 'event.cancelled.parent']);
});

// ------------------------------------------------------------------ QA round S6, retest
test('a tournament with fixtures: postponed together, families told, deleted with its fixtures, results kept safe (S6-38…46)', async () => {
    const child = await athlete('Fixture', north), parent = await user('Guardian');
    const g = await callFn<{ guardianId: string }>('academics.fn_guardian_create', tenantId, 'Ma', 'Fixture', 'Mother', '9812345679', 'ma.fixture@t.test', [child], admin.id);
    await query(`UPDATE academics.guardians SET user_id = $2 WHERE guardian_id = $1`, [g.guardianId, parent.id]);
    const { teamId } = await must(call('teams', 'POST', admin, { body: { name: 'Movable XI' } }));
    await must(call('teams', 'PUT', admin, { body: { teamId, action: 'members', members: [{ studentId: child }] } }));
    const cupBody = { kind: 'tournament', title: 'Movable Cup', eventDate: day(5), endDate: day(7) };
    const cup = (await must(call('events', 'POST', admin, { body: cupBody }))).eventId;
    const match = (await must(call('events', 'POST', admin, { body: { kind: 'match', title: 'Opener', teamId, opponent: 'Hawks', eventDate: day(6), tournamentId: cup } }))).eventId;
    const dateOf = async () => (await eventOf(match, 'match')).eventDate;
    await must(call('events', 'PUT', admin, { body: { eventId: cup, ...cupBody, eventDate: day(4) } }));
    assert.equal(await dateOf(), day(6), 'a fixture that still fits stays');
    await must(call('events', 'PUT', admin, { body: { eventId: cup, ...cupBody, eventDate: day(14), endDate: day(17) } }));
    assert.equal(await dateOf(), day(16));
    await must(call('events', 'DELETE', admin, { search: `?eventId=${cup}` }));
    assert.equal((await eventOf(match, 'match')).status, 'cancelled');
    const seen = await query<{ event_type: string }>(`SELECT DISTINCT event_type FROM engagement.notifications WHERE tenant_id = $1 AND entity_id::text = ANY($2::text[]) AND event_type LIKE 'event.%.parent' ORDER BY 1`, [tenantId, [cup, match]]);
    assert.deepEqual(seen.map(r => r.event_type), ['event.moved.parent', 'event.removed.parent', 'event.scheduled.parent']);

    const today = (await must(call('events', 'POST', admin, { body: { ...cupBody, title: 'Today Cup', eventDate: day(0), endDate: null } }))).eventId;
    const finish = (u: User, b: Json) => call('events', 'PUT', u, { body: { eventId: today, action: 'complete', ...b } });
    await must(finish(instructor, { winner: 'Hawks' }));
    for (const correct of ['true', ' TRUE ', true]) await fails(finish(instructor, { correct, winner: 'X' }), 403);
    await must(finish(admin, { correct: true, results: [] }));
    assert.equal((await eventOf(today, 'tournament')).winner, 'Hawks', 'a correction that does not mention the winner keeps it');
    await must(finish(admin, { correct: true, winner: 'Eagles' }));
    const [log] = await query<{ details: Json }>(`SELECT details FROM audit.compliance_logs WHERE action = 'event.result_corrected' AND entity_id = $1 ORDER BY created_at DESC LIMIT 1`, [today]);
    assert.deepEqual([log.details.winner, log.details.before.winner], ['Eagles', 'Hawks']);
});

test('an unpaid period is kept in the notes when renewed; long names and text fields get a 400 (S6-29, 43, 44)', async () => {
    const { membershipId } = await must(call('memberships', 'POST', admin, { body: { studentId: S.Kabir, planName: 'Owing', amount: 500, durationMonths: 1 } }));
    await must(call('memberships', 'PUT', admin, { body: { membershipId, action: 'renew', months: 1, amount: 700 } }));
    assert.match((await membershipOf(membershipId)).notes, new RegExp(`Unpaid at renewal: 500 for ${day(0)} to`));
    await must(call('memberships', 'PUT', admin, { body: { membershipId, action: 'update', paymentStatus: 'paid', notes: '' } }));
    await must(call('memberships', 'PUT', admin, { body: { membershipId, action: 'renew', months: 1 } }));
    assert.equal((await membershipOf(membershipId)).notes, null);
    await fails(call('memberships', 'PUT', admin, { body: { membershipId, action: 'update', planName: 'x'.repeat(200) } }), 400, /Plan name/);
    await fails(call('events', 'POST', admin, { body: { kind: 'tournament', title: { a: 1 }, eventDate: day(1) } }), 400, /must be text/);
});

test('fields left out of a facility or item keep their value (S6-27)', async () => {
    const f = (await must(call('facilities', 'POST', admin, { body: { name: 'Keeper Hall', facilityType: 'Hall', capacity: 12, hourlyRate: '99.50', openTime: '08:00' } }))).facilityId;
    await must(call('facilities', 'PUT', admin, { body: { facilityId: f, name: 'Keeper Hall 2' } }));
    const row = (await must(call('facilities', 'GET', admin))).find((x: Json) => x.facilityId === f);
    assert.deepEqual([row.name, row.facilityType, row.capacity, Number(row.hourlyRate), row.openTime.slice(0, 5)], ['Keeper Hall 2', 'Hall', 12, 99.5, '08:00']);
    const i = (await must(call('inventory', 'POST', admin, { body: { kind: 'equipment', name: 'Keeper Pad', category: 'Cricket', totalQuantity: 3, unitCost: '10.5', condition: 'fair' } }))).itemId;
    await must(call('inventory', 'PUT', admin, { body: { itemId: i, totalQuantity: 4 } }));
    const it = await itemOf(i);
    assert.deepEqual([it.name, it.category, it.totalQuantity, Number(it.unitCost), it.condition], ['Keeper Pad', 'Cricket', 4, 10.5, 'fair']);
});

test('an event of one branch takes only that branch\'s athletes; academy-wide events take everyone', async () => {
    const southKid = await athlete('Southy', south, tenantId);
    const northKid = await athlete('Northy', north);
    const enter = (eventId: string, ids: string[]) => call('events', 'PUT', admin, { body: { eventId, action: 'participants', participants: ids.map(studentId => ({ studentId })) } });
    const northCup = (await must(call('events', 'POST', admin, { body: { kind: 'tournament', title: 'North Only Cup', eventDate: day(3), branchId: north } }))).eventId;
    const r = await enter(northCup, [northKid, southKid]);
    assert.equal(r.status, 400);
    assert.match(r.detail, /Only athletes of .* can be entered\. Not in this branch: Southy Player/);
    await must(enter(northCup, [northKid]));
    // Someone entered before the rule (here: put in directly) may stay when the list is saved again
    await query(`INSERT INTO activities.event_participants (event_id, student_id) VALUES ($1, $2)`, [northCup, southKid]);
    await must(enter(northCup, [northKid, southKid]));
    const openCup = (await must(call('events', 'POST', admin, { body: { kind: 'tournament', title: 'Open Cup', eventDate: day(3) } }))).eventId;
    await must(enter(openCup, [northKid, southKid]));
});
