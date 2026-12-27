// Parent portal training log: one entry per child per day, so saving the same days again updates them instead of
// adding them twice (also when two saves arrive at the same moment).
import test, { before, after } from 'node:test';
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
const { enableGuardianLogin } = await import('@/lib/guardian-login');
const portal = await import('@/app/api/v1/portal/route');

let tenantId = '', admin = '', parentUser = '', studentId = '';
const day = (offset: number) => new Date(Date.now() + 5.5 * 3600_000 + offset * 86_400_000).toISOString().slice(0, 10);

async function post(body: Json) {
    const token = signToken({ sub: parentUser, name: 'Parent', tid: tenantId, role: 'Guardian', bid: null, pa: false });
    const res = await portal.POST(new NextRequest('http://localhost/api/v1/portal', {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'submit_practice_log', wardId: studentId, ...body }),
    }));
    const json: Json = await res.json();
    return { status: res.status as number, data: json.data, detail: json.detail as string };
}
const logs = async () => query<{ log_date: string; hours: string; piece: string | null }>(
    `SELECT log_date::text, hours::text, piece FROM engagement.practice_logs WHERE student_id = $1 ORDER BY log_date`, [studentId]);
const week = (hours: number, piece = 'Nets') => ({ entries: [day(-2), day(-1), day(0)].map(date => ({ date, hours })), piece });

before(async () => {
    await applyScripts(['migrations', 'functions']);
    const t = await callFn<{ tenantId: string; branchId: string }>('tenant.fn_tenant_create', 'Log Club', 'log-club', 'Sports', 'INR', 'Asia/Kolkata', 'Enterprise', null, null, null, randomUUID());
    tenantId = t.tenantId;
    const [u] = await query<{ user_id: string }>(`INSERT INTO identity_app.users (email, full_name, password_hash) VALUES ('admin@example.com', 'Admin', 'x') RETURNING user_id`);
    admin = u.user_id;
    await query(`INSERT INTO tenant.memberships (tenant_id, user_id, role) VALUES ($1, $2, 'TenantAdmin')`, [tenantId, admin]);
    const [c] = await query<{ course_id: string }>(`INSERT INTO academics.courses (tenant_id, title, code, category, tuition_amount, duration_months, branch_id) VALUES ($1, 'C', 'C', 'X', 1000, 12, $2) RETURNING course_id`, [tenantId, t.branchId]);
    const [b] = await query<{ batch_id: string }>(`INSERT INTO academics.batches (tenant_id, course_id, branch_id, name, start_date) VALUES ($1, $2, $3, 'B', CURRENT_DATE) RETURNING batch_id`, [tenantId, c.course_id, t.branchId]);
    studentId = (await callFn<{ studentId: string }>('academics.fn_student_create', tenantId, 'Yogi', 'Rao', 'yogi@example.com', null, '2010-01-01', null, null, null, b.batch_id, t.branchId, admin)).studentId;
    const g = await callFn<{ guardianId: string }>('academics.fn_guardian_create', tenantId, 'Vasu', 'Rao', 'Father', '+919800000002', 'vasu.rao@example.com', [studentId], admin);
    await enableGuardianLogin(tenantId, g.guardianId, admin, { reset: true, password: 'Test@1234' });
    parentUser = (await query<{ user_id: string }>(`SELECT user_id FROM academics.guardians WHERE guardian_id = $1`, [g.guardianId]))[0].user_id;
});
after(closeDb);

test('saving the same week twice keeps one entry per day', async () => {
    const first = await post(week(1));
    assert.equal(first.status, 200, first.detail);
    const again = await post(week(1));
    assert.equal(again.status, 200, again.detail);
    assert.match(again.data.message, /3 days updated, not added again/);
    const rows = await logs();
    assert.equal(rows.length, 3, 'still one entry per day');
    assert.equal(again.data.totalHours, 3);
});

test('saving a day again with other hours updates it; a single day uses the same rule', async () => {
    await post(week(2, 'Fielding'));
    let rows = await logs();
    assert.deepEqual(rows.map(r => [Number(r.hours), r.piece]), [[2, 'Fielding'], [2, 'Fielding'], [2, 'Fielding']]);
    const single = await post({ date: day(0), hours: 1.5, piece: 'Batting' });
    assert.equal(single.status, 200, single.detail);
    assert.match(single.data.message, /updated to 1.5 hrs/);
    rows = await logs();
    assert.equal(rows.length, 3);
    assert.equal(Number(rows[2].hours), 1.5);
    const newDay = await post({ date: day(-3), hours: 1 });
    assert.match(newDay.data.message, /logged/);
    assert.equal((await logs()).length, 4, 'a new day is still added');
});

test('two saves sent at the same moment do not create a duplicate', async () => {
    const date = day(-5);
    await Promise.all([post({ date, hours: 1 }), post({ date, hours: 1 })]);
    const rows = (await logs()).filter(r => r.log_date === date);
    assert.equal(rows.length, 1);
});
