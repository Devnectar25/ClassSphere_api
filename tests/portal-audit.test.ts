// Parent portal audit (2026-12-29): child profile and enrollments, upcoming classes with cancellations, refunds, other
// academies, entry-status filtering, profile-correction / fee-query / cancel requests, password change, notification
// links that name the child, and the parent's isolation. Real route handlers on a throw-away in-memory database.
import test, { before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

delete process.env.DATABASE_URL;
process.env.DATABASE_DIR = 'memory://';
process.env.AUTH_SECRET = 'test-secret-for-session-tokens-0123456789';
for (const k of ['SMTP_HOST', 'SMTP_FROM', 'MAIL_FROM']) delete process.env[k];

const { NextRequest } = await import('next/server');
const { callFn, query, closeDb } = await import('@/lib/db/db');
const { applyScripts } = await import('../database/migrate.ts');
const { signToken, hashPassword, verifyPassword } = await import('@/lib/auth');
const routes: Record<string, Json> = Object.fromEntries(await Promise.all(
    ['portal', 'finance', 'payments', 'billing/transfers', 'events', 'auth/change-password', 'auth/login', 'files/upload-url']
        .map(async p => [p, await import(`@/app/api/v1/${p}/route`)] as const)));

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type User = { id: string; role: string; branch: string | null; tenant: string };
let n = 0;
const day = (o: number) => new Date(Date.now() + 5.5 * 3600_000 + o * 86400_000).toISOString().slice(0, 10);
const PARENT_EMAIL = 'meera.portal@example.com';

async function call(path: string, method: string, u: User, body?: Json, search = '') {
    const token = signToken({ sub: u.id, name: u.role, tid: u.tenant, role: u.role as Json, bid: u.branch, pa: false });
    const res = await routes[path][method](new NextRequest(`http://localhost/x${search}`, {
        method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }));
    const json: Json = await res.json();
    return { status: res.status as number, data: json.data, detail: (json.detail ?? json.title) as string };
}
async function must(p: ReturnType<typeof call>) { const r = await p; assert.ok(r.status < 300, `expected success, got ${r.status}: ${r.detail}`); return r.data; }

let tenantId = '', main = '', admin: User, finance: User, parent: User, stranger: User;
let asha = '', ravi = '', batchId = '', instructorName = '';
const portal = (u: User = parent) => must(call('portal', 'GET', u));
const act = (body: Json, u: User = parent) => call('portal', 'POST', u, body);

async function member(role: string, tenant: string, branch: string | null = null, email = `${role.toLowerCase()}${++n}@example.com`, name = `${role} ${n}`): Promise<User> {
    const [u] = await query<{ user_id: string }>(`INSERT INTO identity_app.users (email, full_name, password_hash) VALUES ($1, $2, $3) RETURNING user_id`, [email, name, hashPassword('Start@12345')]);
    await query(`INSERT INTO tenant.memberships (tenant_id, user_id, role, branch_id) VALUES ($1, $2, $3, $4)`, [tenant, u.user_id, role, branch]);
    return { id: u.user_id, role, branch, tenant };
}

before(async () => {
    await applyScripts(['migrations', 'functions']);
    const t = await callFn<{ tenantId: string; branchId: string }>('tenant.fn_tenant_create', 'Nritya Dance School', `dance-${randomUUID().slice(0, 6)}`, 'Dance', 'INR', 'Asia/Kolkata', 'Enterprise', null, null, null, randomUUID());
    tenantId = t.tenantId; main = t.branchId;
    admin = await member('TenantAdmin', tenantId);
    finance = await member('Finance', tenantId);
    const teacher = await member('Instructor', tenantId, main, undefined, 'Radhika Mahajan');
    instructorName = 'Radhika Mahajan';
    const [c] = await query<{ course_id: string }>(`INSERT INTO academics.courses (tenant_id, title, code, category, tuition_amount, duration_months, level) VALUES ($1, 'Kathak Basics', 'KB1', 'Kathak', 3000, 6, 'Beginner') RETURNING course_id`, [tenantId]);
    const [b] = await query<{ batch_id: string }>(`INSERT INTO academics.batches (tenant_id, course_id, branch_id, name, start_date, instructor_user_id) VALUES ($1, $2, $3, 'Kathak Evening', CURRENT_DATE - 30, $4) RETURNING batch_id`, [tenantId, c.course_id, main, teacher.id]);
    batchId = b.batch_id;
    // A class every day of the week, so the coming days always have sessions
    for (let wd = 1; wd <= 7; wd++) await query(`INSERT INTO academics.batch_schedules (tenant_id, batch_id, weekday, start_time, end_time) VALUES ($1, $2, $3, '17:00', '18:00')`, [tenantId, batchId, wd]);
    asha = (await callFn<{ studentId: string }>('academics.fn_student_create', tenantId, 'Asha', 'Patel', 'asha.p@example.com', null, '2014-03-10', null, null, null, batchId, main, admin.id)).studentId;
    ravi = (await callFn<{ studentId: string }>('academics.fn_student_create', tenantId, 'Ravi', 'Patel', 'ravi.p@example.com', null, '2016-07-01', null, null, null, batchId, main, admin.id)).studentId;
    const g = await callFn<{ guardianId: string }>('academics.fn_guardian_create', tenantId, 'Meera', 'Patel', 'Mother', '+919800001111', PARENT_EMAIL, [asha, ravi], admin.id);
    parent = await member('Guardian', tenantId, null, PARENT_EMAIL, 'Meera Patel');
    await query(`UPDATE identity_app.users SET account_tenant_id = $1, account_portal = 'parent' WHERE user_id = $2`, [tenantId, parent.id]);
    await query(`UPDATE academics.guardians SET user_id = $1 WHERE guardian_id = $2`, [parent.id, g.guardianId]);
    // Another family in the same academy
    const sid = (await callFn<{ studentId: string }>('academics.fn_student_create', tenantId, 'Kabir', 'Shah', 'kabir.s@example.com', null, '2013-01-01', null, null, null, batchId, main, admin.id)).studentId;
    const g2 = await callFn<{ guardianId: string }>('academics.fn_guardian_create', tenantId, 'Other', 'Parent', 'Father', '+919800002222', 'other.parent@example.com', [sid], admin.id);
    stranger = await member('Guardian', tenantId, null, 'other.parent@example.com', 'Other Parent');
    await query(`UPDATE academics.guardians SET user_id = $1 WHERE guardian_id = $2`, [stranger.id, g2.guardianId]);
});
after(closeDb);

describe('what the parent sees', () => {
    test('child profile, enrollments with the teacher, classes with a cancellation, other academies', async () => {
        await query(`INSERT INTO academics.class_sessions (tenant_id, batch_id, session_date, status, reason, confirmed_by_actor_id) VALUES ($1, $2, $3, 'cancelled', 'Hall booked for an exam', $4)`, [tenantId, batchId, day(2), admin.id]);
        const other = await callFn<{ tenantId: string }>('tenant.fn_tenant_create', 'Harmony Music', `music-${randomUUID().slice(0, 6)}`, 'Music', 'INR', 'Asia/Kolkata', 'Enterprise', null, null, null, randomUUID());
        await query(`UPDATE tenant.organizations SET status = 'active' WHERE tenant_id = $1`, [other.tenantId]);
        const elsewhere = await member('Guardian', other.tenantId, null, PARENT_EMAIL, 'Meera Patel');
        await query(`UPDATE identity_app.users SET account_tenant_id = $1, account_portal = 'parent' WHERE user_id = $2`, [other.tenantId, elsewhere.id]);

        const h = await portal();
        assert.equal(h.wards.length, 2);
        assert.ok(h.today);
        const w = h.wards.find((x: Json) => x.id === asha);
        assert.equal(w.profile.dateOfBirth, '2014-03-10');
        assert.ok(w.profile.age >= 12);
        assert.deepEqual([w.profile.enrollments[0].course, w.profile.enrollments[0].batch, w.profile.enrollments[0].instructor, w.profile.enrollments[0].level, w.profile.enrollments[0].durationMonths],
            ['Kathak Basics', 'Kathak Evening', instructorName, 'Beginner', 6]);
        assert.ok(w.sessions.length >= 28, 'five weeks of daily classes');
        const cancelled = w.sessions.find((s: Json) => s.date === day(2));
        assert.deepEqual([cancelled.cancelled, cancelled.reason], [true, 'Hall booked for an exam']);
        assert.equal(w.sessions.find((s: Json) => s.date === day(1)).cancelled, false);
        assert.deepEqual(h.otherAcademies.map((a: Json) => a.name), ['Harmony Music']);
    });

    test('entry fees are "other fees", not a course; payments stay complete; refunds and refused entries', async () => {
        const [e] = await query<{ enrollment_id: string }>(`SELECT enrollment_id FROM academics.enrollments WHERE student_id = $1`, [asha]);
        await must(call('billing/transfers', 'POST', finance, { action: 'create_fee_plan', enrollmentId: e.enrollment_id, paymentMode: 'installment', frequency: 'monthly', installmentCount: 2, firstDueDate: day(5) }));
        await must(call('payments', 'POST', finance, { studentId: asha, enrollmentId: e.enrollment_id, amount: 1500, paymentMethod: 'Cash' }));
        const { eventId } = await must(call('events', 'POST', admin, { kind: 'performance', title: 'Annual Show', eventDate: day(12), entryFee: 300, branchId: main }));
        await must(call('events', 'PUT', admin, { eventId, action: 'participants', participants: [{ studentId: asha }, { studentId: ravi }] }));
        const [entry] = await query<{ invoice_id: string }>(`SELECT invoice_id FROM billing.invoices WHERE student_id = $1 AND idempotency_key LIKE 'event-entry-%'`, [asha]);
        await must(call('payments', 'POST', finance, { studentId: asha, invoiceId: entry.invoice_id, amount: 300, paymentMethod: 'UPI' }));
        // Ravi's entry was refused by the academy: not his event any more
        await query(`UPDATE activities.event_participants SET entry_status = 'rejected' WHERE event_id = $1 AND student_id = $2`, [eventId, ravi]);
        const [pay] = await query<{ payment_id: string }>(`SELECT payment_id FROM billing.payments WHERE student_id = $1 AND invoice_id = $2`, [asha, entry.invoice_id]);
        const r = await must(call('finance', 'POST', finance, { action: 'refund_request', paymentId: pay.payment_id, amount: 300, reason: 'Show cancelled for Asha' }));

        const h = await portal();
        const w = h.wards.find((x: Json) => x.id === asha);
        assert.ok(w.courses.every((c: Json) => c.courseId !== 'general-dues'), 'no pretend "General Academy Tuition" course');
        assert.ok(w.courses.some((c: Json) => c.courseTitle === 'Kathak Basics'));
        assert.ok(w.invoices.some((i: Json) => /Performance Entry/.test(i.designation)), 'the entry fee is still listed (other fees & charges)');
        assert.equal(w.payments.reduce((a: number, p: Json) => a + Number(p.amount), 0), 1800, 'course and entry-fee payments both in the history');
        assert.deepEqual([w.refunds.length, w.refunds[0].refundNumber, w.refunds[0].status], [1, r.refundNumber, 'requested']);
        assert.ok(w.activities.events.some((ev: Json) => ev.eventId === eventId && ev.entryStatus === 'approved'));
        const rv = h.wards.find((x: Json) => x.id === ravi);
        assert.ok(!rv.activities.events.some((ev: Json) => ev.eventId === eventId), 'a refused entry is not the child\'s event');
    });
});

describe('what the parent can ask', () => {
    test('profile correction and fee query reach the academy; only for the parent\'s own children', async () => {
        assert.equal((await act({ action: 'request_profile_update', wardId: asha, field: 'salary', details: 'nothing' })).status, 400);
        assert.equal((await act({ action: 'request_profile_update', wardId: asha, field: 'contact', details: 'no' })).status, 400);
        const ok = await act({ action: 'request_profile_update', wardId: asha, field: 'contact', details: 'New mobile number is 9800003333' });
        assert.equal(ok.status, 200, ok.detail);
        const [note] = await query<{ n: number }>(`SELECT count(*)::int AS n FROM engagement.notifications WHERE tenant_id = $1 AND event_type = 'student.profile_update_requested'`, [tenantId]);
        assert.equal(note.n, 1);
        assert.equal((await act({ action: 'request_profile_update', wardId: asha, field: 'contact', details: 'Someone else child' }, stranger)).status, 404, 'not their child');

        const [kabirInvoice] = await query<{ invoice_id: string }>(`SELECT i.invoice_id FROM billing.invoices i JOIN academics.students s ON s.student_id = i.student_id WHERE s.first_name = 'Kabir' LIMIT 1`);
        const [ashaInvoice] = await query<{ invoice_id: string }>(`SELECT invoice_id FROM billing.invoices WHERE student_id = $1 LIMIT 1`, [asha]);
        if (kabirInvoice) assert.equal((await act({ action: 'payment_query', wardId: asha, invoiceId: kabirInvoice.invoice_id, message: 'About this invoice please' })).status, 404);
        assert.equal((await act({ action: 'payment_query', wardId: asha, message: 'hi' })).status, 400);
        const q = await act({ action: 'payment_query', wardId: asha, invoiceId: ashaInvoice.invoice_id, message: 'I paid by UPI yesterday, still pending' });
        assert.equal(q.status, 200, q.detail);
        const [fq] = await query<{ n: number }>(`SELECT count(*)::int AS n FROM engagement.notifications WHERE tenant_id = $1 AND event_type = 'payment.query'`, [tenantId]);
        assert.equal(fq.n, 1);
        // Staff previewing the portal cannot act as the parent
        assert.equal((await act({ action: 'payment_query', wardId: asha, message: 'From staff preview' }, admin)).status, 403);
    });

    test('a request the academy has not answered can be withdrawn; an answered one cannot', async () => {
        assert.equal((await act({ action: 'request_absence', wardId: asha, fromDate: day(3), toDate: day(4), reason: 'Family function', makeupRequested: true })).status, 200);
        let h = await portal();
        const req = h.absenceRequests.find((r: Json) => r.studentId === asha);
        assert.deepEqual([req.status, req.makeupRequested], ['submitted', true]);
        assert.equal((await act({ action: 'cancel_request', kind: 'absence', wardId: asha, requestId: req.requestId }, stranger)).status, 404);
        assert.equal((await act({ action: 'cancel_request', kind: 'absence', wardId: asha, requestId: req.requestId })).status, 200);
        h = await portal();
        assert.ok(!h.absenceRequests.some((r: Json) => r.requestId === req.requestId));

        assert.equal((await act({ action: 'request_absence', wardId: asha, fromDate: day(6), toDate: day(6), reason: 'Doctor visit' })).status, 200);
        h = await portal();
        const answered = h.absenceRequests.find((r: Json) => r.studentId === asha);
        await query(`UPDATE academics.absence_requests SET status = 'approved' WHERE request_group_id = $1`, [answered.requestId]);
        assert.equal((await act({ action: 'cancel_request', kind: 'absence', wardId: asha, requestId: answered.requestId })).status, 409);

        assert.equal((await act({ action: 'book_advisory', wardId: asha, slotDate: `${day(5)}T16:00`, topic: 'Progress in Kathak' })).status, 200);
        h = await portal();
        const meeting = h.advisoryRequests.find((r: Json) => r.studentId === asha);
        assert.equal((await act({ action: 'cancel_request', kind: 'advisory', wardId: asha, requestId: meeting.bookingId })).status, 200);
        assert.equal((await act({ action: 'cancel_request', kind: 'advisory', wardId: asha, requestId: meeting.bookingId })).status, 409, 'already cancelled');
        assert.equal((await act({ action: 'cancel_request', kind: 'refund', wardId: asha, requestId: meeting.bookingId })).status, 400);
    });
});

describe('account and security', () => {
    test('the parent changes this academy\'s password only', async () => {
        const pw = (body: Json, u: User = parent) => call('auth/change-password', 'POST', u, body);
        assert.equal((await pw({ currentPassword: 'Wrong@12345', newPassword: 'Fresh@Pass42', confirmPassword: 'Fresh@Pass42' })).status, 400);
        assert.equal((await pw({ currentPassword: 'Start@12345', newPassword: 'short', confirmPassword: 'short' })).status, 400);
        assert.equal((await pw({ currentPassword: 'Start@12345', newPassword: 'Fresh@Pass42', confirmPassword: 'Other@Pass42' })).status, 400);
        assert.equal((await pw({ currentPassword: 'Start@12345', newPassword: 'Meera@Pass42', confirmPassword: 'Meera@Pass42' })).status, 400, 'no name in the password');
        const done = await pw({ currentPassword: 'Start@12345', newPassword: 'Fresh@Pass42', confirmPassword: 'Fresh@Pass42' });
        assert.equal(done.status, 200, done.detail);
        const rows = await query<{ account_tenant_id: string; password_hash: string }>(`SELECT account_tenant_id, password_hash FROM identity_app.users WHERE lower(email) = $1`, [PARENT_EMAIL]);
        assert.ok(verifyPassword('Fresh@Pass42', rows.find(r => r.account_tenant_id === tenantId)!.password_hash));
        assert.ok(verifyPassword('Start@12345', rows.find(r => r.account_tenant_id !== tenantId)!.password_hash), 'the other academy keeps its password');
        const login = await routes['auth/login'].POST(new NextRequest('http://localhost/x', { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.9.9.9' }, body: JSON.stringify({ identifier: PARENT_EMAIL, password: 'Fresh@Pass42' }) }));
        assert.equal((await login.json()).data.session.tenantId, tenantId);
    });

    test('parents see only their children; no uploads; notification links name the child', async () => {
        const other = await portal(stranger);
        assert.deepEqual(other.wards.map((w: Json) => w.name), ['Kabir Shah']);
        assert.equal((await call('files/upload-url', 'POST', parent, { filename: 'a.pdf', contentType: 'application/pdf', sizeBytes: 100 })).status, 403);
        await must(call('finance', 'POST', finance, { action: 'send_reminders', invoiceIds: (await query<{ invoice_id: string }>(`SELECT invoice_id FROM billing.invoices WHERE student_id = $1 AND balance_amount > 0 LIMIT 1`, [asha])).map(r => r.invoice_id) }));
        const [link] = await query<{ link: string }>(`SELECT link FROM engagement.notifications WHERE tenant_id = $1 AND event_type LIKE 'invoice.%.parent' ORDER BY created_at DESC LIMIT 1`, [tenantId]);
        assert.match(link.link, new RegExp(`^/portal\\?page=fees&focus=[0-9a-f-]+&ward=${asha}$`));
    });
});
