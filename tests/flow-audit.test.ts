// Regression tests for the panel ↔ parent portal flow audit (QA F7-xx), through the real handlers on an in-memory database.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

delete process.env.DATABASE_URL;
for (const k of ['SMTP_HOST', 'SMTP_FROM', 'MAIL_FROM', 'AUTH_DEMO_OTP']) delete process.env[k];
process.env.DATABASE_DIR = 'memory://';
process.env.AUTH_SECRET = 'test-secret-for-session-tokens-0123456789';

const { NextRequest } = await import('next/server');
const { callFn, query, closeDb } = await import('@/lib/db/db');
const { applyScripts } = await import('../database/migrate.ts');
const { signToken, hashPassword } = await import('@/lib/auth');
const route = (p: string): Promise<any> => import(`@/app/api/v1/${p}/route`); // eslint-disable-line @typescript-eslint/no-explicit-any
const api = Object.fromEntries(await Promise.all(['portal', 'notices', 'students', 'attendance', 'advisory-bookings', 'auth/login', 'auth/forgot-password', 'auth/forgot-password/verify', 'absence-requests']
    .map(async p => [p, await route(p)] as const)));

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type User = { id: string; role: string; branch: string | null };
let tenantId = '', north = '', south = '', admin: User, northManager: User, parent: User, other: User;
const S: Record<string, string> = {}, G: Record<string, string> = {};
let n = 0, ip = 0;
const day = (o: number) => new Date(Date.now() + 5.5 * 3600_000 + o * 86400_000).toISOString().slice(0, 10);

async function call(path: string, method: string, u: User | null, opts: { body?: Json; search?: string } = {}) {
    const headers: Record<string, string> = { 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-forwarded-for': `10.0.0.${++ip % 250}` };
    if (u) headers.authorization = `Bearer ${signToken({ sub: u.id, name: u.role, tid: tenantId, role: u.role as Json, bid: u.branch, pa: false })}`;
    const res = await api[path][method](new NextRequest(`http://localhost/x${opts.search ?? ''}`, { method, headers, ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}) }));
    const json: Json = await res.json();
    return { status: res.status as number, data: json.data, detail: (json.detail ?? '') as string };
}
async function user(role: string, branch: string | null = null, email = `${role.toLowerCase()}${++n}@example.com`): Promise<User> {
    const [u] = await query<{ user_id: string }>(`INSERT INTO identity_app.users (email, full_name, password_hash) VALUES ($1, $2, $3) RETURNING user_id`, [email, `${role} ${n}`, hashPassword('Good@Pass1')]);
    await query(`INSERT INTO tenant.memberships (tenant_id, user_id, role, branch_id) VALUES ($1, $2, $3, $4)`, [tenantId, u.user_id, role, branch]);
    return { id: u.user_id, role, branch };
}
async function family(name: string, branch: string, batch: string, login?: User) {
    S[name] = (await callFn<{ studentId: string }>('academics.fn_student_create', tenantId, name, 'Kid', `${name.toLowerCase()}@example.com`, null, '2012-01-01', null, null, null, batch, branch, admin.id)).studentId;
    G[name] = (await callFn<{ guardianId: string }>('academics.fn_guardian_create', tenantId, `${name}Parent`, 'Kid', 'Mother', `98765${10000 + ++n}`, `p.${name.toLowerCase()}@example.com`, [S[name]], admin.id)).guardianId;
    if (login) await query(`UPDATE academics.guardians SET user_id = $2 WHERE guardian_id = $1`, [G[name], login.id]);
}

