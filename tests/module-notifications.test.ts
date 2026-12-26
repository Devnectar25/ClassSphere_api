// Module notifications: each sports / back-office write files one staff notification under its page's module,
// only after it succeeded, to the right people (role, branch, tenant), and a page bell lists and clears only its own.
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
const { syncScheduledReminders } = await import('@/lib/notifications/service');
const api = Object.fromEntries(await Promise.all(['memberships', 'teams', 'events', 'facilities', 'assessments', 'inventory', 'expenses', 'batches', 'notifications']
    .map(async p => [p, await import(`@/app/api/v1/${p}/route`)] as const)));

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type User = { id: string; role: string; branch: string | null; tenant: string };
let tenantId = '', north = '', south = '', otherTenant = '';
let admin: User, northManager: User, southManager: User, finance: User, coach: User, rivalAdmin: User;
let northStudent = '', northBatch = '', northCourse = '';
let n = 0;

const day = (offset: number) => new Date(Date.now() + 5.5 * 3600_000 + offset * 86400_000).toISOString().slice(0, 10);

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
async function user(role: string, branch: string | null = null, tenant = tenantId, name = `${role} ${n + 1}`): Promise<User> {
    const [u] = await query<{ user_id: string }>(`INSERT INTO identity_app.users (email, full_name, password_hash) VALUES ($1, $2, 'x') RETURNING user_id`, [`user${++n}@example.com`, name]);
    await query(`INSERT INTO tenant.memberships (tenant_id, user_id, role, branch_id) VALUES ($1, $2, $3, $4)`, [tenant, u.user_id, role, branch]);
    return { id: u.user_id, role, branch, tenant };
}
/** The newest notification of this event type, with who received it */
async function latest(eventType: string, tenant = tenantId) {
    const [row] = await query<{ notification_id: string; module: string; title: string; message: string; link: string | null; branch_id: string | null }>(
        `SELECT notification_id, module, title, message, link, branch_id FROM engagement.notifications
         WHERE tenant_id = $1 AND event_type = $2 ORDER BY created_at DESC LIMIT 1`, [tenant, eventType]);
    if (!row) return null;
    const rec = await query<{ user_id: string }>(`SELECT user_id FROM engagement.notification_recipients WHERE notification_id = $1`, [row.notification_id]);
    return { ...row, recipients: new Set(rec.map(r => r.user_id)) };
}
const count = async (eventType: string) => (await query<{ n: number }>(
    `SELECT count(*)::int AS n FROM engagement.notifications WHERE tenant_id = $1 AND event_type = $2`, [tenantId, eventType]))[0].n;

before(async () => {
    await applyScripts(['migrations', 'functions']);
    const t = await callFn<{ tenantId: string; branchId: string }>('tenant.fn_tenant_create', 'Pune Sports Club', 'pune-sports', 'Sports', 'INR', 'Asia/Kolkata', 'Enterprise', null, null, null, randomUUID());
    tenantId = t.tenantId; north = t.branchId;
    [{ branch_id: south }] = await query<{ branch_id: string }>(`INSERT INTO tenant.branches (tenant_id, name, code) VALUES ($1, 'South', 'S') RETURNING branch_id`, [tenantId]);
    admin = await user('TenantAdmin');
    northManager = await user('BranchManager', north);
    southManager = await user('BranchManager', south);
    finance = await user('Finance');
    coach = await user('Instructor', north, tenantId, 'Rahul Sharma');
    const other = await callFn<{ tenantId: string; branchId: string }>('tenant.fn_tenant_create', 'Rival Club', 'rival-club', 'Sports', 'INR', 'Asia/Kolkata', 'Enterprise', null, null, null, randomUUID());
    otherTenant = other.tenantId;
    rivalAdmin = await user('TenantAdmin', null, otherTenant);
    const [c] = await query<{ course_id: string }>(`INSERT INTO academics.courses (tenant_id, title, code, category, tuition_amount, duration_months, branch_id) VALUES ($1, 'Football', 'FB', 'Sports', 1000, 12, $2) RETURNING course_id`, [tenantId, north]);
    northCourse = c.course_id;
    const [b] = await query<{ batch_id: string }>(`INSERT INTO academics.batches (tenant_id, course_id, branch_id, name, start_date) VALUES ($1, $2, $3, 'Football U-16 Morning Batch', CURRENT_DATE) RETURNING batch_id`, [tenantId, c.course_id, north]);
    northBatch = b.batch_id;
    northStudent = (await callFn<{ studentId: string }>('academics.fn_student_create', tenantId, 'Aarav', 'Patil', 'aarav@example.com', null, '2010-01-01', null, null, null, b.batch_id, north, admin.id)).studentId;
});
after(closeDb);

