// Server-side validation of the finance forms (fee heads, fee plans, payments, invoice cycles), achievements, ID cards
// and the audit report. Always runs on a throw-away in-memory database; DATABASE_URL is ignored on purpose.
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
const { todayIn } = await import('@/lib/api/validate');
const route = (path: string): Promise<any> => import(`@/app/api/v1/${path}/route`); // eslint-disable-line @typescript-eslint/no-explicit-any
const api = Object.fromEntries(await Promise.all(['fees', 'payments', 'invoices', 'achievements', 'id-cards', 'reports'].map(async p => [p, await route(p)] as const)));

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
let tenantId = '', branch = '', admin = '', student = '', invoice = '';

async function call(path: string, method: string, opts: { body?: Json; search?: string; key?: string } = {}) {
    const token = signToken({ sub: admin, name: 'Admin', tid: tenantId, role: 'TenantAdmin', bid: null, pa: false });
    const res = await api[path][method](new NextRequest(`http://localhost/x${opts.search ?? ''}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(opts.key ? { 'idempotency-key': opts.key } : {}) },
        ...(opts.body ? { body: JSON.stringify(opts.body) } : {}),
    }));
    const json: Json = await res.json();
    return { status: res.status as number, data: json.data, detail: json.detail as string };
}
async function must(p: ReturnType<typeof call>) {
    const r = await p;
    assert.ok(r.status < 300, `${r.status} ${r.detail}`);
    return r.data;
}
/** Asserts a 400 whose message mentions `text`. */
async function refused(p: ReturnType<typeof call>, text: string | RegExp, status = 400) {
    const r = await p;
    assert.equal(r.status, status, `expected ${status}, got ${r.status} ${r.detail}`);
    if (typeof text === 'string') assert.ok(r.detail?.includes(text), `"${r.detail}" should mention "${text}"`);
    else assert.match(r.detail ?? '', text);
}
const shift = (days: number) => new Date(Date.parse(`${todayIn()}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const long = (n: number) => 'x'.repeat(n);

before(async () => {
    await applyScripts(['migrations', 'functions']);
    const t = await callFn<{ tenantId: string; branchId: string }>('tenant.fn_tenant_create', 'Finance Academy', 'finance', 'Tuition', 'INR', 'Asia/Kolkata', 'Enterprise', null, null, null, randomUUID());
    tenantId = t.tenantId; branch = t.branchId;
    const [u] = await query<{ user_id: string }>(`INSERT INTO identity_app.users (email, full_name, password_hash) VALUES ('admin@fin.test', 'Admin', 'x') RETURNING user_id`);
    admin = u.user_id;
    await query(`INSERT INTO tenant.memberships (tenant_id, user_id, role) VALUES ($1, $2, 'TenantAdmin')`, [tenantId, admin]);
    const [c] = await query<{ course_id: string }>(
        `INSERT INTO academics.courses (tenant_id, title, code, category, tuition_amount, duration_months, branch_id) VALUES ($1, 'Maths', 'MATHS', 'T', 1000, 12, $2) RETURNING course_id`, [tenantId, branch]);
    const [b] = await query<{ batch_id: string }>(`INSERT INTO academics.batches (tenant_id, course_id, branch_id, name, start_date) VALUES ($1, $2, $3, 'M1', CURRENT_DATE) RETURNING batch_id`, [tenantId, c.course_id, branch]);
    const s = await callFn<{ studentId: string }>('academics.fn_student_create', tenantId, 'Asha', 'Test', 'asha@fin.test', null, '2012-01-01', null, null, null, b.batch_id, branch, admin);
    student = s.studentId;
    const [e] = await query<{ enrollment_id: string }>(`SELECT enrollment_id FROM academics.enrollments WHERE student_id = $1`, [student]);
    [{ invoice_id: invoice }] = await query<{ invoice_id: string }>(`INSERT INTO billing.invoices (tenant_id, invoice_number, student_id, enrollment_id, billing_period, subtotal_amount, total_amount, balance_amount, due_date, designation)
        VALUES ($1, 'INV-1', $2, $3, 'x', 5000, 5000, 5000, CURRENT_DATE + 5, 'Term fee') RETURNING invoice_id`, [tenantId, student, e.enrollment_id]);
});
after(closeDb);

test('fee head: name, code format, description, branches and duplicate code', async () => {
    const head = (body: Json) => call('fees', 'POST', { body: { type: 'fee_head', feeType: 'fixed', frequency: 'one-time', ...body } });
    await refused(head({ code: 'FH-1', name: '   ' }), 'Fee head name is required');
    await refused(head({ code: 'FH-1', name: 'x' }), 'at least 2 characters');
    await refused(head({ code: 'FH-1', name: long(151) }), '150 characters or fewer');
    await refused(head({ code: 'FH_1', name: 'Tuition' }), 'letters, numbers and hyphens');
    await refused(head({ code: 'F', name: 'Tuition' }), '2–20 characters');
    await refused(head({ code: long(21).toUpperCase(), name: 'Tuition' }), '2–20 characters');
    await refused(head({ code: 'FH-1', name: 'Tuition', description: long(501) }), 'Description must be 500');
    await refused(head({ code: 'FH-1', name: 'Tuition', branchIds: ['north'] }), 'Branch is not a valid id');
    await refused(head({ code: 'FH-1', name: 'Tuition', branchIds: [randomUUID()] }), 'branches were not found');

    const created = await must(head({ code: ' fh-tui ', name: '  Monthly   Tuition ', description: ' Per month ', branchIds: [branch] }));
    const [row] = await query<Json>(`SELECT code, name, description FROM billing.fee_heads WHERE fee_head_id = $1`, [created.feeHeadId]);
    assert.deepEqual(row, { code: 'FH-TUI', name: 'Monthly Tuition', description: 'Per month' });
    await refused(head({ code: 'FH-TUI', name: 'Another' }), 'A fee head with this code already exists', 409);

    // Update: same rules; a code saved before the format rule may be kept, but not changed to a bad one
    const [legacy] = await query<{ fee_head_id: string }>(`INSERT INTO billing.fee_heads (tenant_id, code, name) VALUES ($1, 'OLD_CODE', 'Legacy') RETURNING fee_head_id`, [tenantId]);
    const put = (body: Json) => call('fees', 'PUT', { body: { type: 'fee_head', feeType: 'fixed', frequency: 'one-time', ...body } });
    await must(put({ feeHeadId: legacy.fee_head_id, code: 'OLD_CODE', name: 'Legacy fee' }));
    await refused(put({ feeHeadId: legacy.fee_head_id, code: 'NEW CODE', name: 'Legacy fee' }), 'letters, numbers and hyphens');
    await refused(put({ feeHeadId: legacy.fee_head_id, code: 'FH-TUI', name: 'Legacy fee' }), 'already exists', 409);
    await refused(put({ feeHeadId: legacy.fee_head_id, code: 'OLD_CODE', name: ' ' }), 'Fee head name is required');
    await refused(put({ feeHeadId: 'nope', code: 'OLD_CODE', name: 'Legacy' }), 'not a valid id');
    await refused(put({ feeHeadId: randomUUID(), code: 'OLD_CODE', name: 'Legacy' }), 'Fee head not found', 404);
});

test('fee plan: name, items, discounts, dates and schedule', async () => {
    const h1 = (await must(call('fees', 'POST', { body: { type: 'fee_head', code: 'PL-A', name: 'Plan A' } }))).feeHeadId;
    const h2 = (await must(call('fees', 'POST', { body: { type: 'fee_head', code: 'PL-B', name: 'Plan B' } }))).feeHeadId;
    // Inactive plans, so the one-active-plan-per-scope rule does not get in the way
    const base = { type: 'fee_plan', name: 'Standard', isActive: false, items: [{ feeHeadId: h1, amount: 1000 }, { feeHeadId: h2, amount: 500.5 }] };
    const plan = (extra: Json) => call('fees', 'POST', { body: { ...base, ...extra } });

    await refused(plan({ name: 'x' }), 'at least 2 characters');
    await refused(plan({ name: long(151) }), '150 characters or fewer');
    await refused(plan({ items: [] }), 'at least one fee head');
    await refused(plan({ items: undefined }), 'at least one fee head');
    await refused(plan({ items: [{ feeHeadId: h1, amount: 0 }] }), 'at least 0.01');
    await refused(plan({ items: [{ feeHeadId: h1, amount: 10.005 }] }), 'at most 2 decimal places');
    await refused(plan({ items: [{ feeHeadId: h1, amount: 100_000_000 }] }), 'at most 99999999.99');
    await refused(plan({ items: [{ feeHeadId: h1, amount: 10 }, { feeHeadId: h1, amount: 20 }] }), 'only once');
    await refused(plan({ items: [{ feeHeadId: 'x', amount: 10 }] }), 'not a valid id');
    await refused(plan({ discountType: 'percent', discountPercent: 101 }), 'at most 100');
    await refused(plan({ discountType: 'percent', discountPercent: -1 }), 'at least 0');
    await refused(plan({ discountType: 'percent', discountPercent: 12.345 }), 'at most 2 decimal places');
    await refused(plan({ discountType: 'flat', discountAmount: 1500.51 }), 'more than the plan total');
    await refused(plan({ discountType: 'flat', discountAmount: -5 }), 'at least 0');
    await refused(plan({ effectiveStartDate: '2026-02-30' }), 'valid date');
    await refused(plan({ effectiveStartDate: '2026-06-01', effectiveEndDate: '2026-05-31' }), 'on or after the start date');
    await refused(plan({ paymentMode: 'installment', installmentCount: 'abc' }), 'must be a number');
    await refused(plan({ paymentMode: 'installment', installmentCount: 1 }), 'at least 2');
    await refused(plan({ paymentMode: 'installment', installmentCount: 37 }), 'at most 36');
    await refused(plan({ paymentMode: 'installment', installmentCount: 2.5 }), 'whole number');
    await refused(plan({ dueDayOfMonth: 29 }), 'at most 28');
    await refused(plan({ dueDayOfMonth: 0 }), 'at least 1');

    const ok = await must(plan({ name: ' Standard  Plan ', discountType: 'percent', discountPercent: 12.5, paymentMode: 'installment', installmentCount: 4, dueDayOfMonth: 28,
        effectiveStartDate: '2026-06-01', effectiveEndDate: '2026-06-01' }));
    const [row] = await query<Json>(`SELECT name, discount_percent::text, installment_count, due_day_of_month FROM billing.fee_plans WHERE plan_id = $1`, [ok.planId]);
    assert.deepEqual(row, { name: 'Standard Plan', discount_percent: '12.50', installment_count: 4, due_day_of_month: 28 });
    // A flat discount equal to the plan total is allowed
    await must(plan({ name: 'Full waiver', discountType: 'flat', discountAmount: 1500.5 }));

    // Update: same checks; without items the flat discount is measured against the stored items
    const put = (extra: Json) => call('fees', 'PUT', { body: { type: 'fee_plan', planId: ok.planId, name: 'Standard Plan', isActive: false, ...extra } });
    await refused(put({ discountType: 'flat', discountAmount: 2000 }), 'more than the plan total');
    await refused(put({ discountType: 'percent', discountPercent: 150 }), 'at most 100');
    await refused(put({ items: [] }), 'at least one fee head');
    await refused(put({ items: [{ feeHeadId: h1, amount: 5 }, { feeHeadId: h1, amount: 6 }] }), 'only once');
    await refused(put({ installmentCount: 40 }), 'at most 36');
    await refused(put({ effectiveEndDate: '2026-05-01' }), 'on or after the start date');
    await refused(put({ name: ' ' }), 'Plan name is required');
    await refused(put({ planId: 'abc' }), 'not a valid id');
    await must(put({ discountType: 'flat', discountAmount: 1500.5 }));
    await must(put({ items: [{ feeHeadId: h1, amount: 99.99 }], discountType: 'percent', discountPercent: 0 }));
    const items = await query<Json>(`SELECT amount::text FROM billing.fee_plan_items WHERE plan_id = $1`, [ok.planId]);
    assert.deepEqual(items, [{ amount: '99.99' }]);
});

test('record payment: ids, method, reference, date and amount', async () => {
    const pay = (extra: Json) => call('payments', 'POST', { key: randomUUID(), body: { studentId: student, invoiceId: invoice, amount: 100, paymentMethod: 'Cash', ...extra } });
    await refused(pay({ studentId: 'abc' }), 'Student is not a valid id');
    await refused(pay({ invoiceId: 'abc' }), 'Invoice is not a valid id');
    await refused(pay({ enrollmentId: '123' }), 'Enrollment is not a valid id');
    await refused(pay({ paymentMethod: 'Gold' }), 'Payment method must be one of');
    await refused(pay({ paymentReference: long(101) }), 'Payment reference must be 100 characters or fewer');
    await refused(pay({ paymentDate: '2026-13-01' }), 'valid date');
    await refused(pay({ paymentDate: shift(3) }), 'cannot be in the future');
    await refused(pay({ paymentDate: shift(-400) }), 'more than a year ago');
    await refused(pay({ amount: 10.555 }), 'at most two decimals');
    await refused(pay({ amount: 0 }), 'positive payment amount');

    const r = await must(pay({ paymentReference: ` ${long(100)} `, paymentDate: shift(-30), paymentMethod: 'Bank Transfer', amount: 250.25 }));
    assert.equal(r.receipts.length, 1);
    const [row] = await query<Json>(`SELECT payment_reference, payment_method, amount::text FROM billing.payments WHERE payment_id = $1`, [r.receipts[0].paymentId]);
    assert.deepEqual(row, { payment_reference: long(100), payment_method: 'Bank Transfer', amount: '250.25' });
    // Methods of the Invoices page and a missing method (Cash) still work
    await must(pay({ paymentMethod: 'BankWire', amount: 1 }));
    await must(pay({ paymentMethod: undefined, amount: 1 }));
});

test('invoice cycle date', async () => {
    const run = (cycleDate: unknown) => call('invoices', 'POST', { key: randomUUID(), body: { cycleDate } });
    await refused(run('2026-02-30'), 'valid date');
    await refused(run('soon'), 'valid date');
    await refused(run(shift(60)), 'more than 31 days ahead');
    await must(run(todayIn()));
});

test('achievements: create applies the same checks as edit', async () => {
    const base = { studentId: student, title: 'State Gold', category: 'Competition', level: 'State', visibility: 'public', awardDate: shift(-1), issuer: 'State Board' };
    const add = (extra: Json) => call('achievements', 'POST', { body: { ...base, ...extra } });
    await refused(add({ studentId: 'abc' }), 'Student is not a valid id');
    await refused(add({ title: ' ' }), 'Achievement title is required');
    await refused(add({ title: 'x' }), 'at least 2 characters');
    await refused(add({ title: long(201) }), '200 characters or fewer');
    await refused(add({ category: long(101) }), '100 characters or fewer');
    await refused(add({ level: 'Galactic' }), 'Level must be one of');
    await refused(add({ visibility: 'everyone' }), 'Visibility must be one of');
    await refused(add({ awardDate: undefined }), 'Award date is required');
    await refused(add({ awardDate: shift(5) }), "can't be in the future");
    await refused(add({ issuer: '' }), 'Awarding body is required');
    await refused(add({ issuer: long(151) }), '150 characters or fewer');
    await refused(add({ grade: long(51) }), '50 characters or fewer');
    await refused(add({ remarks: long(2001) }), '2000 characters or fewer');

    const created = await must(add({ title: '  State   Gold ', grade: ' 1st ', remarks: '' }));
    const [row] = await query<Json>(`SELECT title, grade, remarks, issuer FROM engagement.achievements WHERE achievement_id = $1`, [created.achievementId]);
    assert.deepEqual(row, { title: 'State Gold', grade: '1st', remarks: null, issuer: 'State Board' });
});

test('ID cards: academic session, expiry date and reasons', async () => {
    const gen = (extra: Json) => call('id-cards', 'POST', { body: { action: 'generate', studentId: student, ...extra } });
    await refused(gen({ studentId: 'abc' }), 'Student is not a valid id');
    await refused(gen({ academicSession: 'next year' }), 'Academic session must look like 2026-27');
    await refused(gen({ academicSession: '2026-25' }), 'Academic session must look like 2026-27');
    await refused(gen({ academicSession: long(41) }), '40 characters or fewer');
    await refused(gen({ expiryDate: '2027-02-30' }), 'Expiry date must be a valid date');
    await refused(gen({ expiryDate: todayIn() }), 'Expiry date must be after today');
    await refused(gen({ action: 'replace', reason: long(251) }), 'Reason must be 250 characters or fewer');
    await refused(call('id-cards', 'POST', { body: { action: 'bulk', academicSession: '20-21' } }), 'Academic session must look like');

    const r = await must(gen({ academicSession: '2026-27', expiryDate: shift(200) }));
    assert.equal(r.card.academicSession, '2026-27');
    assert.equal(r.card.expiryDate, shift(200));
    await must(gen({ academicSession: '2099-00' }));
    await must(gen({ academicSession: '2026-2027' }));

    await refused(call('id-cards', 'PATCH', { body: { cardId: r.card.cardId, status: 'suspended', reason: long(251) } }), 'Reason must be 250 characters or fewer');
    await refused(call('id-cards', 'PATCH', { body: { cardId: 'abc', status: 'suspended' } }), 'not a valid id');
    await must(call('id-cards', 'PATCH', { body: { cardId: r.card.cardId, status: 'suspended', reason: 'Fee hold' } }));
});

test('audit report: limit and offset are whole numbers', async () => {
    const audit = (search: string) => call('reports', 'GET', { search: `?type=audit${search}` });
    await refused(audit('&limit=abc'), 'Limit must be a number');
    await refused(audit('&limit=1.5'), 'Limit must be a whole number');
    await refused(audit('&offset=-1'), 'Offset must be at least 0');
    await refused(audit('&offset=99999999'), 'Offset must be at most');
    await must(audit('&limit=500&offset=0'));
    await must(audit(''));
});

test('QA B-15, B-11: payment amounts are plain numbers; tomorrow is refused; today keeps the real time', async () => {
    const pay = (extra: Json) => call('payments', 'POST', { key: randomUUID(), body: { studentId: student, invoiceId: invoice, amount: 1, paymentMethod: 'Cash', ...extra } });
    await refused(pay({ amount: '1e1' }), 'Payment amount must be a number');
    await refused(pay({ amount: '0x10' }), 'Payment amount must be a number');
    await refused(pay({ amount: [5] }), 'Payment amount must be a number');
    await refused(pay({ paymentDate: shift(1) }), 'cannot be in the future');
    const r = await must(pay({ amount: '2.50', paymentDate: todayIn() }));
    const [row] = await query<{ amount: string; created_at: Date }>(`SELECT amount::text, created_at FROM billing.payments WHERE payment_id = $1`, [r.receipts[0].paymentId]);
    assert.equal(row.amount, '2.50');
    assert.ok(Math.abs(Date.now() - new Date(row.created_at).getTime()) < 120_000, 'a payment dated today is stamped with the time it was recorded');
    const back = await must(pay({ paymentDate: shift(-3) }));
    const [old] = await query<{ created_at: Date }>(`SELECT created_at FROM billing.payments WHERE payment_id = $1`, [back.receipts[0].paymentId]);
    assert.equal(new Date(old.created_at).toISOString(), `${shift(-3)}T12:00:00.000Z`, 'a back-dated payment keeps its calendar day');
});
