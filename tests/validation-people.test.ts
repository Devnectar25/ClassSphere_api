// Server-side form rules for students and guardians, driven through the real route handlers.
// Always runs on a throw-away in-memory database; DATABASE_URL is ignored on purpose.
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
const students = await import('@/app/api/v1/students/route');
const guardians = await import('@/app/api/v1/guardians/route');

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
let tenantId = '', branch = '', otherBranch = '', admin = '';
let n = 0;
const B: Record<string, { course: string; batch: string }> = {};

async function call(route: Json, method: string, body: Json) {
    const token = signToken({ sub: admin, name: 'Admin', tid: tenantId, role: 'TenantAdmin', bid: null, pa: false });
    const res = await route[method](new NextRequest('http://localhost/x', {
        method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    }));
    const json: Json = await res.json();
    return { status: res.status as number, data: json.data, detail: json.detail as string };
}
const expect = async (p: ReturnType<typeof call>, status: number, detail?: RegExp) => {
    const r = await p;
    assert.equal(r.status, status, `${r.status} ${r.detail}`);
    if (detail) assert.match(r.detail, detail);
    return r;
};
const day = (offset: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(Date.now() + offset * 864e5));
async function batch(name: string, opts: { course?: string; branchId?: string; capacity?: number; start?: number } = {}) {
    const course = opts.course ?? (await query<{ course_id: string }>(
        `INSERT INTO academics.courses (tenant_id, title, code, category, tuition_amount, duration_months, branch_id) VALUES ($1, $2, $2, 'T', 1000, 12, $3) RETURNING course_id`,
        [tenantId, `C-${name}`, opts.branchId ?? branch]))[0].course_id;
    const [b] = await query<{ batch_id: string }>(`INSERT INTO academics.batches (tenant_id, course_id, branch_id, name, start_date, capacity) VALUES ($1, $2, $3, $4, $5, $6) RETURNING batch_id`,
        [tenantId, course, opts.branchId ?? branch, name, day(opts.start ?? -30), opts.capacity ?? 30]);
    B[name] = { course, batch: b.batch_id };
}
const pupil = (first = 'Asha', email = `kid${++n}@t.test`, batchId: string | null = null) =>
    callFn<{ studentId: string }>('academics.fn_student_create', tenantId, first, 'Test', email, null, '2012-01-01', null, null, null, batchId, branch, admin).then(s => s.studentId);
const studentsByEmail = async (email: string) => (await query(`SELECT 1 FROM academics.students WHERE tenant_id = $1 AND email = $2`, [tenantId, email])).length;
const register = (extra: Json = {}) => call(students, 'POST', { firstName: 'Ravi', lastName: 'Kumar', email: `reg${++n}@t.test`, branchId: branch, ...extra });

before(async () => {
    await applyScripts(['migrations', 'functions']);
    const t = await callFn<{ tenantId: string; branchId: string }>('tenant.fn_tenant_create', 'Rules Academy', 'rules', 'Tuition', 'INR', 'Asia/Kolkata', 'Enterprise', null, null, null, randomUUID());
    tenantId = t.tenantId; branch = t.branchId;
    [{ branch_id: otherBranch }] = await query<{ branch_id: string }>(`INSERT INTO tenant.branches (tenant_id, name, code) VALUES ($1, 'Other', 'O') RETURNING branch_id`, [tenantId]);
    const [u] = await query<{ user_id: string }>(`INSERT INTO identity_app.users (email, full_name, password_hash) VALUES ('admin@t.test', 'Admin', 'x') RETURNING user_id`);
    admin = u.user_id;
    await query(`INSERT INTO tenant.memberships (tenant_id, user_id, role) VALUES ($1, $2, 'TenantAdmin')`, [tenantId, admin]);
    await batch('A1'); await batch('A2', { course: B.A1.course }); await batch('Full', { capacity: 1 }); await batch('Far', { branchId: otherBranch });
    await batch('Soon', { start: 20 });
    await pupil('Seat', `seat@t.test`, B.Full.batch);
});
after(closeDb);