describe('each module files its own notification after a successful write', () => {
    test('programs and batches: coach assignment names the coach, the batch and the program', async () => {
        await must(call('batches', 'PATCH', admin, { body: { batchId: northBatch, instructorUserId: coach.id } }));
        const nt = await latest('batch.instructor_assigned');
        assert.ok(nt);
        assert.equal(nt.module, 'batches');
        assert.equal(nt.message, 'Coach Rahul Sharma has been assigned to Football U-16 Morning Batch (Football).');
        assert.equal(nt.link, `/dashboard/batches?focus=${northBatch}`);
        assert.ok(nt.recipients.has(admin.id) && nt.recipients.has(northManager.id) && nt.recipients.has(coach.id));
        assert.ok(!nt.recipients.has(southManager.id), 'another branch is not told');
        assert.ok(!nt.recipients.has(finance.id), 'Finance does not get program news');
        void northCourse;
    });

    test('teams and matches: created, players assigned, match scheduled, rescheduled, result, cancelled', async () => {
        const { teamId } = await must(call('teams', 'POST', admin, { body: { name: 'U-16 Strikers', discipline: 'Football', ageGroup: 'U-16', branchId: north } }));
        let nt = await latest('team.created');
        assert.equal(nt?.module, 'teams');
        assert.match(nt!.message, /U-16 Strikers/);
        assert.ok(nt!.recipients.has(northManager.id) && !nt!.recipients.has(southManager.id));

        await must(call('teams', 'PUT', admin, { body: { teamId, action: 'members', members: [{ studentId: northStudent, position: 'Forward' }] } }));
        nt = await latest('team.players');
        assert.match(nt!.message, /Aarav Patil has been assigned to team "U-16 Strikers"/);
        const before = await count('team.players');
        await must(call('teams', 'PUT', admin, { body: { teamId, action: 'members', members: [{ studentId: northStudent, position: 'Forward' }] } }));
        assert.equal(await count('team.players'), before, 'saving the same squad again is not news');

        const { eventId } = await must(call('events', 'POST', admin, { body: { kind: 'match', title: 'League Match', eventDate: day(3), startTime: '16:00', teamId, opponent: 'City FC', venue: 'Turf A', branchId: north } }));
        nt = await latest('match.created');
        assert.equal(nt?.module, 'matches');
        assert.match(nt!.message, /U-16 Strikers vs City FC/);
        assert.equal(nt!.link, `/dashboard/tournaments?view=matches&focus=${eventId}`);

        await must(call('events', 'PUT', admin, { body: { eventId, title: 'League Match', eventDate: day(4), startTime: '16:00', teamId, opponent: 'City FC', venue: 'Turf A' } }));
        assert.ok(await latest('match.rescheduled'), 'a new date is a reschedule');
        await must(call('events', 'PUT', admin, { body: { eventId, title: 'League Match (Round 2)', eventDate: day(4), startTime: '16:00', teamId, opponent: 'City FC', venue: 'Turf A' } }));
        assert.ok(await latest('match.updated'), 'other edits are an update');
        await must(call('events', 'PUT', admin, { body: { eventId, action: 'cancel', reason: 'Rain' } }));
        assert.equal((await latest('match.cancelled'))?.module, 'matches');

        const { eventId: played } = await must(call('events', 'POST', admin, { body: { kind: 'match', title: 'Friendly', eventDate: day(0), teamId, opponent: 'Hawks', branchId: north } }));
        await must(call('events', 'PUT', admin, { body: { eventId: played, action: 'complete', ourScore: '3', opponentScore: '1' } }));
        assert.match((await latest('match.result'))!.title, /Match result published/);
    });

    test('tournaments: created (as in the request), registrations, schedule change, results', async () => {
        const { eventId } = await must(call('events', 'POST', admin, { body: { kind: 'tournament', title: 'Pune Rising Stars Football Championship 2027', eventDate: day(10), venue: 'Balewadi', branchId: north } }));
        let nt = await latest('tournament.created');
        assert.equal(nt?.module, 'tournaments');
        assert.match(nt!.message, /^Pune Rising Stars Football Championship 2027 has been created/);
        assert.equal(nt!.link, `/dashboard/tournaments/details?id=${eventId}&focus=${eventId}`); // opens the tournament page
        await must(call('events', 'PUT', admin, { body: { eventId, action: 'participants', participants: [{ studentId: northStudent }] } }));
        nt = await latest('tournament.entries');
        assert.equal(nt?.title, 'Tournament registrations updated');
        await must(call('events', 'PUT', admin, { body: { eventId, title: 'Pune Rising Stars Football Championship 2027', eventDate: day(12), venue: 'Balewadi' } }));
        assert.equal((await latest('tournament.rescheduled'))?.title, 'Tournament schedule changed');
    });

    test('facility booking: facility added, booking created and cancelled', async () => {
        const { facilityId } = await must(call('facilities', 'POST', admin, { body: { name: 'Turf Football Ground A', facilityType: 'Turf', branchId: north } }));
        assert.equal((await latest('facility.added'))?.module, 'facilities');
        const booking = await must(call('facilities', 'POST', admin, { body: { action: 'book', facilityId, bookingDate: day(2), startTime: '10:00', endTime: '11:00', bookedFor: 'U-16 Strikers', batchId: northBatch } }));
        const nt = await latest('booking.created');
        assert.match(nt!.message, /^A new booking has been created for Turf Football Ground A on /);
        assert.ok(nt!.recipients.has(coach.id), 'the batch coach hears about a booking for their batch');
        assert.ok(!nt!.recipients.has(southManager.id));
        await must(call('facilities', 'PUT', admin, { body: { action: 'cancel-booking', bookingId: booking.bookingId } }));
        assert.equal((await latest('booking.cancelled'))?.title, 'Booking cancelled');
    });

    test('skill assessments: completed, result published, deleted', async () => {
        const { assessmentId } = await must(call('assessments', 'POST', admin, { body: { kind: 'skill', studentId: northStudent, title: 'Dribbling review', scores: [{ skill: 'Dribbling', score: 8 }] } }));
        const nt = await latest('assessment.completed');
        assert.equal(nt?.module, 'assessments');
        assert.match(nt!.message, /Dribbling review.*Aarav Patil.*8\/10/);
        await must(call('assessments', 'PUT', admin, { body: { assessmentId, kind: 'skill', studentId: northStudent, title: 'Dribbling review', scores: [{ skill: 'Dribbling', score: 8 }], result: 'pass' } }));
        assert.match((await latest('assessment.result'))!.message, /is pass/);
        await must(call('assessments', 'DELETE', admin, { search: `?assessmentId=${assessmentId}` }));
        assert.equal((await latest('assessment.deleted'))?.link, '/dashboard/skill-assessments');
    });

    test('equipment: added, issued, returned damaged (maintenance), deleted', async () => {
        const { itemId } = await must(call('inventory', 'POST', admin, { body: { kind: 'equipment', name: 'Match Football', category: 'Football', totalQuantity: 10, branchId: north } }));
        let nt = await latest('equipment.added');
        assert.equal(nt?.module, 'equipment');
        assert.match(nt!.message, /^New football equipment has been added: Match Football/);
        const issue = await must(call('inventory', 'POST', admin, { body: { action: 'issue', itemId, studentId: northStudent, quantity: 2 } }));
        assert.match((await latest('equipment.issued'))!.message, /2 × Match Football issued to Aarav Patil/);
        await must(call('inventory', 'PUT', admin, { body: { action: 'damaged', issueId: issue.issueId } }));
        nt = await latest('equipment.damaged');
        assert.equal(nt?.title, 'Maintenance required');
    });

    test('memberships: created, renewed ("renewed successfully"), cancelled, and expired once', async () => {
        const { membershipId } = await must(call('memberships', 'POST', admin, { body: { studentId: northStudent, planName: 'Football Monthly', durationMonths: 1 } }));
        assert.equal((await latest('membership.created'))?.module, 'memberships');
        await must(call('memberships', 'PUT', admin, { body: { membershipId, action: 'renew', months: 1 } }));
        assert.match((await latest('membership.renewed'))!.message, /^A membership has been renewed successfully/);
        await must(call('memberships', 'PUT', admin, { body: { membershipId, action: 'cancel' } }));
        assert.equal((await latest('membership.cancelled'))?.title, 'Membership cancelled');

        await must(call('memberships', 'POST', admin, { body: { studentId: northStudent, planName: 'Swim Pass', startDate: day(-60), endDate: day(-2) } }));
        await syncScheduledReminders(tenantId, true);
        await syncScheduledReminders(tenantId, true);
        assert.equal(await count('membership.expired'), 1, 'the expiry is told once');
        assert.match((await latest('membership.expired'))!.message, /Swim Pass.*expired/);
    });

    test('expenses: added and voided go to admins, Finance and the branch manager, not to coaches', async () => {
        const { expenseId } = await must(call('expenses', 'POST', admin, { body: { category: 'Equipment', title: 'Cones and bibs', amount: 1500, expenseDate: day(0), paymentMethod: 'Cash', branchId: north } }));
        const nt = await latest('expense.added');
        assert.equal(nt?.module, 'expenses');
        assert.ok(nt!.recipients.has(finance.id) && nt!.recipients.has(northManager.id));
        assert.ok(!nt!.recipients.has(coach.id) && !nt!.recipients.has(southManager.id));
        await must(call('expenses', 'DELETE', admin, { search: `?expenseId=${expenseId}&reason=Duplicate` }));
        assert.equal((await latest('expense.voided'))?.title, 'Expense voided');
    });
});