before(async () => {
    await applyScripts(['migrations', 'functions']);
    const t = await callFn<{ tenantId: string; branchId: string }>('tenant.fn_tenant_create', 'Flow Sports', 'flow-sports', 'Sports', 'INR', 'Asia/Kolkata', 'Enterprise', null, null, null, randomUUID());
    tenantId = t.tenantId; north = t.branchId;
    [{ branch_id: south }] = await query<{ branch_id: string }>(`INSERT INTO tenant.branches (tenant_id, name, code) VALUES ($1, 'South', 'S') RETURNING branch_id`, [tenantId]);
    admin = await user('TenantAdmin'); northManager = await user('BranchManager', north);
    parent = await user('Guardian', null, 'parent.one@example.com'); other = await user('Guardian');
    const [c] = await query<{ course_id: string }>(`INSERT INTO academics.courses (tenant_id, title, code, category, tuition_amount, duration_months) VALUES ($1, 'Cricket', 'CR', 'Sports', 1000, 12) RETURNING course_id`, [tenantId]);
    const batch = async (b: string, name: string) => (await query<{ batch_id: string }>(`INSERT INTO academics.batches (tenant_id, course_id, branch_id, name, start_date) VALUES ($1, $2, $3, $4, CURRENT_DATE - 30) RETURNING batch_id`, [tenantId, c.course_id, b, name]))[0].batch_id;
    const bn = await batch(north, 'North nets'), bs = await batch(south, 'South nets');
    await family('Asha', north, bn, parent); await family('Ravi', south, bs, other);
});
after(closeDb);