test('registration: names, email, mobile, country code and photo follow one rule set', async () => {
    await expect(register({ firstName: 'A'.repeat(101) }), 400, /First name must be 100 characters or fewer/);
    await expect(register({ lastName: 'K2' }), 400, /Last name must be at least 2 characters and contain only letters/);
    await expect(register({ email: 'ravi@mail..com' }), 400, /valid email address/);
    await expect(register({ email: `${'a'.repeat(250)}@t.test` }), 400, /valid email address/);
    await expect(register({ phone: '9876543210', countryCode: '91' }), 400, /country code/);
    await expect(register({ phone: '9999999999', countryCode: '+91' }), 400, /mobile number/);
    await expect(register({ photo: 'data:image/gif;base64,R0lGOD' }), 400, /PNG, JPG, or WebP/);
    const big = `data:image/png;base64,${'A'.repeat(Math.ceil(2 * 1024 * 1024 * 4 / 3) + 8)}`;
    await expect(register({ photo: big }), 400, /2 MB or smaller/);
    const ok = await expect(register({ phone: '+91 9876543210', countryCode: '+91', photo: 'data:image/png;base64,iVBORw0KGgo=' }), 201);
    assert.ok(ok.data.studentId);
});

test('registration: an existing guardian is checked before the student is saved', async () => {
    const email = `link${++n}@t.test`;
    await expect(register({ email, guardian: { mode: 'existing', guardianId: 'nope' } }), 400, /Guardian is not a valid id/);
    await expect(register({ email, guardian: { mode: 'existing', guardianId: randomUUID() } }), 404, /guardian was not found/);
    assert.equal(await studentsByEmail(email), 0, 'nothing saved');

    const sibling = await pupil();
    const parent = await callFn<{ guardianId: string }>('academics.fn_guardian_create', tenantId, 'Mala', 'Test', 'Mother', '+91 9800000001', `mala${++n}@t.test`, [sibling], admin);
    const parentEmail = (await query<{ email: string }>(`SELECT email FROM academics.guardians WHERE guardian_id = $1`, [parent.guardianId]))[0].email;
    // A new parent record with the email of a known parent is refused; linking the known parent works
    const newParent = { mode: 'new', firstName: 'Mala', lastName: 'Test', relationship: 'Mother', email: parentEmail.toUpperCase(), phone: '+91 9800000002', countryCode: '+91' };
    // Registration names the parent and points to Step 2 (message improved after this test was written)
    await expect(register({ email, guardian: newParent }), 409, /A parent \(.+\) with email ".+" already exists\. Use "Link Existing Guardian" in Step 2 to link this student to them\./);
    assert.equal(await studentsByEmail(email), 0);
    await expect(register({ email, guardian: { ...newParent, email: `x${++n}@t.test`, relationship: 'Boss' } }), 400, /relationship/);
    await expect(register({ email, guardian: { ...newParent, email: `x${++n}@t.test`, firstName: 'M'.repeat(101) } }), 400, /Guardian first name must be 100 characters/);
    await expect(register({ email, guardian: { mode: 'existing', guardianId: parent.guardianId } }), 201);
    const links = await query(`SELECT 1 FROM academics.student_guardian_links WHERE guardian_id = $1`, [parent.guardianId]);
    assert.equal(links.length, 2);
});

