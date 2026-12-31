// Music academy modules (recitals, grade exams, practice log, instrument rental) and the fixes from the music
// Academy Owner QA (2026-12-28, QA BUG-C01 … C20). Real API route handlers on a throw-away in-memory database.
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
const api = Object.fromEntries(await Promise.all(['events', 'assessments', 'inventory', 'teams', 'tournaments', 'memberships', 'portal',
    'practice-logs', 'id-cards', 'tests', 'achievements', 'advisory-bookings', 'absence-requests', 'invoices']
    .map(async p => [p, await import(`@/app/api/v1/${p}/route`)] as const)));

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type User = { id: string; role: string; branch: string | null; tenant: string };
let tenantId = '', main = '', north = '';
let admin: User, finance: User, staff: User, instructor: User, parent: User;
const S: Record<string, string> = {};
let n = 0;

const day = (offset: number) => new Date(Date.now() + 5.5 * 3600_000 + offset * 86400_000).toISOString().slice(0, 10);

async function call(path: string, method: string, u: User, opts: { body?: Json; search?: string; headers?: Record<string, string> } = {}) {
    const token = signToken({ sub: u.id, name: u.role, tid: u.tenant, role: u.role as Json, bid: u.branch, pa: false });
    const res = await api[path][method](new NextRequest(`http://localhost/x${opts.search ?? ''}`, {
        method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(opts.headers ?? {}) },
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
async function user(role: string, branch: string | null = null): Promise<User> {
    const [u] = await query<{ user_id: string }>(`INSERT INTO identity_app.users (email, full_name, password_hash) VALUES ($1, $2, 'x') RETURNING user_id`, [`${role}${++n}@example.com`, `${role} ${n}`]);
    await query(`INSERT INTO tenant.memberships (tenant_id, user_id, role, branch_id) VALUES ($1, $2, $3, $4)`, [tenantId, u.user_id, role, branch]);
    return { id: u.user_id, role, branch, tenant: tenantId };
}
async function learner(name: string, branch: string) {
    const [c] = await query<{ course_id: string }>(`INSERT INTO academics.courses (tenant_id, title, code, category, tuition_amount, duration_months, branch_id) VALUES ($1, $2, $2, 'Music', 4500, 12, $3) RETURNING course_id`, [tenantId, `C-${name}`, branch]);
    const [b] = await query<{ batch_id: string }>(`INSERT INTO academics.batches (tenant_id, course_id, branch_id, name, start_date) VALUES ($1, $2, $3, $4, CURRENT_DATE) RETURNING batch_id`, [tenantId, c.course_id, branch, `B-${name}`]);
    const s = await callFn<{ studentId: string }>('academics.fn_student_create', tenantId, name, 'Learner', `${name.toLowerCase()}${++n}@example.com`, null, '2012-01-01', null, null, null, b.batch_id, branch, admin.id);
    S[name] = s.studentId;
}
const invoicesOf = (studentId: string) => query<{ total_amount: string; status: string; designation: string; idempotency_key: string }>(
    `SELECT total_amount::text, status, designation, idempotency_key FROM billing.invoices WHERE tenant_id = $1 AND student_id = $2 ORDER BY created_at`, [tenantId, studentId]);

before(async () => {
    await applyScripts(['migrations', 'functions']);
    const t = await callFn<{ tenantId: string; branchId: string }>('tenant.fn_tenant_create', 'Harmony Music', `harmony-${randomUUID().slice(0, 6)}`, 'Music', 'INR', 'Asia/Kolkata', 'Enterprise', null, null, null, randomUUID());
    tenantId = t.tenantId; main = t.branchId;
    [{ branch_id: north }] = await query<{ branch_id: string }>(`INSERT INTO tenant.branches (tenant_id, name, code) VALUES ($1, 'North Studio', 'N') RETURNING branch_id`, [tenantId]);
    admin = await user('TenantAdmin');
    finance = await user('Finance');
    staff = await user('Staff', main);
    instructor = await user('Instructor', main);
    await learner('Aarav', main); await learner('Diya', main); await learner('Vivaan', north);
    const g = await callFn<{ guardianId: string }>('academics.fn_guardian_create', tenantId, 'Meera', 'Shah', 'Mother', '+919800000011', 'meera.shah@example.com', [S.Aarav], admin.id);
    const [{ user_id }] = await query<{ user_id: string }>(`INSERT INTO identity_app.users (email, full_name, password_hash) VALUES ('meera.parent@example.com', 'Meera Shah', 'x') RETURNING user_id`);
    await query(`UPDATE academics.guardians SET user_id = $1 WHERE guardian_id = $2`, [user_id, g.guardianId]);
    await query(`INSERT INTO tenant.memberships (tenant_id, user_id, role) VALUES ($1, $2, 'Guardian')`, [tenantId, user_id]);
    parent = { id: user_id, role: 'Guardian', branch: null, tenant: tenantId };
});
after(closeDb);

describe('academy type (QA BUG-C06)', () => {
    test('a music academy works with music records only', async () => {
        await fails(call('teams', 'POST', admin, { body: { name: 'Cricket XI' } }), 403, /academy type/);
        await fails(call('events', 'POST', admin, { body: { kind: 'tournament', title: 'Chess Open', eventDate: day(9) } }), 403, /academy type/);
        await fails(call('inventory', 'POST', admin, { body: { kind: 'costume', name: 'Lehenga', totalQuantity: 1 } }), 403, /academy type/);
        await fails(call('assessments', 'POST', instructor, { body: { kind: 'belt-grading', studentId: S.Aarav, title: 'Yellow belt' } }), 403, /academy type/);
        await fails(call('memberships', 'POST', admin, { body: { studentId: S.Aarav, planName: 'Gym', durationMonths: 1 } }), 403, /academy type/);
        await fails(call('tournaments', 'GET', admin), 403, /academy type/);
        // The staff list the rental form uses stays open
        await must(call('teams', 'GET', admin, { search: '?action=coaches' }));
        // Unknown kinds keep the database's own message
        await fails(call('events', 'POST', admin, { body: { kind: 'party', title: 'Party', eventDate: day(3) } }), 400, /Unknown event type/);
    });
});

describe('recitals', () => {
    test('the entry fee is invoiced to each entrant and voided when they are taken off (QA BUG-C05)', async () => {
        const { eventId } = await must(call('events', 'POST', admin, { body: { kind: 'recital', title: 'Winter Recital', eventDate: day(10), entryFee: 500, branchId: main, notes: 'Bring sheet music' } }));
        await must(call('events', 'PUT', admin, { body: { eventId, action: 'participants', participants: [{ studentId: S.Aarav }, { studentId: S.Diya }] } }));
        const [inv] = await invoicesOf(S.Aarav);
        assert.equal(Number(inv.total_amount), 500);
        assert.equal(inv.designation, 'Performance Entry: Winter Recital');
        assert.equal(inv.status, 'pending');
        // Saving the same list again does not bill twice
        await must(call('events', 'PUT', admin, { body: { eventId, action: 'participants', participants: [{ studentId: S.Aarav }, { studentId: S.Diya }] } }));
        assert.equal((await invoicesOf(S.Aarav)).length, 1);
        await must(call('events', 'PUT', admin, { body: { eventId, action: 'participants', participants: [{ studentId: S.Diya }] } }));
        assert.equal((await invoicesOf(S.Aarav))[0].status, 'void');

        // Music wording in the messages (QA BUG-C08 / C16)
        await fails(call('events', 'PUT', admin, { body: { eventId, action: 'participants', participants: [{ studentId: S.Diya }, { studentId: S.Vivaan }] } }), 400, /^Only students of /);
        await fails(call('events', 'POST', admin, { body: { kind: 'recital', title: 'Long one', eventDate: day(5), discipline: 'x'.repeat(81) } }), 400, /^Discipline must be at most 80/);
        await fails(call('events', 'POST', admin, { body: { kind: 'recital', title: 'Costly one', eventDate: day(5), entryFee: -1 } }), 400, /between 0 and 10,00,000/);

        // Cancelling keeps the notes and adds the reason (QA BUG-C11)
        await must(call('events', 'PUT', admin, { body: { eventId, action: 'cancel', reason: 'Hall unavailable' } }));
        const ev = (await must(call('events', 'GET', admin, { search: '?kind=recital' }))).find((e: Json) => e.eventId === eventId);
        assert.equal(ev.status, 'cancelled');
        assert.equal(ev.notes, 'Bring sheet music\nCancelled: Hall unavailable');
        // A cancelled recital bills nobody: the remaining entrant's unpaid entry fee is voided (QA NEW-C1)
        const diyaEntry = (await invoicesOf(S.Diya)).find(i => i.idempotency_key?.startsWith('event-entry-'));
        assert.equal(diyaEntry?.status, 'void');
    });
});

describe('grade exams and practice', () => {
    test('an upcoming grade exam can be booked, only as Pending (QA BUG-C03)', async () => {
        await must(call('assessments', 'POST', admin, { body: { kind: 'grade-exam', studentId: S.Aarav, title: 'Trinity Grade 1 Piano', assessedOn: day(30) } }));
        await fails(call('assessments', 'POST', admin, { body: { kind: 'grade-exam', studentId: S.Aarav, title: 'Trinity Grade 2', assessedOn: day(30), result: 'pass' } }), 400, /stays Pending/);
        await fails(call('assessments', 'POST', admin, { body: { kind: 'grade-exam', studentId: S.Aarav, title: 'Trinity Grade 3', assessedOn: day(400) } }), 400, /one year ahead/);
        await fails(call('assessments', 'POST', admin, { body: { kind: 'practice', studentId: S.Aarav, title: 'Week 1', assessedOn: day(1) } }), 400, /cannot be in the future/);
    });

    test('parents are told in the words of the record, and see it in the portal (QA BUG-C01 / C10)', async () => {
        await must(call('assessments', 'POST', admin, { body: { kind: 'practice', studentId: S.Aarav, title: 'Weekly practice review', scores: [{ skill: 'Scales', score: 8 }] } }));
        const notes = await query<{ title: string }>(`SELECT title FROM engagement.notifications WHERE tenant_id = $1 AND event_type = 'assessment.added.parent' ORDER BY created_at`, [tenantId]);
        assert.ok(notes.some(x => x.title === 'Grade exam recorded'));
        assert.ok(notes.some(x => x.title === 'Practice review added'));
        assert.ok(!notes.some(x => x.title === 'New skill report'));
        const portal = await must(call('portal', 'GET', parent));
        const ward = portal.wards.find((w: Json) => (w.studentId ?? w.id) === S.Aarav) ?? portal.wards[0];
        const kinds = ward.activities.assessments.map((a: Json) => a.kind).sort();
        assert.deepEqual(kinds, ['grade-exam', 'practice']);
    });

    test('home practice logged by parents reaches the academy (QA BUG-C02)', async () => {
        await query(`INSERT INTO engagement.practice_logs (tenant_id, student_id, log_date, hours, piece, recorded_by_actor_id) VALUES ($1, $2, $3::date, 1.5, 'Fur Elise', $4)`, [tenantId, S.Aarav, day(0), parent.id]);
        const logs = await must(call('practice-logs', 'GET', admin));
        assert.equal(logs.length, 1);
        assert.equal(logs[0].hours, 1.5);
        assert.equal(logs[0].piece, 'Fur Elise');
        assert.equal(logs[0].loggedBy, 'Meera Shah');
        await fails(call('practice-logs', 'GET', admin, { search: '?studentId=nope' }), 400);
        await fails(call('practice-logs', 'GET', admin, { search: '?from=2026-12-10&to=2026-12-01' }), 400);
        await fails(call('practice-logs', 'GET', admin, { search: '?from=2026-13-01' }), 400, /real dates/); // QA NEW-C2
    });

    test('pages hidden from a role are refused by their read API too (QA BUG-C15 / C18)', async () => {
        await fails(call('assessments', 'GET', finance, { search: '?kind=grade-exam' }), 403);
        await fails(call('practice-logs', 'GET', staff), 403);
        await fails(call('id-cards', 'GET', finance), 403);
        await fails(call('id-cards', 'GET', instructor), 403);
        await fails(call('tests', 'GET', finance), 403);
        await fails(call('achievements', 'GET', finance), 403);
        await fails(call('advisory-bookings', 'GET', finance), 403);
        await fails(call('absence-requests', 'GET', finance), 403);
        await must(call('assessments', 'GET', instructor, { search: '?kind=grade-exam' }));
        await must(call('id-cards', 'GET', admin));
    });
});

describe('instrument rental', () => {
    test('rental charge, branch of the learner and clear messages (QA BUG-C07 / C12 / C16 / C17)', async () => {
        await fails(call('inventory', 'POST', admin, { body: { kind: 'instrument', name: 'Violin', totalQuantity: 3, unitCost: -1 } }), 400, /between 0 and 1,00,00,000/);
        const { itemId } = await must(call('inventory', 'POST', admin, { body: { kind: 'instrument', name: 'Yamaha Violin', sizeSpec: '4/4', totalQuantity: 3, branchId: main } }));
        // A Main Studio instrument goes only to Main Studio learners
        await fails(call('inventory', 'POST', admin, { body: { action: 'issue', itemId, studentId: S.Vivaan } }), 400, /not in this branch/);
        await fails(call('inventory', 'POST', admin, { body: { action: 'issue', itemId, studentId: S.Diya, rentalFee: -5 } }), 400, /Rental charge/);
        await fails(call('inventory', 'POST', admin, { body: { action: 'issue', itemId, staffUserId: instructor.id, rentalFee: 100 } }), 400, /only be billed to a student/);
        const issue = await must(call('inventory', 'POST', admin, { body: { action: 'issue', itemId, studentId: S.Diya, rentalFee: 750, dueOn: day(30) } }));
        assert.ok(issue.invoiceId);
        const inv = (await invoicesOf(S.Diya)).find(i => i.idempotency_key === `rental-${issue.issueId}`);
        assert.equal(Number(inv?.total_amount), 750);
        assert.equal(inv?.designation, 'Instrument Rental: Yamaha Violin');
        // Without a charge nothing is billed
        const free = await must(call('inventory', 'POST', admin, { body: { action: 'issue', itemId, studentId: S.Aarav } }));
        assert.equal(free.invoiceId, null);
        await fails(call('inventory', 'PUT', admin, { body: { action: 'stolen', issueId: free.issueId } }), 400, /Unknown action/);
        await must(call('inventory', 'PUT', admin, { body: { action: 'return', issueId: free.issueId } }));

        // The monthly cycle still bills tuition: a rental or entry-fee invoice of the same month is not tuition (QA NEW-01, retest B)
        await must(call('invoices', 'POST', admin, { body: { cycleDate: day(0) }, headers: { 'Idempotency-Key': randomUUID() } }));
        const tuition = (await invoicesOf(S.Diya)).filter(i => !/^(tournament-entry|event-entry|rental)-/.test(i.idempotency_key ?? ''));
        assert.equal(tuition.length, 1, 'one tuition invoice this month');
        assert.equal(Number(tuition[0].total_amount), 375, 'Fee 4,500 over 12 monthly periods');
    });
});