test('F7-01: the reset code is never in the response, and guessing is limited', async () => {
    const r = await call('auth/forgot-password', 'POST', null, { body: { identifier: 'parent.one@example.com' } });
    assert.equal(r.status, 200);
    assert.equal(r.data.demoOtp, undefined);
    assert.doesNotMatch(JSON.stringify(r.data), /\b\d{6}\b/);
    let last = 0;
    for (let i = 0; i < 7; i++) {
        const res = await api['auth/forgot-password/verify'].POST(new NextRequest('http://localhost/x', { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.9.9.9' }, body: JSON.stringify({ resetToken: r.data.resetToken, otp: String(100000 + i) }) }));
        last = res.status;
    }
    assert.equal(last, 429, 'too many wrong codes for one reset');
    const asks = [];
    for (let i = 0; i < 4; i++) asks.push((await call('auth/forgot-password', 'POST', null, { body: { identifier: 'someone@example.com' } })).status);
    assert.equal(asks[3], 429, 'too many reset requests for one address');
});

test('F7-02, F7-03, F7-08: the portal preview stays in the staff member\'s branch, is read-only, and never invents a family', async () => {
    assert.equal((await call('portal', 'GET', northManager, { search: `?guardianId=${G.Ravi}` })).status, 403);
    const own = await call('portal', 'GET', northManager, { search: `?guardianId=${G.Asha}` });
    assert.equal(own.status, 200);
    assert.deepEqual(own.data.wards.map((w: Json) => w.name), ['Asha Kid']);
    assert.equal((await call('portal', 'GET', northManager)).data.guardianId, G.Asha, 'without a choice: a family of the own branch');
    const act = await call('portal', 'POST', admin, { body: { guardianId: G.Asha, wardId: S.Asha, action: 'request_absence', fromDate: day(1), reason: 'Fever today' } });
    assert.equal(act.status, 403);
    assert.match(act.detail, /read-only/);
    const ghost = await call('portal', 'GET', admin, { search: `?guardianId=${randomUUID()}` });
    assert.ok(ghost.status === 404 || ghost.status === 403, `got ${ghost.status}`);
    assert.doesNotMatch(JSON.stringify(ghost.data ?? {}), /preview-mode|s-1/);
    assert.deepEqual((await call('portal', 'GET', parent)).data.wards.map((w: Json) => w.name), ['Asha Kid']);
});

test('F7-04: one bank reference can be declared only once', async () => {
    const [e] = await query<{ enrollment_id: string }>(`SELECT enrollment_id FROM academics.enrollments WHERE student_id = $1`, [S.Asha]);
    const [inv] = await query<{ invoice_id: string }>(`INSERT INTO billing.invoices (tenant_id, invoice_number, student_id, enrollment_id, billing_period, subtotal_amount, total_amount, balance_amount, due_date, designation)
                 VALUES ($1, 'INV-F7', $2, $3, 'x', 2000, 2000, 2000, CURRENT_DATE + 5, 'Term fee') RETURNING invoice_id`, [tenantId, S.Asha, e.enrollment_id]);
    const declare = (reference: string) => call('portal', 'POST', parent, { body: { wardId: S.Asha, action: 'pay_invoice', invoiceId: inv.invoice_id, enrollmentId: e.enrollment_id, amount: 1000, paymentMethod: 'BankWire', paymentReference: reference } });
    const first = await declare('UTR123456789');
    if (first.status >= 300) return assert.fail(`declaration refused: ${first.status} ${first.detail}`);
    const again = await declare(' utr123456789 ');
    assert.equal(again.status, 409);
    assert.match(again.detail, /already been submitted/);
});

test('F7-06: a withdrawn child shows as withdrawn and gets no new training requests', async () => {
    await query(`UPDATE academics.students SET status = 'withdrawn' WHERE student_id = $1`, [S.Ravi]);
    const p = await call('portal', 'GET', other);
    assert.equal(p.data.wards[0].standing, 'Withdrawn');
    const r = await call('portal', 'POST', other, { body: { wardId: S.Ravi, action: 'request_absence', fromDate: day(1), reason: 'Travelling' } });
    assert.equal(r.status, 400);
    assert.match(r.detail, /no longer training/);
    await query(`UPDATE academics.students SET status = 'active' WHERE student_id = $1`, [S.Ravi]);
});

test('F7-09: the same child cannot ask twice for the same advisory slot', async () => {
    const book = () => call('portal', 'POST', parent, { body: { wardId: S.Asha, action: 'book_advisory', slotDate: `${day(3)}T11:00`, topic: 'Batting plan' } });
    assert.ok((await book()).status < 300);
    assert.equal((await book()).status, 409);
    // F7-10: the parent's notice uses the academy's clock and names the academy, not "the coach"
    const [b] = await query<{ booking_id: string }>(`SELECT booking_id FROM engagement.advisory_bookings WHERE student_id = $1`, [S.Asha]);
    const r = await call('advisory-bookings', 'PATCH', admin, { body: { bookingId: b.booking_id, status: 'cancelled' } });
    assert.ok(r.status < 300, `${r.status} ${r.detail}`);
    const [note] = await query<{ message: string }>(`SELECT message FROM engagement.notifications WHERE tenant_id = $1 AND event_type = 'advisory.cancelled' ORDER BY created_at DESC LIMIT 1`, [tenantId]);
    const [y, m, d] = day(3).split('-');
    assert.match(note.message, new RegExp(`on ${d} ${new Date(Date.UTC(+y, +m - 1, +d)).toLocaleString('en', { month: 'short', timeZone: 'UTC' })} ${y}, 11:00 was cancelled by the academy`));
});

test('F7-12, F7-15: batch notices use the Students audience; a branch user links only own-branch parents', async () => {
    const [b] = await query<{ batch_id: string }>(`SELECT batch_id FROM academics.batches WHERE tenant_id = $1 AND branch_id = $2`, [tenantId, north]);
    const notice = await call('notices', 'POST', admin, { body: { title: 'Nets moved', content: 'New time', noticeType: 'notice', priority: 'normal', targetAudience: 'guardians', targetBatchId: b.batch_id, status: 'published' } });
    assert.equal(notice.status, 400);
    assert.match(notice.detail, /only for the Students audience/);
    const reg = await call('students', 'POST', northManager, { body: {
        firstName: 'Neel', lastName: 'Kid', email: 'neel@example.com', phone: '9812340000', dateOfBirth: '2012-02-02', batchId: b.batch_id, branchId: north,
        guardian: { mode: 'existing', guardianId: G.Ravi } } });
    assert.equal(reg.status, 403, `${reg.status} ${reg.detail}`);
});

test('F7-11, F7-14: parents see the membership payment; the coach sees approved absences in the roll call', async () => {
    await callFn('activities.fn_membership_create', tenantId, admin.id, { studentId: S.Asha, planName: 'Gold', amount: 900, durationMonths: 1 });
    const m = (await call('portal', 'GET', parent)).data.wards[0].activities.memberships[0];
    assert.deepEqual([m.planName, m.paymentStatus], ['Gold', 'unpaid']);
    await query(`INSERT INTO academics.absence_requests (tenant_id, student_id, absence_date, reason, status, requested_by_actor_id) VALUES ($1, $2, $3, 'Exam', 'approved', $4)`, [tenantId, S.Asha, day(0), parent.id]);
    const roll = await call('attendance', 'GET', admin, { search: `?mode=student-daily&date=${day(0)}` });
    const row = (roll.data?.students ?? []).find((s: Json) => s.studentId === S.Asha);
    assert.ok(row, `roll call: ${roll.status} ${roll.detail}`);
    assert.equal(row.approvedAbsence, true);
});