test('registration: discount, initial payment, payment method, reference and kit fee', async () => {
    const fee = (extra: Json) => ({
        courseId: B.A1.course, batchId: B.A1.batch,
        feeStructure: { courseId: B.A1.course, paymentType: 'one_time', courseFee: 1000, discountAmount: 0, finalFee: 1000, installments: [{ installmentNumber: 1, dueDate: day(0), amount: 1000 }], ...extra },
    });
    const email = `pay${++n}@t.test`;
    await expect(register({ email, ...fee({ discountAmount: 1500 }) }), 400, /Discount cannot exceed the course fee/);
    await expect(register({ email, ...fee({ initialPayment: { amount: 1200, paymentMethod: 'Cash' } }) }), 400, /^Initial payment cannot exceed the final fee\.$/);
    await expect(register({ email, ...fee({ initialPayment: { amount: 100, paymentMethod: 'Bitcoin' } }) }), 400, /Payment method must be one of/);
    await expect(register({ email, ...fee({ initialPayment: { amount: 100, paymentMethod: 'UPI', paymentReference: 'R'.repeat(101) } }) }), 400, /Payment reference must be 100/);
    await expect(register({ email, ...fee({}), welcomeKit: { selected: true, templateName: 'Kit', kitFeeMode: 'Charged separately', kitFee: 10.125 } }), 400, /2 decimal places/);
    assert.equal(await studentsByEmail(email), 0, 'a refused fee saves no student');

    const made = await expect(register({ email, ...fee({ initialPayment: { amount: 400, paymentMethod: 'UPI', paymentReference: 'TXN-1' } }) }), 201);
    const [pay] = await query<{ amount: string; payment_method: string; payment_reference: string }>(
        `SELECT amount::text, payment_method, payment_reference FROM billing.payments WHERE student_id = $1`, [made.data.studentId]);
    assert.deepEqual([Number(pay.amount), pay.payment_method, pay.payment_reference], [400, 'UPI', 'TXN-1']);
});

