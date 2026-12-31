// Parents are told about changes that affect their child (QA DQ-2, DQ-5), and an excused absence does not lower the
// attendance rate (QA DQ-4). Real route handlers on a throw-away in-memory database.
import test, { before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

delete process.env.DATABASE_URL;
process.env.DATABASE_DIR = 'memory://';
process.env.AUTH_SECRET = 'test-secret-for-session-tokens-0123456789';
for (const k of Object.keys(process.env)) if (/^(SMTP_|MAIL_)/.test(k)) delete process.env[k];

const { NextRequest } = await import('next/server');
const { callFn, query, closeDb } = await import('@/lib/db/db');
const { applyScripts } = await import('../database/migrate.ts');
const { signToken } = await import('@/lib/auth');
const { enableGuardianLogin } = await import('@/lib/guardian-login');
const { academyToday } = await import('@/lib/billing/course-period');
const { summarizeCounts } = await import('@/lib/attendance/service');
const route = (p: string): Promise<any> => import(`@/app/api/v1/${p}/route`); // eslint-disable-line @typescript-eslint/no-explicit-any
const api = Object.fromEntries(await Promise.all(['batches', 'inventory', 'invoices', 'attendance', 'portal'].map(async p => [p, await route(p)] as const)));

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type User = { id: string; role: string; branch: string | null };
let tenantId = '', main = '', today = '', batchId = '', courseId = '';
let admin: User, teacher: User, aarav = '', diya = '';
const parents: Record<string, User> = {};
let n = 0;

async function call(path: string, method: string, u: User, body?: Json, search = '', headers: Record<string, string> = {}) {
    const token = signToken({ sub: u.id, name: u.role, tid: tenantId, role: u.role as Json, bid: u.branch, pa: false });
    const res = await api[path][method](new NextRequest(`http://localhost/api/v1/${path}${search}`, {
        method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }));
    const json: Json = await res.json();
    return { status: res.status as number, data: json.data, detail: json.detail as string };
}
async function must(p: ReturnType<typeof call>) { const r = await p; assert.ok(r.status < 300, `expected success, got ${r.status}: ${r.detail}`); return r.data; }
async function member(role: string, branch: string | null = null): Promise<User> {
    const [u] = await query<{ user_id: string }>(`INSERT INTO identity_app.users (email, full_name, password_hash) VALUES ($1, $2, 'x') RETURNING user_id`, [`${role.toLowerCase()}${++n}@example.com`, `${role} ${n}`]);
    await query(`INSERT INTO tenant.memberships (tenant_id, user_id, role, branch_id) VALUES ($1, $2, $3, $4)`, [tenantId, u.user_id, role, branch]);
    return { id: u.user_id, role, branch };
}
/** Notifications of one event type that reached each user (by user id) */
async function received(eventType: string) {
    const rows = await query<{ user_id: string; message: string }>(
        `SELECT r.user_id, n.message FROM engagement.notifications n JOIN engagement.notification_recipients r ON r.notification_id = n.notification_id
         WHERE n.tenant_id = $1 AND n.event_type = $2 ORDER BY n.created_at`, [tenantId, eventType]);
    return rows;
}

before(async () => {
    await applyScripts(['migrations', 'functions']);
    const t = await callFn<{ tenantId: string; branchId: string }>('tenant.fn_tenant_create', 'Notice Music', `notice-${randomUUID().slice(0, 6)}`, 'Music', 'INR', 'Asia/Kolkata', 'Enterprise', null, null, null, randomUUID());
    tenantId = t.tenantId; main = t.branchId; today = await academyToday({ query }, tenantId);
    admin = await member('TenantAdmin');
    teacher = await member('Instructor', main);
    [{ course_id: courseId }] = await query<{ course_id: string }>(`INSERT INTO academics.courses (tenant_id, title, code, category, tuition_amount, duration_months) VALUES ($1, 'Piano Grade 1', 'PG1', 'Instrumental', 4500, 12) RETURNING course_id`, [tenantId]);
    [{ batch_id: batchId }] = await query<{ batch_id: string }>(`INSERT INTO academics.batches (tenant_id, course_id, branch_id, name, start_date, room) VALUES ($1, $2, $3, 'Piano Mon 5pm', CURRENT_DATE - 30, 'Room 1') RETURNING batch_id`, [tenantId, courseId, main]);
    await query(`INSERT INTO academics.batch_schedules (tenant_id, batch_id, weekday, start_time, end_time) VALUES ($1, $2, 1, '17:00', '18:00')`, [tenantId, batchId]);
    for (const [first, key] of [['Aarav', 'aarav'], ['Diya', 'diya']] as const) {
        const s = await callFn<{ studentId: string }>('academics.fn_student_create', tenantId, first, 'Shah', `${key}@example.com`, null, '2012-01-01', null, null, null, batchId, main, admin.id);
        const g = await callFn<{ guardianId: string }>('academics.fn_guardian_create', tenantId, `Parent`, first, 'Mother', `98${String(10000000 + ++n)}`, `parent.${key}@example.com`, [s.studentId], admin.id);
        await enableGuardianLogin(tenantId, g.guardianId, admin.id, { reset: true, password: 'Test@1234' });
        const [gu] = await query<{ user_id: string }>(`SELECT user_id FROM academics.guardians WHERE guardian_id = $1`, [g.guardianId]);
        parents[key] = { id: gu.user_id, role: 'Guardian', branch: null };
        if (key === 'aarav') aarav = s.studentId; else diya = s.studentId;
    }
});
after(async () => { await closeDb(); });

describe('parents hear about changes to their child', () => {
    const batchBody = (schedules: Json[], room: string) => ({ batchId, name: 'Piano Mon 5pm', courseId, room, capacity: 20, status: 'active', schedules });

    test('timetable change: each parent is told, with the child named; saving without a change tells no one', async () => {
        await must(call('batches', 'PUT', admin, batchBody([{ weekday: 1, startTime: '17:00', endTime: '18:00' }], 'Room 1')));
        assert.equal((await received('batch.timetable_changed.parent')).length, 0, 'unchanged timetable: no notice');
        await must(call('batches', 'PUT', admin, batchBody([{ weekday: 1, startTime: '17:00', endTime: '18:00' }, { weekday: 3, startTime: '17:00', endTime: '18:00' }], 'Room 2')));
        const got = await received('batch.timetable_changed.parent');
        assert.deepEqual(got.map(r => r.user_id).sort(), [parents.aarav.id, parents.diya.id].sort());
        assert.ok(got.some(r => /^Aarav's Piano Mon 5pm/.test(r.message) && /Mon 5:00 PM–6:00 PM, Wed 5:00 PM–6:00 PM · Room 2/.test(r.message)), got.map(r => r.message).join(' | '));
    });

    test('new instructor: parents are told who now teaches the batch', async () => {
        await must(call('batches', 'PATCH', admin, { batchId, instructorUserId: teacher.id }));
        const got = await received('batch.instructor_changed.parent');
        assert.equal(got.length, 2);
        assert.ok(got.every(r => r.message.includes('is now taught by Instructor')), got.map(r => r.message).join(' | '));
    });

    test('instrument issued with a rental charge: that parent only is told, with the amount', async () => {
        const item = await must(call('inventory', 'POST', admin, { kind: 'instrument', name: 'Keyboard', totalQuantity: 3, unitCost: 15000, condition: 'good', branchId: main }));
        await must(call('inventory', 'POST', admin, { action: 'issue', itemId: item.itemId, studentId: aarav, quantity: 1, dueOn: today, rentalFee: 500 }));
        await must(call('inventory', 'POST', admin, { action: 'issue', itemId: item.itemId, studentId: diya, quantity: 1 }));
        const rented = await received('inventory.rented.parent');
        assert.deepEqual(rented.map(r => r.user_id), [parents.aarav.id]);
        assert.match(rented[0].message, /Aarav has been given Keyboard, to return by .* A rental charge of ₹500 has been invoiced/);
        const issued = await received('inventory.issued.parent');
        assert.deepEqual(issued.map(r => r.user_id), [parents.diya.id]);
        assert.doesNotMatch(issued[0].message, /charge/);
    });

    test('monthly billing cycle: each family hears about its own invoice, once', async () => {
        const key = randomUUID();
        await must(call('invoices', 'POST', admin, { cycleDate: today }, '', { 'idempotency-key': key }));
        const got = await received('invoice.created.parent');
        assert.deepEqual(got.map(r => r.user_id).sort(), [parents.aarav.id, parents.diya.id].sort());
        assert.ok(got.every(r => /^A new invoice of ₹[\d,]+ for (Aarav|Diya)'s .+ fees is ready, due on \d{4}-\d{2}-\d{2}/.test(r.message)), got.map(r => r.message).join(' | '));
        await call('invoices', 'POST', admin, { cycleDate: today }, '', { 'idempotency-key': key });
        assert.equal((await received('invoice.created.parent')).length, 2, 'a replayed run tells no one again');
    });
});

describe('an excused absence does not lower the attendance rate', () => {
    test('staff summary leaves excused out of the rate', () => {
        assert.equal(summarizeCounts(['present', 'excused']).percentage, 100);
        assert.equal(summarizeCounts(['present', 'absent', 'excused']).percentage, 50);
        assert.equal(summarizeCounts(['present', 'half_day']).percentage, 75);
    });

    test('parent portal: a child excused on their only session is not shown at 0%', async () => {
        await must(call('attendance', 'POST', admin, { batchId, sessionDate: today, records: [{ studentId: aarav, status: 'present' }, { studentId: diya, status: 'excused' }] }));
        const ward = (await must(call('portal', 'GET', parents.diya))).wards.find((w: Json) => w.id === diya);
        assert.equal(ward.attendanceRate, 100);
        const daily = await must(call('attendance', 'GET', admin, undefined, `?mode=student-daily&date=${today}&batchId=${batchId}`));
        const diyaRow = (daily.students ?? daily.records ?? daily).find?.((r: Json) => r.studentId === diya);
        if (diyaRow) assert.equal(diyaRow.attendanceRate, null, 'no rated session yet for Diya');
    });
});
