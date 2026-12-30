// Validation of sign-up, sign-in and the parent portal forms, through the real handlers on a throw-away in-memory database.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

delete process.env.DATABASE_URL;
process.env.DATABASE_DIR = 'memory://';
process.env.AUTH_SECRET = 'test-secret-for-session-tokens-0123456789';

const { NextRequest } = await import('next/server');
const { callFn, query, closeDb } = await import('@/lib/db/db');
const { applyScripts } = await import('../database/migrate.ts');
const { signToken, hashPassword } = await import('@/lib/auth');
const register = await import('@/app/api/v1/auth/register/route');
const login = await import('@/app/api/v1/auth/login/route');
const portal = await import('@/app/api/v1/portal/route');

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
let tenantId = '', parentId = '', wardId = '';

async function post(route: Json, body: Json, token?: string) {
    const res = await route.POST(new NextRequest('http://localhost/x', {
        method: 'POST', body: JSON.stringify(body),
        headers: { 'content-type': 'application/json', 'idempotency-key': randomUUID(), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    }));
    const json: Json = await res.json();
    return { status: res.status as number, detail: (json.detail ?? json.title ?? '') as string, data: json.data };
}
const parent = () => signToken({ sub: parentId, name: 'Parent', tid: tenantId, role: 'Guardian', bid: null, pa: false });
const act = (body: Json) => post(portal, { wardId, ...body }, parent());
const day = (offset: number) => new Date(Date.now() + 5.5 * 3600_000 + offset * 86400_000).toISOString().slice(0, 10);

before(async () => {
    await applyScripts(['migrations', 'functions']);
    const t = await callFn<{ tenantId: string; branchId: string }>('tenant.fn_tenant_create', 'Portal Academy', 'portal-academy', 'Music', 'INR', 'Asia/Kolkata', 'Enterprise', null, null, null, randomUUID());
    tenantId = t.tenantId;
    const [admin] = await query<{ user_id: string }>(`INSERT INTO identity_app.users (email, full_name, password_hash) VALUES ('admin@example.com', 'Admin', 'x') RETURNING user_id`);
    await query(`INSERT INTO tenant.memberships (tenant_id, user_id, role) VALUES ($1, $2, 'TenantAdmin')`, [tenantId, admin.user_id]);
    const [c] = await query<{ course_id: string }>(`INSERT INTO academics.courses (tenant_id, title, code, category, tuition_amount, duration_months) VALUES ($1, 'Piano', 'P1', 'Music', 1000, 12) RETURNING course_id`, [tenantId]);
    const [b] = await query<{ batch_id: string }>(`INSERT INTO academics.batches (tenant_id, course_id, branch_id, name, start_date) VALUES ($1, $2, $3, 'Evening', CURRENT_DATE - 30) RETURNING batch_id`, [tenantId, c.course_id, t.branchId]);
    wardId = (await callFn<{ studentId: string }>('academics.fn_student_create', tenantId, 'Tara', 'Iyer', 'tara@example.com', null, '2014-01-01', null, null, null, b.batch_id, t.branchId, admin.user_id)).studentId;
    const g = await callFn<{ guardianId: string }>('academics.fn_guardian_create', tenantId, 'Uma', 'Iyer', 'Mother', '9876543210', 'uma@example.com', [wardId], admin.user_id);
    const [u] = await query<{ user_id: string }>(`INSERT INTO identity_app.users (email, full_name, password_hash) VALUES ('uma@example.com', 'Uma Iyer', 'x') RETURNING user_id`);
    parentId = u.user_id;
    await query(`UPDATE academics.guardians SET user_id = $2 WHERE guardian_id = $1`, [g.guardianId, parentId]);
    await query(`INSERT INTO tenant.memberships (tenant_id, user_id, role) VALUES ($1, $2, 'Guardian')`, [tenantId, parentId]);
});
after(closeDb);

const signup = (extra: Json = {}) => post(register, {
    academyName: 'Harmony Music', firstName: 'Ravi', lastName: 'Kumar', email: `ravi${randomUUID().slice(0, 6)}@example.com`, phone: '9812345670',
    password: 'Strong@Pass1', academyType: 'Music', country: 'India', state: 'Maharashtra', city: 'Pune', address: '12 MG Road, Camp', location: '411001',
    acceptTerms: true, ...extra,
});

test('sign-up checks the address fields that become the main branch', async () => {
    for (const [extra, message] of [
        [{ state: 'x'.repeat(61) }, /State must be 2 to 60/], [{ city: 'Pune 2' }, /City must be/], [{ state: '' }, /State/],
        [{ address: '12' }, /Address must be 5 to 200/], [{ address: 'x'.repeat(201) }, /Address/],
        [{ location: 'Kothrud 411038' }, /6-digit/], [{ location: '011001' }, /6-digit/],
        [{ country: 'Other Country', location: '12345678901' }, /Postal code/], [{ country: 'x'.repeat(61) }, /Country/],
    ] as const) {
        const r = await signup(extra);
        assert.equal(r.status, 400, JSON.stringify(extra));
        assert.match(r.detail, message);
    }
    for (const extra of [{ country: 'Other Country', location: 'SW1A 1AA', phone: '9812345671' }, {}]) {
        const r = await signup(extra);
        assert.ok(r.status < 300, `${JSON.stringify(extra)}: ${r.status} ${r.detail}`);
    }
});

test('sign-in refuses an absurdly long password without checking it', async () => {
    const [u] = await query<{ email: string }>(`INSERT INTO identity_app.users (email, full_name, password_hash) VALUES ('long@example.com', 'Long', $1) RETURNING email`, [hashPassword('Good@Pass1')]);
    assert.equal((await post(login, { identifier: u.email, password: 'x'.repeat(129) })).status, 401);
});

test('portal forms: practice text limits, reason length, meeting time in the academy time zone', async () => {
    assert.match((await act({ action: 'submit_practice_log', date: day(0), hours: 1, piece: 'x'.repeat(121) })).detail, /Drill \/ piece/);
    assert.match((await act({ action: 'submit_practice_log', date: day(0), hours: 1, notes: 'x'.repeat(501) })).detail, /Notes/);
    const ok = await act({ action: 'submit_practice_log', date: day(0), hours: 1, piece: 'Scales', notes: 'Good' });
    assert.ok(ok.status < 300, ok.detail);

    assert.match((await act({ action: 'request_absence', fromDate: day(1), reason: 'no' })).detail, /Reason/);
    assert.match((await act({ action: 'request_absence', fromDate: day(1), reason: 'x'.repeat(301) })).detail, /Reason/);

    assert.match((await act({ action: 'book_advisory', slotDate: '', topic: '' })).detail, /preferred time and enter a topic/);
    assert.match((await act({ action: 'book_advisory', slotDate: `${day(2)} lunch`, topic: 'Progress' })).detail, /valid date and time/);
    const meet = await act({ action: 'book_advisory', slotDate: `${day(2)}T10:30`, topic: 'Progress review' });
    assert.ok(meet.status < 300, meet.detail);
    // 10:30 in Kolkata is 05:00 UTC
    const [row] = await query<{ utc: string }>(`SELECT to_char(slot_at AT TIME ZONE 'UTC', 'HH24:MI') AS utc FROM engagement.advisory_bookings ORDER BY created_at DESC LIMIT 1`).catch(() => [{ utc: 'table?' }]);
    assert.equal(row.utc, '05:00');
});

test('sign-in limit per address counts failed attempts only (QA NEW-C4)', async () => {
    const { hit, release } = await import('@/lib/api/rate-limit');
    const key = `login:ip:test-${Date.now()}`;
    // 100 successful sign-ins from one school address: each is given back, nobody is locked out
    for (let i = 0; i < 100; i++) { assert.equal(hit(key, 60, 60_000), 0); release(key); }
    // 60 failures are allowed, the 61st waits
    for (let i = 0; i < 60; i++) assert.equal(hit(key, 60, 60_000), 0);
    assert.ok(hit(key, 60, 60_000) > 0);
});