test('edit student: the registration rules, a listed status and the same duplicate check', async () => {
    const id = await pupil('Gita', `gita${++n}@t.test`, B.A1.batch);
    const edit = (extra: Json) => call(students, 'PUT', { studentId: id, firstName: 'Gita', lastName: 'Test', email: `gita-e${n}@t.test`, status: 'active', ...extra });
    await expect(edit({ firstName: 'G1ta' }), 400, /First name must be at least 2 characters and contain only letters/);
    await expect(edit({ lastName: 'T'.repeat(101) }), 400, /100 characters or fewer/);
    await expect(edit({ email: 'gita@' }), 400, /valid email address/);
    await expect(edit({ phone: '+91 12345' }), 400, /10-digit mobile number/);
    await expect(edit({ status: 'suspended' }), 400, /Status must be Active, On-Hold, Inquiry, Completed or Withdrawn/);
    await expect(edit({ enrollmentNumber: 'BAD ID!' }), 400, /Student ID must be 2 to 30/);
    await expect(edit({ photo: 'http://example.com/a.png' }), 400, /https:\/\//);
    await expect(edit({ photo: 'data:image/svg+xml;base64,PHN2Zz4=' }), 400, /PNG, JPG, or WebP/);
    await expect(edit({ photo: 'https://cdn.example.com/a.png', phone: '+91 9876500001', status: 'on-hold' }), 200);

    const twin = await pupil('Hari', `hari${++n}@t.test`);
    const [gita] = await query<{ email: string }>(`SELECT email FROM academics.students WHERE student_id = $1`, [id]);
    await expect(call(students, 'PUT', { studentId: twin, firstName: 'Gita', lastName: 'Test', email: gita.email }), 409, /already registered/);
});

test('edit student: a new batch gets the add-course checks', async () => {
    const id = await pupil('Ira', `ira${++n}@t.test`, B.A1.batch);
    const edit = (batchId: string, extra: Json = {}) => call(students, 'PUT', { studentId: id, firstName: 'Ira', lastName: 'Test', email: `ira${n}@t.test`, batchId, ...extra });
    await expect(edit(B.A1.batch), 200, undefined); // keeping the current batch needs no checks
    await expect(edit(B.Full.batch), 400, /maximum capacity/);
    await expect(edit(B.Far.batch), 400, /does not belong to the student's branch/);
    await expect(edit(B.A2.batch), 409, /already actively enrolled in this course/);
    await expect(edit(B.A2.batch, { courseId: B.Far.course }), 400, /belongs to a different course/);
    assert.equal((await query(`SELECT 1 FROM academics.enrollments WHERE student_id = $1`, [id])).length, 1, 'no enrollment added');
});

test('add course: the enrollment date is a real date, not in the future and not before a running batch', async () => {
    const id = await pupil('Jay', `jay${++n}@t.test`);
    const add = (name: string, enrollmentDate: string) => call(students, 'POST', { action: 'add-course', studentId: id, branchId: branch, courseId: B[name].course, batchId: B[name].batch, enrollmentDate });
    await expect(add('A1', '2026-02-30'), 400, /valid date/);
    await expect(add('A1', day(2)), 400, /cannot be in the future/);
    await expect(add('A1', day(-60)), 400, /before the batch start date/);
    await expect(add('Soon', day(0)), 201); // an upcoming batch may be joined ahead of its start
    await expect(add('A1', day(-10)), 201);
});

test('welcome kit fee on PATCH: at most 2 decimals and a sane maximum', async () => {
    const id = await pupil();
    const kit = (kitFee: unknown) => call(students, 'PATCH', { studentId: id, selected: true, templateName: 'Kit', kitFeeMode: 'Charged separately', kitFee });
    await expect(kit(12.345), 400, /2 decimal places/);
    await expect(kit(5000000), 400, /at most 1000000/);
    await expect(kit('abc'), 400, /must be a number/);
    await expect(kit(99.5), 200);
});

test('guardians: the Add / Edit parent rules on the server, one parent per email, friendly sign-in clash', async () => {
    const kid = await pupil();
    const add = (extra: Json) => call(guardians, 'POST', { firstName: 'Neha', lastName: 'Rao', relationship: 'Mother', phone: '+91 9811111111', email: `neha${++n}@t.test`, studentIds: [kid], ...extra });
    await expect(add({ firstName: 'N' }), 400, /First name must be at least 2 characters/);
    await expect(add({ lastName: 'R'.repeat(101) }), 400, /100 characters or fewer/);
    await expect(add({ email: 'neha@t' }), 400, /valid email address/);
    await expect(add({ phone: '12345' }), 400, /valid phone number/);
    await expect(add({ relationship: 'Boss' }), 400, /Relationship must be one of/);
    await expect(add({ relationship: 'R'.repeat(51) }), 400, /50 characters or fewer/);
    await expect(add({ studentIds: ['abc'] }), 400, /not a valid id/);
    await expect(add({ studentIds: [] }), 400, /at least one linked student/);

    const first = await expect(add({ email: 'Mother@T.test' }), 201);
    await expect(add({ email: 'mother@t.test' }), 409, /^A parent with this email already exists\. Link the student to them instead\.$/);

    const second = await expect(add({ email: `other${++n}@t.test`, relationship: undefined }), 201);
    const put = (guardianId: string, extra: Json) => call(guardians, 'PUT', { guardianId, firstName: 'Neha', lastName: 'Rao', relationship: 'Mother', phone: '+91 9811111111', email: `put${++n}@t.test`, studentIds: [kid], ...extra });
    await expect(put(second.data.guardianId, { email: 'mother@t.test' }), 409, /A parent with this email already exists/);
    await expect(put(second.data.guardianId, { firstName: 'N3ha' }), 400, /only letters/);
    await expect(put(second.data.guardianId, { relationship: 'Parent' }), 200); // the default saved value stays valid
    await expect(put('not-a-uuid', {}), 400, /not a valid id/);

    // With a portal login, the email may be one a staff sign-in of this academy uses (a separate account, 045_account_contexts):
    // the parent's own sign-in follows it, and the staff sign-in is not changed
    await expect(call(await import('@/app/api/v1/guardians/portal-access/route'), 'POST', { guardianId: first.data.guardianId }), 200);
    await expect(put(first.data.guardianId, { email: 'admin@t.test' }), 200);
    const signIns = await query<{ account_portal: string | null }>(`SELECT account_portal FROM identity_app.users WHERE lower(email) = 'admin@t.test' ORDER BY account_portal NULLS FIRST`);
    assert.deepEqual(signIns.map(s => s.account_portal), [null, 'parent']);
    await expect(put(first.data.guardianId, { email: `moved${++n}@t.test` }), 200);
});

/** A request as another member of the academy (role, branch); the membership is created on first use. */
async function callAs(who: { id: string; role: string; branch?: string | null }, route: Json, method: string, body?: Json, search = '') {
    const token = signToken({ sub: who.id, name: who.role, tid: tenantId, role: who.role as Json, bid: who.branch ?? null, pa: false });
    const res = await route[method](new NextRequest(`http://localhost/x${search}`, {
        method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
    }));
    const json: Json = await res.json();
    return { status: res.status as number, data: json.data, detail: json.detail as string };
}
async function member(role: string, branchId: string | null, assignments: Json = null) {
    const [u] = await query<{ user_id: string }>(`INSERT INTO identity_app.users (email, full_name, password_hash) VALUES ($1, $2, 'x') RETURNING user_id`, [`${role.toLowerCase()}${++n}@t.test`, `${role} User`]);
    await query(`INSERT INTO tenant.memberships (tenant_id, user_id, role, branch_id, profile) VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [tenantId, u.user_id, role, branchId, JSON.stringify(assignments ? { assignments } : {})]);
    return { id: u.user_id, role, branch: role === 'TenantAdmin' ? null : branchId };
}
const latestInvoice = async (studentId: string) => (await query<{ total_amount: string; paid_amount: string; status: string }>(
    `SELECT total_amount::text, paid_amount::text, status FROM billing.invoices WHERE tenant_id = $1 AND student_id = $2 ORDER BY created_at DESC LIMIT 1`, [tenantId, studentId]))[0];
const paymentsOf = async (studentId: string) => (await query(`SELECT 1 FROM billing.payments WHERE tenant_id = $1 AND student_id = $2`, [tenantId, studentId])).length;

test('fees: only roles with billing.write record a payment, set the fee or void an invoice (QA-A-01 / B-03)', async () => {
    const desk = await member('Staff', branch, { courseIds: [], batchIds: [B.A1.batch] });
    const reg = (extra: Json) => callAs(desk, students, 'POST', { firstName: 'Desk', lastName: 'Kid', email: `desk${++n}@t.test`, branchId: branch, batchId: B.A1.batch, courseId: B.A1.course, ...extra });
    // Registration: "paid" at a typed amount is refused before anything is saved
    const refusedEmail = `paid${++n}@t.test`;
    const paid = await reg({ email: refusedEmail, feeStatus: 'paid', feeAmount: 1 });
    assert.equal(paid.status, 403, `${paid.status} ${paid.detail}`);
    assert.match(paid.detail, /recording a payment/);
    assert.equal(await studentsByEmail(refusedEmail), 0, 'no half-saved student');
    await expect(reg({ feeStructure: { courseId: B.A1.course, discountAmount: 200, finalFee: 800 } }), 403, /discount/);
    await expect(reg({ feeStructure: { courseId: B.A1.course, finalFee: 1000, initialPayment: { amount: 1000, paymentMethod: 'Cash' } } }), 403, /recording a payment/);
    // "Pending" raises the course's own fee, whatever amount the form sends
    const created = await expect(reg({ feeStatus: 'pending', feeAmount: 1 }), 201);
    const kid = created.data.studentId as string;
    assert.deepEqual(await latestInvoice(kid), { total_amount: '1000.00', paid_amount: '0.00', status: 'pending' });

    // Edit learner: mark paid, change the amount or void are refused; sending back what the form showed is fine
    const [{ email }] = await query<{ email: string }>(`SELECT email FROM academics.students WHERE student_id = $1`, [kid]);
    const editAs = (extra: Json) => callAs(desk, students, 'PUT', { studentId: kid, firstName: 'Desk', lastName: 'Kid', email, status: 'active', ...extra });
    await expect(editAs({ feeStatus: 'paid', feeAmount: 1 }), 403, /recording a payment/);
    await expect(editAs({ feeStatus: 'none' }), 403, /voiding an invoice/);
    await expect(editAs({ feeStatus: 'pending', feeAmount: 1 }), 403, /changing the fee amount/);
    await expect(editAs({ feeStatus: 'pending', feeAmount: 1000 }), 200);
    assert.deepEqual(await latestInvoice(kid), { total_amount: '1000.00', paid_amount: '0.00', status: 'pending' });
    assert.equal(await paymentsOf(kid), 0, 'no payment was posted by the front desk');

    // Add course: "paid" is refused for the front desk
    await expect(callAs(desk, students, 'POST', { action: 'add-course', studentId: kid, branchId: branch, courseId: B.A1.course, batchId: B.A1.batch, enrollmentDate: day(0), feeStatus: 'paid', feeAmount: 1 }), 403, /recording a payment/);

    // The administrator may mark it paid; the invoice keeps its total (it is never rewritten to the typed amount)
    await expect(call(students, 'PUT', { studentId: kid, firstName: 'Desk', lastName: 'Kid', email, status: 'active', feeStatus: 'paid', feeAmount: 1 }), 200);
    assert.deepEqual(await latestInvoice(kid), { total_amount: '1000.00', paid_amount: '1000.00', status: 'paid' });
});

test('learners: only this academy\'s branches, no closed or full batch at registration, status kept on edit (QA-A-03 / 04 / 06)', async () => {
    const rival = await callFn<{ tenantId: string; branchId: string }>('tenant.fn_tenant_create', 'Rival Club', `rival${++n}`, 'Music', 'INR', 'Asia/Kolkata', 'Enterprise', null, null, null, randomUUID());
    const kid = await pupil('Moving', `moving${++n}@t.test`);
    const [{ email }] = await query<{ email: string }>(`SELECT email FROM academics.students WHERE student_id = $1`, [kid]);
    const edit = (extra: Json) => call(students, 'PUT', { studentId: kid, firstName: 'Moving', lastName: 'Test', email, ...extra });
    await expect(edit({ status: 'active', branchId: rival.branchId }), 404, /Branch not found/);
    const [{ branch_id }] = await query<{ branch_id: string }>(`SELECT branch_id FROM academics.students WHERE student_id = $1`, [kid]);
    assert.equal(branch_id, branch, 'still in its own academy');
    await expect(register({ branchId: rival.branchId }), 404, /Branch not found/);

    // Registration follows the add-course seat and status rules
    await expect(register({ batchId: B.Full.batch, courseId: B.Full.course }), 400, /maximum capacity \(1\/1 seats\)/);
    await batch('Closed');
    await query(`UPDATE academics.batches SET status = 'completed' WHERE batch_id = $1`, [B.Closed.batch]);
    await expect(register({ batchId: B.Closed.batch, courseId: B.Closed.course }), 400, /no longer takes new students/);

    // An edit that leaves out the status keeps "withdrawn"
    await expect(edit({ status: 'withdrawn' }), 200);
    await expect(edit({}), 200);
    const [{ status }] = await query<{ status: string }>(`SELECT status FROM academics.students WHERE student_id = $1`, [kid]);
    assert.equal(status, 'withdrawn');
});

test('guardians: a branch manager sees and keeps only their branch\'s children of a shared parent (QA-A-07 / 08)', async () => {
    const mine = await pupil('Mina', `mina${++n}@t.test`);
    const theirs = (await callFn<{ studentId: string }>('academics.fn_student_create', tenantId, 'Theo', 'Test', `theo${++n}@t.test`, null, '2012-01-01', null, null, null, B.Far.batch, otherBranch, admin)).studentId;
    const email = `shared${++n}@t.test`;
    const g = await expect(call(guardians, 'POST', { firstName: 'Sara', lastName: 'Shared', phone: '+91 9822222222', email, studentIds: [mine, theirs] }), 201);
    const guardianId = g.data.guardianId as string;
    const manager = await member('BranchManager', branch);

    const list = await callAs(manager, guardians, 'GET');
    const row = (list.data as Json[]).find(x => x.guardianId === guardianId);
    assert.deepEqual(row.students.map((s: Json) => s.studentId), [mine], 'only the own branch\'s child');
    const profile = await callAs(manager, guardians, 'GET', undefined, `?guardianId=${guardianId}`);
    assert.equal(profile.status, 200);
    assert.deepEqual(profile.data.students.map((s: Json) => s.studentId), [mine]);
    assert.ok(profile.data.invoices.every((i: Json) => i.studentId === mine));

    await expect(callAs(manager, guardians, 'PUT', { guardianId, firstName: 'Sara', lastName: 'Shared', phone: '+91 9822222222', email, studentIds: [mine] }), 200);
    const links = (await query<{ student_id: string }>(`SELECT student_id FROM academics.student_guardian_links WHERE guardian_id = $1`, [guardianId])).map(l => l.student_id).sort();
    assert.deepEqual(links, [mine, theirs].sort(), 'the other branch keeps its parent link');
});