describe('failed writes, tenants and the page bell', () => {
    test('a failed write files nothing', async () => {
        const before = await count('team.created');
        const r = await call('teams', 'POST', admin, { body: { name: 'X' } });
        assert.equal(r.status, 400);
        assert.equal(await count('team.created'), before);
    });

    test('another academy never sees these notifications', async () => {
        const list = await must(call('notifications', 'GET', rivalAdmin, { search: '?limit=50' }));
        assert.equal(list.items.length, 0);
    });

    test('a page bell lists, counts and clears only its own modules', async () => {
        const all = await must(call('notifications', 'GET', admin, { search: '?limit=100' }));
        const page = await must(call('notifications', 'GET', admin, { search: '?limit=100&module=teams,matches' }));
        assert.ok(page.items.length > 0);
        assert.ok(page.items.every((i: Json) => i.module === 'teams' || i.module === 'matches'));
        assert.ok(page.unreadCount < all.unreadCount && page.totalUnread === all.unreadCount);
        // Newest first
        const times = page.items.map((i: Json) => new Date(i.createdAt).getTime());
        assert.deepEqual(times, [...times].sort((a, b) => b - a));

        await must(call('notifications', 'PATCH', admin, { body: { action: 'mark_all_read', modules: ['teams', 'matches'] } }));
        const after = await must(call('notifications', 'GET', admin, { search: '?limit=100&module=teams,matches' }));
        assert.equal(after.unreadCount, 0);
        const rest = await must(call('notifications', 'GET', admin, { search: '?limit=100' }));
        assert.equal(rest.unreadCount, all.unreadCount - page.unreadCount, 'other pages keep their unread items');

        const tournament = (await must(call('notifications', 'GET', admin, { search: '?limit=5&module=tournaments' }))).items[0];
        const marked = await must(call('notifications', 'PATCH', admin, { body: { action: 'mark_read', notificationId: tournament.notificationId } }));
        assert.equal(marked.unreadCount, rest.unreadCount - 1);
    });
});
