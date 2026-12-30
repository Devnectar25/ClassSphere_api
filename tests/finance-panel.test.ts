// Finance Panel end to end: Education, Sports, Dance and Music academies feed the one finance view through their own modules
// (fee plans, payments, memberships, tournaments, performances, rentals, bookings, payroll, parent portal); refunds,
// credits, approvals, reports, permissions and tenant isolation. Real route handlers on a throw-away in-memory database.
import test, { before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHmac } from 'node:crypto';

delete process.env.DATABASE_URL;
process.env.DATABASE_DIR = 'memory://';
process.env.AUTH_SECRET = 'test-secret-for-session-tokens-0123456789';
process.env.RAZORPAY_KEY_ID = 'rzp_test_unit';
process.env.RAZORPAY_KEY_SECRET = 'unit-secret';
delete process.env.RAZORPAY_WEBHOOK_SECRET;
for (const k of ['SMTP_HOST', 'SMTP_FROM', 'MAIL_FROM']) delete process.env[k];

const { NextRequest } = await import('next/server');
const { callFn, query, closeDb } = await import('@/lib/db/db');
const { applyScripts } = await import('../database/migrate.ts');
const { signToken } = await import('@/lib/auth');
const paths = ['finance', 'expenses', 'payments', 'payments/verify', 'billing/transfers', 'events', 'inventory', 'memberships', 'facilities',
    'salaries', 'staff', 'portal', 'tournaments', 'tournaments/expenses', 'reports'];
const api: Record<string, Json> = Object.fromEntries(await Promise.all(paths.map(async p => [p, await import(`@/app/api/v1/${p}/route`)] as const)));

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type User = { id: string; role: string; branch: string | null; tenant: string; membershipId: string };
type Academy = { tenantId: string; main: string; north: string; admin: User; finance: User; finance2: User; bm: User; staff: User };
let n = 0;
const day = (offset: number) => new Date(Date.now() + 5.5 * 3600_000 + offset * 86400_000).toISOString().slice(0, 10);
const realFetch = globalThis.fetch;

async function call(path: string, method: string, u: User, opts: { body?: Json; search?: string; headers?: Record<string, string> } = {}) {
    const token = signToken({ sub: u.id, name: u.role, tid: u.tenant, role: u.role as Json, bid: u.branch, pa: false });
    const res = await api[path][method](new NextRequest(`http://localhost/x${opts.search ?? ''}`, {
        method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'idempotency-key': randomUUID(), ...(opts.headers ?? {}) },
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    }));
    const json: Json = await res.json();
    return { status: res.status as number, data: json.data, detail: (json.detail ?? json.title) as string };
}
async function must(p: ReturnType<typeof call>) { const r = await p; assert.ok(r.status < 300, `expected success, got ${r.status}: ${r.detail}`); return r.data; }
async function fails(p: ReturnType<typeof call>, status: number, text?: RegExp) {
    const r = await p; assert.equal(r.status, status, `expected ${status}, got ${r.status}: ${r.detail}`); if (text) assert.match(r.detail, text);
}
const fin = (a: Academy, view: string, extra = '', u: User = a.finance) => must(call('finance', 'GET', u, { search: `?view=${view}${extra}` }));
const act = (u: User, body: Json) => call('finance', 'POST', u, { body });

async function academy(name: string, type: string): Promise<Academy> {
    const t = await callFn<{ tenantId: string; branchId: string }>('tenant.fn_tenant_create', name, `${type.toLowerCase()}-${randomUUID().slice(0, 6)}`, type, 'INR', 'Asia/Kolkata', 'Enterprise', null, null, null, randomUUID());
    const [{ branch_id: north }] = await query<{ branch_id: string }>(`INSERT INTO tenant.branches (tenant_id, name, code) VALUES ($1, 'North', 'N') RETURNING branch_id`, [t.tenantId]);
    const user = async (role: string, branch: string | null = null): Promise<User> => {
        const [u] = await query<{ user_id: string }>(`INSERT INTO identity_app.users (email, full_name, password_hash) VALUES ($1, $2, 'x') RETURNING user_id`, [`${role.toLowerCase()}${++n}@example.com`, `${role} ${n}`]);
        const [m] = await query<{ membership_id: string }>(`INSERT INTO tenant.memberships (tenant_id, user_id, role, branch_id) VALUES ($1, $2, $3, $4) RETURNING membership_id`, [t.tenantId, u.user_id, role, branch]);
        return { id: u.user_id, role, branch, tenant: t.tenantId, membershipId: m.membership_id };
    };
    return { tenantId: t.tenantId, main: t.branchId, north, admin: await user('TenantAdmin'), finance: await user('Finance'), finance2: await user('Finance'), bm: await user('BranchManager', north), staff: await user('Staff', t.branchId) };
}
async function program(a: Academy, title: string, fee: number, branch = a.main) {
    const [c] = await query<{ course_id: string }>(`INSERT INTO academics.courses (tenant_id, title, code, category, tuition_amount, duration_months) VALUES ($1, $2, $3, 'General', $4, 12) RETURNING course_id`, [a.tenantId, title, `C${++n}`, fee]);
    const [b] = await query<{ batch_id: string }>(`INSERT INTO academics.batches (tenant_id, course_id, branch_id, name, start_date) VALUES ($1, $2, $3, $4, CURRENT_DATE - 30) RETURNING batch_id`, [a.tenantId, c.course_id, branch, `${title} Batch`]);
    return { courseId: c.course_id, batchId: b.batch_id };
}
async function learner(a: Academy, first: string, batchId: string, branch = a.main, guardian = true) {
    const s = await callFn<{ studentId: string }>('academics.fn_student_create', a.tenantId, first, 'Test', `${first.toLowerCase()}${++n}@example.com`, null, '2012-01-01', null, null, null, batchId, branch, a.admin.id);
    let guardianUser: User | null = null;
    if (guardian) {
        const g = await callFn<{ guardianId: string }>('academics.fn_guardian_create', a.tenantId, 'Parent', first, 'Mother', `98${String(10000000 + ++n)}`, `parent.${first.toLowerCase()}${n}@example.com`, [s.studentId], a.admin.id);
        const [u] = await query<{ user_id: string }>(`INSERT INTO identity_app.users (email, full_name, password_hash) VALUES ($1, $2, 'x') RETURNING user_id`, [`gp${++n}@example.com`, `Parent ${first}`]);
        await query(`UPDATE academics.guardians SET user_id = $1 WHERE guardian_id = $2`, [u.user_id, g.guardianId]);
        const [m] = await query<{ membership_id: string }>(`INSERT INTO tenant.memberships (tenant_id, user_id, role) VALUES ($1, $2, 'Guardian') RETURNING membership_id`, [a.tenantId, u.user_id]);
        guardianUser = { id: u.user_id, role: 'Guardian', branch: null, tenant: a.tenantId, membershipId: m.membership_id };
    }
    return { studentId: s.studentId, guardian: guardianUser };
}
/** Fee plan of an enrollment (installments), through the billing API as Finance. */
async function feePlan(a: Academy, studentId: string, batchId: string, installmentCount: number) {
    const [e] = await query<{ enrollment_id: string }>(`SELECT enrollment_id FROM academics.enrollments WHERE student_id = $1 AND batch_id = $2`, [studentId, batchId]);
    const created = await must(call('billing/transfers', 'POST', a.finance, { body: { action: 'create_fee_plan', enrollmentId: e.enrollment_id, paymentMode: 'installment', frequency: 'monthly', installmentCount, firstDueDate: day(5) } }));
    return { enrollmentId: e.enrollment_id, invoices: created.installments as Json[] };
}
const pay = (a: Academy, studentId: string, body: Json, u: User = a.finance) => must(call('payments', 'POST', u, { body: { studentId, paymentMethod: 'Cash', ...body } }));
const paymentsOf = (studentId: string) => query<{ payment_id: string; amount: string; status: string; receipt_number: string; invoice_id: string }>(
    `SELECT payment_id, amount::text, status, receipt_number, invoice_id FROM billing.payments WHERE student_id = $1 ORDER BY created_at`, [studentId]);

let edu: Academy, sports: Academy, dance: Academy, music: Academy;

before(async () => {
    await applyScripts(['migrations', 'functions']);
    edu = await academy('Bright Minds Education', 'Tuition');
    sports = await academy('Sunrise Sports Academy', 'Sports');
    dance = await academy('Nritya Dance School', 'Dance');
    music = await academy('Harmony Music House', 'Music');
    globalThis.fetch = (async () => new Response(JSON.stringify({ id: `order_${randomUUID().slice(0, 12)}` }), { status: 200 })) as typeof fetch;
});
after(async () => { globalThis.fetch = realFetch; await closeDb(); });

describe('Education academy → Finance', () => {
    test('course fees in installments, full and partial payments, installment tracking, outstanding and revenue', async () => {
        const c = await program(edu, 'Class 10 Maths', 9000);
        const asha = await learner(edu, 'Asha', c.batchId);
        const plan = await feePlan(edu, asha.studentId, c.batchId, 3);
        assert.equal(plan.invoices.length, 3);
        await pay(edu, asha.studentId, { enrollmentId: plan.enrollmentId, amount: 3000 });          // installment 1 in full
        await pay(edu, asha.studentId, { enrollmentId: plan.enrollmentId, amount: 1500, paymentMethod: 'UPI', paymentReference: 'UPI-1' }); // part of 2

        const s = await fin(edu, 'summary');
        assert.equal(s.revenue.feesCollected, 4500);
        assert.equal(s.revenue.bySource.program.amount, 4500);
        assert.equal(s.revenue.total, 4500);
        assert.equal(s.revenue.net, 4500);
        assert.equal(s.dues.pending + s.dues.overdue, 4500, 'outstanding = invoices − successful payments');
        assert.equal(s.netIncome, 4500);
        assert.ok(s.upcoming.every((u: Json) => u.balance > 0 && u.due_date <= day(30)), 'upcoming = open invoices due in the next 30 days');

        const inst = (await fin(edu, 'installments')).rows.find((r: Json) => r.student === 'Asha Test');
        assert.deepEqual([inst.installments, inst.paid_count, inst.pending_count, inst.total_fee, inst.paid, inst.outstanding, inst.status, inst.course],
            [3, 2, 1, 9000, 4500, 4500, 'on_track', 'Class 10 Maths']); // the unpaid part of installment 2 moves to installment 3

        const fees = await fin(edu, 'fees', `&from=${day(-1)}&to=${day(90)}`);
        const mine = fees.rows.filter((r: Json) => r.student === 'Asha Test');
        assert.equal(mine.length, 3);
        assert.deepEqual(mine.map((r: Json) => r.status).sort(), ['paid', 'paid', 'pending']);
        assert.equal(mine.reduce((a: number, r: Json) => a + r.balance, 0), 4500, 'outstanding = invoice amount − successful payments');
        assert.ok(mine.every((r: Json) => r.source === 'program' && r.guardian === 'Parent Asha' && r.batch === 'Class 10 Maths Batch' && r.invoice_number));
        assert.equal(fees.totals.total, 9000);

        // The open installment past its due date shows as overdue (fixture date moved back)
        const open = mine.find((r: Json) => r.balance > 0);
        await query(`UPDATE billing.invoices SET due_date = $2 WHERE invoice_id = $1`, [open.invoice_id, day(-3)]);
        const after = await fin(edu, 'summary');
        assert.equal(after.dues.overdue, 4500);
        assert.equal((await fin(edu, 'installments', '&status=overdue')).rows.length, 1);
        const overdue = await fin(edu, 'report', '&type=overdue_fees');
        assert.deepEqual([overdue.totals.balance, overdue.rows[0].days_overdue], [4500, 3]);
        await query(`UPDATE billing.invoices SET due_date = $2 WHERE invoice_id = $1`, [open.invoice_id, open.due_date]);

        // Report totals match the transactions
        const fc = await fin(edu, 'report', `&type=fee_collection&from=${day(-30)}&to=${day(120)}`);
        assert.deepEqual([fc.totals.invoiced, fc.totals.collected, fc.totals.outstanding], [9000, 4500, 4500]);
        const daily = await fin(edu, 'report', '&type=daily_collection');
        assert.equal(daily.totals.collected, 4500);
        const methods = await fin(edu, 'report', '&type=payment_methods');
        assert.deepEqual(methods.rows.map((r: Json) => [r.method, r.amount]).sort(), [['Cash', 3000], ['UPI', 1500]]);
    });

    test('a payment beyond the course dues is credit, not revenue; credits appear in the credit ledger', async () => {
        const c = await program(edu, 'Science', 2000);
        const ravi = await learner(edu, 'Ravi', c.batchId);
        const plan = await feePlan(edu, ravi.studentId, c.batchId, 1);
        const before = (await fin(edu, 'summary')).revenue.feesCollected;
        await pay(edu, ravi.studentId, { enrollmentId: plan.enrollmentId, amount: 2500 });
        const s = await fin(edu, 'summary');
        assert.equal(s.revenue.feesCollected - before, 2000, 'only the 2000 of dues is revenue');
        assert.ok(s.credits.available >= 500, 'the 500 beyond the dues is credit');
        const credits = await fin(edu, 'credits');
        assert.equal(credits.rows.find((r: Json) => r.student === 'Ravi Test').available, 500);
        const pays = await fin(edu, 'payments');
        assert.equal(pays.totals.advanceCredit, 500);
    });
});

describe('Sports academy → Finance', () => {
    test('program fees, memberships, tournament entry fees and tournament expenses, facility bookings', async () => {
        const c = await program(sports, 'Football U-14', 6000);
        const kabir = await learner(sports, 'Kabir', c.batchId);
        const veer = await learner(sports, 'Veer', c.batchId);
        const plan = await feePlan(sports, kabir.studentId, c.batchId, 2);
        await pay(sports, kabir.studentId, { enrollmentId: plan.enrollmentId, amount: 3000 });
        await must(call('memberships', 'POST', sports.admin, { body: { studentId: kabir.studentId, planName: 'Gym Quarterly', amount: 4500, startDate: day(0), durationMonths: 3, paymentStatus: 'paid', paymentMethod: 'cash' } }));

        const { eventId } = await must(call('events', 'POST', sports.admin, { body: { kind: 'tournament', title: 'District Cup', eventDate: day(10), entryFee: 500, branchId: sports.main } }));
        await must(call('events', 'PUT', sports.admin, { body: { eventId, action: 'participants', participants: [{ studentId: kabir.studentId }, { studentId: veer.studentId }] } }));
        const fees = await fin(sports, 'fees', `&source=tournament_entry&from=${day(-1)}&to=${day(30)}`);
        assert.equal(fees.rows.length, 2);
        await pay(sports, kabir.studentId, { invoiceId: fees.rows.find((r: Json) => r.student === 'Kabir Test').invoice_id, amount: 500 });

        const { tournamentId } = await must(call('tournaments', 'POST', sports.admin, { body: { title: 'Inter-school League', discipline: 'Football', tournamentType: 'individual', startDate: day(10), endDate: day(12), branchId: sports.main } }));
        await must(call('tournaments/expenses', 'POST', sports.finance, { body: { tournamentId, title: 'Referees', amount: 1200, expenseDate: day(0), paymentMethod: 'Cash' } }));

        const { facilityId } = await must(call('facilities', 'POST', sports.admin, { body: { name: 'Turf A', facilityType: 'turf', hourlyRate: 1000, branchId: sports.main } }));
        const booking = await must(call('facilities', 'POST', sports.admin, { body: { action: 'book', facilityId, bookingDate: day(1), startTime: '18:00', endTime: '19:00', bookedFor: 'City Club' } }));
        const bookingId = booking.bookingId;
        await fails(act(sports.finance, { action: 'booking_payment', bookingId, method: 'Crypto' }), 400, /Payment method/);
        await must(act(sports.finance, { action: 'booking_payment', bookingId, method: 'UPI', reference: 'UPI-T1' }));
        await fails(act(sports.finance, { action: 'booking_payment', bookingId, method: 'UPI' }), 409, /already paid/);
        const listed = (await must(call('facilities', 'GET', sports.admin, { search: `?date=${day(1)}` }))).find((f: Json) => f.facilityId === facilityId);
        assert.equal(listed.bookings[0].paymentStatus, 'paid');

        const s = await fin(sports, 'summary');
        assert.equal(s.revenue.bySource.program.amount, 3000);
        assert.equal(s.revenue.bySource.tournament_entry.amount, 500);
        assert.equal(s.revenue.memberships, 4500);
        assert.equal(s.revenue.facilityBookings, 1000);
        assert.equal(s.revenue.total, 9000);
        assert.equal(s.expenses.tournament, 1200, 'tournament expenses flow in from Tournament Management');
        assert.equal(s.netIncome, 9000 - 1200);
        const pl = await fin(sports, 'report', '&type=profit_loss');
        const line = (name: string) => pl.rows.find((r: Json) => r.line === name)?.amount;
        assert.deepEqual([line('Tournament entry fees'), line('Memberships'), line('Facility bookings'), line('Net revenue'), line('Net income')], [500, 4500, 1000, 9000, 7800]);
        const acad = await fin(sports, 'report', '&type=academy_revenue');
        assert.deepEqual([acad.rows[0].academy_type, acad.rows[0].net], ['Sports', 9000]);
    });
});

describe('Dance academy → Finance', () => {
    test('program fees, performance entry fees, performance expenses with approval by a second person', async () => {
        const c = await program(dance, 'Kathak Basics', 4000);
        const mira = await learner(dance, 'Mira', c.batchId);
        const plan = await feePlan(dance, mira.studentId, c.batchId, 2);
        await pay(dance, mira.studentId, { enrollmentId: plan.enrollmentId, amount: 2000 });
        const { eventId } = await must(call('events', 'POST', dance.admin, { body: { kind: 'performance', title: 'Annual Show', eventDate: day(15), entryFee: 300, branchId: dance.main } }));
        await must(call('events', 'PUT', dance.admin, { body: { eventId, action: 'participants', participants: [{ studentId: mira.studentId }] } }));
        const entry = (await fin(dance, 'fees', `&source=event_entry&from=${day(-1)}&to=${day(30)}`)).rows[0];
        assert.match(entry.designation, /^Performance Entry: Annual Show/);
        await pay(dance, mira.studentId, { invoiceId: entry.invoice_id, amount: 300 });

        // Finance records a costume expense: it waits for approval and is not a cost yet
        const exp = await must(call('expenses', 'POST', dance.finance, { body: { category: 'Performance Expenses', title: 'Costume tailoring', amount: 800, expenseDate: day(0), paymentMethod: 'Cash', branchId: dance.main, attachmentUrl: 'https://files.example.com/r/1.pdf' } }));
        assert.equal(exp.approvalStatus, 'pending');
        await fails(call('expenses', 'POST', dance.finance, { body: { category: 'Performance Expenses', title: 'costume tailoring ', amount: 800, expenseDate: day(0), paymentMethod: 'Cash', branchId: dance.main } }), 409, /already recorded/);
        let s = await fin(dance, 'summary');
        assert.equal(s.expenses.total, 0);
        assert.deepEqual([s.approvals.expenses.count, s.approvals.expenses.amount], [1, 800]);
        await fails(act(dance.finance, { action: 'expense_decide', expenseId: exp.expenseId, decision: 'approve' }), 403, /second person/);
        await fails(act(dance.finance2, { action: 'expense_decide', expenseId: exp.expenseId, decision: 'reject', reason: 'no' }), 400, /at least 5/);
        await fails(act(dance.staff, { action: 'expense_decide', expenseId: exp.expenseId, decision: 'approve' }), 403);
        await must(act(dance.finance2, { action: 'expense_decide', expenseId: exp.expenseId, decision: 'approve' }));
        await fails(act(dance.admin, { action: 'expense_decide', expenseId: exp.expenseId, decision: 'approve' }), 409, /already approved/);
        s = await fin(dance, 'summary');
        assert.equal(s.revenue.bySource.event_entry.amount, 300);
        assert.equal(s.revenue.total, 2300);
        assert.equal(s.expenses.total, 800);
        assert.equal(s.netIncome, 1500);
        const listed = (await must(call('expenses', 'GET', dance.admin))).expenses.find((e: Json) => e.expenseId === exp.expenseId);
        assert.deepEqual([listed.approvalStatus, listed.attachmentUrl], ['approved', 'https://files.example.com/r/1.pdf']);
        // An edit by Finance needs approval again
        await must(call('expenses', 'PUT', dance.finance, { body: { expenseId: exp.expenseId, category: 'Performance Expenses', title: 'Costume tailoring', amount: 900, expenseDate: day(0), paymentMethod: 'Cash', branchId: dance.main } }));
        assert.equal((await fin(dance, 'summary')).expenses.total, 0);
        const report = await fin(dance, 'report', '&type=expenses');
        assert.deepEqual([report.totals.approved, report.totals.pending], [0, 900]);
    });
});

describe('Music academy → Finance', () => {
    test('program fees, instrument rental and recital entry charges, related expenses, reminders', async () => {
        const c = await program(music, 'Piano Grade 1', 4500);
        const diya = await learner(music, 'Diya', c.batchId);
        const plan = await feePlan(music, diya.studentId, c.batchId, 3);
        await pay(music, diya.studentId, { enrollmentId: plan.enrollmentId, amount: 1500 });
        const { itemId } = await must(call('inventory', 'POST', music.admin, { body: { kind: 'instrument', name: 'Yamaha Violin', totalQuantity: 2, branchId: music.main } }));
        await must(call('inventory', 'POST', music.admin, { body: { action: 'issue', itemId, studentId: diya.studentId, rentalFee: 750, dueOn: day(30) } }));
        const { eventId } = await must(call('events', 'POST', music.admin, { body: { kind: 'recital', title: 'Spring Recital', eventDate: day(12), entryFee: 400, branchId: music.main } }));
        await must(call('events', 'PUT', music.admin, { body: { eventId, action: 'participants', participants: [{ studentId: diya.studentId }] } }));
        const charges = await fin(music, 'fees', `&from=${day(-1)}&to=${day(40)}`);
        const rental = charges.rows.find((r: Json) => r.source === 'rental');
        const recital = charges.rows.find((r: Json) => r.source === 'event_entry');
        assert.match(rental.designation, /Instrument Rental/);
        await pay(music, diya.studentId, { invoiceId: rental.invoice_id, amount: 750 });
        await pay(music, diya.studentId, { invoiceId: recital.invoice_id, amount: 200 }); // part of the entry fee
        await must(call('expenses', 'POST', music.admin, { body: { category: 'Maintenance', title: 'Piano tuning', amount: 1200, expenseDate: day(0), paymentMethod: 'UPI', branchId: music.main } }));

        const s = await fin(music, 'summary');
        assert.deepEqual([s.revenue.bySource.program.amount, s.revenue.bySource.rental.amount, s.revenue.bySource.event_entry.amount], [1500, 750, 200]);
        assert.equal(s.revenue.total, 2450);
        assert.equal(s.expenses.total, 1200, "an admin's own expense counts at once");
        assert.equal(s.netIncome, 1250);
        const rec = (await fin(music, 'fees', `&from=${day(-1)}&to=${day(40)}&source=event_entry`)).rows[0];
        assert.deepEqual([rec.paid, rec.balance, rec.status], [200, 200, 'partially_paid']);
        assert.ok(s.upcoming.some((u: Json) => u.invoice_id === rec.invoice_id && u.balance === 200), 'the part-paid entry fee is an upcoming due');

        // Reminders to the parent (portal), once per invoice per day
        const sent = await must(act(music.finance, { action: 'send_reminders', invoiceIds: [rec.invoice_id] }));
        assert.deepEqual([sent.invoices, sent.notified], [1, 1]);
        const again = await must(act(music.finance, { action: 'send_reminders', invoiceIds: [rec.invoice_id] }));
        assert.equal(again.notified, 0, 'no duplicate reminder the same day');
        const [{ parent }] = await query<{ parent: number }>(`SELECT count(*)::int AS parent FROM engagement.notifications WHERE tenant_id = $1 AND entity_id = $2 AND event_type LIKE 'invoice.%.parent'`, [music.tenantId, rec.invoice_id]);
        assert.equal(parent, 1);
        assert.equal((await must(act(music.finance, { action: 'send_reminders', kind: 'due_soon' }))).notified, 0, 'nothing of Diya falls due in the next 7 days');
        await fails(act(music.finance, { action: 'send_reminders' }), 400, /overdue or due_soon/);
        await fails(act(music.finance, { action: 'email_invoice', invoiceId: rec.invoice_id }), 503, /not set up/);
    });
});

describe('Staff salaries → Finance', () => {
    test('a salary counts as an expense once paid; salary figures stay with admins and Finance', async () => {
        const coach = await query<{ membership_id: string }>(`SELECT membership_id FROM tenant.memberships WHERE tenant_id = $1 AND role = 'Staff'`, [music.tenantId]);
        await must(call('salaries', 'PUT', music.finance, { body: { action: 'set_salary', membershipId: coach[0].membership_id, payType: 'monthly', baseAmount: 20000, effectiveFrom: day(-40).slice(0, 8) + '01' } }));
        const month = day(0).slice(0, 7);
        await must(call('salaries', 'POST', music.finance, { body: { action: 'generate', month } }));
        let s = await fin(music, 'summary');
        assert.equal(s.expenses.salaries, 0, 'a generated payslip is not paid yet');
        assert.equal(s.approvals.salaries.count, 1);
        const slip = (await must(call('salaries', 'GET', music.finance, { search: `?view=payroll&month=${month}` }))).payouts[0];
        await must(call('salaries', 'PUT', music.finance, { body: { action: 'pay', payoutId: slip.payoutId, paymentMethod: 'Bank Transfer', reference: 'NEFT-9' } }));
        s = await fin(music, 'summary');
        assert.equal(s.expenses.salaries, 20000);
        const r = await fin(music, 'report', '&type=salaries');
        assert.equal(r.totals.paid, 20000);
        // A branch manager sees the totals but never individual salaries
        const bmView = await fin(music, 'summary', '', music.bm);
        assert.equal(bmView.expenses.salaries, null);
        assert.equal(bmView.approvals.salaries, null);
        await fails(call('finance', 'GET', music.bm, { search: '?view=report&type=salaries' }), 403);
    });
});

describe('Parent portal → Finance', () => {
    test('declared payments wait for verification; online payments, failures and duplicate callbacks', async () => {
        const c = await program(edu, 'English', 3000);
        const neel = await learner(edu, 'Neel', c.batchId);
        const plan = await feePlan(edu, neel.studentId, c.batchId, 2);
        const portal = (body: Json) => call('portal', 'POST', neel.guardian!, { body: { wardId: neel.studentId, ...body } });
        const before = await fin(edu, 'summary');

        await must(portal({ action: 'pay_invoice', invoiceId: plan.invoices[0].invoiceId, amount: 1500, paymentMethod: 'BankWire', paymentReference: 'UTR123456' }));
        let s = await fin(edu, 'summary');
        assert.equal(s.revenue.feesCollected, before.revenue.feesCollected, 'a declared payment is not revenue until verified');
        assert.equal(s.approvals.paymentVerification.count, before.approvals.paymentVerification.count + 1);
        const pending = (await fin(edu, 'payments', '&search=Neel')).rows.find((r: Json) => r.status === 'pending_verification');
        await must(call('payments/verify', 'POST', edu.finance, { body: { paymentId: pending.payment_id, decision: 'verify' } }));
        s = await fin(edu, 'summary');
        assert.equal(s.revenue.feesCollected, before.revenue.feesCollected + 1500);

        // Online: a failed attempt is tracked (and Finance is told once); the retry posts once even if the callback repeats
        const o = await must(portal({ action: 'create_payment_order', amount: 1500, invoiceId: plan.invoices[1].invoiceId }));
        await must(portal({ action: 'payment_failed', razorpayOrderId: o.orderId, reason: 'Card declined' }));
        await must(portal({ action: 'payment_failed', razorpayOrderId: o.orderId, reason: 'Card declined' }));
        const att = (await fin(edu, 'payments', '&search=Neel')).attempts;
        assert.deepEqual([att[0].status, att[0].error], ['failed', 'Card declined']);
        const [{ notes }] = await query<{ notes: number }>(`SELECT count(*)::int AS notes FROM engagement.notifications WHERE tenant_id = $1 AND event_type = 'payment.failed' AND entity_id = $2`, [edu.tenantId, o.orderId]);
        assert.equal(notes, 1);
        const sig = createHmac('sha256', 'unit-secret').update(`${o.orderId}|pay_ok_1`).digest('hex');
        const body = { action: 'pay_installment', razorpayOrderId: o.orderId, razorpayPaymentId: 'pay_ok_1', razorpaySignature: sig };
        await must(portal(body));
        assert.equal((await must(portal(body))).replayed, true, 'a repeated callback posts nothing');
        s = await fin(edu, 'summary');
        assert.equal(s.revenue.feesCollected, before.revenue.feesCollected + 3000);
        const online = (await fin(edu, 'payments', '&search=Neel')).rows.filter((r: Json) => r.method === 'Razorpay');
        assert.equal(online.length, 1);
        assert.equal(online[0].gateway_payment_id, 'pay_ok_1');
    });
});

describe('Refunds', () => {
    test('request, four-eyes approval, processing; contra-revenue, the payment is never edited', async () => {
        const c = await program(dance, 'Bharatanatyam', 5000);
        const tara = await learner(dance, 'Tara', c.batchId);
        const plan = await feePlan(dance, tara.studentId, c.batchId, 1);
        await pay(dance, tara.studentId, { enrollmentId: plan.enrollmentId, amount: 5000 });
        const [payment] = await paymentsOf(tara.studentId);
        const before = await fin(dance, 'summary');

        await fails(act(dance.finance, { action: 'refund_request', paymentId: payment.payment_id, amount: 6000, reason: 'Course cancelled' }), 400, /At most 5000.00/);
        await fails(act(dance.finance, { action: 'refund_request', paymentId: payment.payment_id, amount: 100, reason: 'no' }), 400, /at least 5/);
        await fails(act(dance.bm, { action: 'refund_request', paymentId: payment.payment_id, amount: 100, reason: 'Other branch' }), 404, /not found/);
        await fails(act(dance.staff, { action: 'refund_request', paymentId: payment.payment_id, amount: 100, reason: 'Front desk' }), 403);
        const r = await must(act(dance.finance, { action: 'refund_request', paymentId: payment.payment_id, amount: 2000, reason: 'Withdrew after 1 month' }));
        assert.match(r.refundNumber, /^RFD-\d{6}-\d{4}$/);
        await fails(act(dance.finance, { action: 'refund_request', paymentId: payment.payment_id, amount: 3500, reason: 'Second refund too big' }), 400, /At most 3000.00/);
        await fails(act(dance.finance, { action: 'refund_decide', refundId: r.refundId, decision: 'approve' }), 403, /second person/);
        await fails(act(dance.finance2, { action: 'refund_process', refundId: r.refundId, method: 'Cash' }), 409, /approved/);
        assert.equal((await fin(dance, 'summary')).revenue.refunds, 0, 'a requested refund is not counted');
        await must(act(dance.finance2, { action: 'refund_decide', refundId: r.refundId, decision: 'approve' }));
        await fails(act(dance.finance2, { action: 'refund_process', refundId: r.refundId, method: 'Gold' }), 400, /Refund method/);
        await fails(act(dance.finance2, { action: 'refund_process', refundId: r.refundId, method: 'Bank Transfer', processedOn: day(5) }), 400, /future/);
        await must(act(dance.finance2, { action: 'refund_process', refundId: r.refundId, method: 'Bank Transfer', reference: 'NEFT-R1' }));
        await fails(act(dance.finance2, { action: 'refund_process', refundId: r.refundId, method: 'Cash' }), 409, /already/);

        const s = await fin(dance, 'summary');
        assert.equal(s.revenue.feesCollected, before.revenue.feesCollected, 'refunds are not taken out of the payments themselves');
        assert.equal(s.revenue.refunds, 2000);
        assert.equal(s.revenue.net, before.revenue.net - 2000);
        assert.equal(s.expenses.total, before.expenses.total, 'a refund is not an expense');
        assert.equal(s.netIncome, before.netIncome - 2000);
        const [unchanged] = await paymentsOf(tara.studentId);
        assert.deepEqual([unchanged.amount, unchanged.status], [payment.amount, payment.status], 'the payment row is never edited');
        const row = (await fin(dance, 'payments', '&search=Tara')).rows[0];
        assert.equal(row.refunded, 2000);
        const list = await fin(dance, 'refunds');
        assert.deepEqual([list.rows[0].status, list.rows[0].refund_method, list.totals.processed], ['processed', 'Bank Transfer', 2000]);
        const rep = await fin(dance, 'report', '&type=refunds');
        assert.equal(rep.totals.amount, 2000);
        const [{ parent }] = await query<{ parent: number }>(`SELECT count(*)::int AS parent FROM engagement.notifications WHERE tenant_id = $1 AND event_type = 'refund.processed.parent'`, [dance.tenantId]);
        assert.equal(parent, 1);

        // A rejection needs a reason; an admin may approve their own request
        const r2 = await must(act(dance.admin, { action: 'refund_request', paymentId: payment.payment_id, amount: 100, reason: 'Late fee waived' }));
        await fails(act(dance.finance, { action: 'refund_decide', refundId: r2.refundId, decision: 'reject' }), 400, /Reason for rejecting/);
        await must(act(dance.finance, { action: 'refund_decide', refundId: r2.refundId, decision: 'reject', note: 'Not eligible' }));
        const r3 = await must(act(dance.admin, { action: 'refund_request', paymentId: payment.payment_id, amount: 100, reason: 'Goodwill refund' }));
        await must(act(dance.admin, { action: 'refund_decide', refundId: r3.refundId, decision: 'approve' }));
        const audit = await query<{ action: string }>(`SELECT action FROM audit.compliance_logs WHERE tenant_id = $1 AND entity_type = 'refund' ORDER BY created_at`, [dance.tenantId]);
        assert.ok(['refund.requested', 'refund.approved', 'refund.processed', 'refund.rejected'].every(x => audit.some(a => a.action === x)), 'complete audit trail');
    });
});

describe('Access and isolation', () => {
    test('roles, branches and academies', async () => {
        await fails(call('finance', 'GET', edu.staff, { search: '?view=summary' }), 403);
        await fails(call('finance', 'POST', edu.staff, { body: { action: 'send_reminders', kind: 'overdue' } }), 403);
        await fails(call('finance', 'GET', edu.finance, { search: '?view=nope' }), 400);
        await fails(call('finance', 'GET', edu.finance, { search: '?view=summary&fy=2026-28' }), 400, /2026-27/);
        await fails(call('finance', 'GET', edu.finance, { search: `?view=summary&from=${day(0)}&to=${day(-1)}` }), 400, /on or before/);
        await fails(call('finance', 'GET', edu.finance, { search: '?view=summary&from=2026-02-30&to=2026-03-01' }), 400, /real dates/);
        await fails(call('finance', 'GET', edu.finance, { search: '?view=report&type=nope' }), 400, /Report must be/);
        await fails(call('finance', 'GET', edu.finance, { search: '?view=fees&status=lost' }), 400, /Status/);

        // A North branch learner: the North manager sees only North; Main figures stay out of North's view
        const c = await program(edu, 'North Physics', 1000, edu.north);
        const om = await learner(edu, 'Om', c.batchId, edu.north);
        const plan = await feePlan(edu, om.studentId, c.batchId, 1);
        await pay(edu, om.studentId, { enrollmentId: plan.enrollmentId, amount: 1000 });
        const north = await fin(edu, 'summary', '', edu.bm);
        assert.equal(north.revenue.feesCollected, 1000);
        const all = await fin(edu, 'summary');
        assert.ok(all.revenue.feesCollected > 1000);
        const view = await must(call('finance', 'GET', edu.finance, { search: '?view=summary', headers: { 'x-branch-id': edu.north } }));
        assert.equal(view.revenue.feesCollected, 1000, 'a chosen branch view');
        assert.ok((await fin(edu, 'fees', `&from=${day(-1)}&to=${day(30)}`, edu.bm)).rows.every((r: Json) => r.branch === 'North'));

        // Another academy's records are never reachable
        const [eduPayment] = await paymentsOf(om.studentId);
        await fails(act(sports.finance, { action: 'refund_request', paymentId: eduPayment.payment_id, amount: 10, reason: 'Cross tenant' }), 404);
        await fails(act(sports.finance, { action: 'email_invoice', invoiceId: eduPayment.invoice_id }), 404);
        const sportsFees = await fin(sports, 'fees', `&from=${day(-60)}&to=${day(90)}`);
        assert.ok(sportsFees.rows.every((r: Json) => !['Om Test', 'Asha Test'].includes(String(r.student))));
        const sportsCredits = await fin(sports, 'credits');
        assert.ok(sportsCredits.rows.every((r: Json) => r.student !== 'Ravi Test'));
    });

    test('financial years and date ranges', async () => {
        const fy = await fin(music, 'summary', '&fy=2031-32');
        assert.deepEqual([fy.period.from, fy.period.to, fy.revenue.total], ['2031-04-01', '2032-03-31', 0]);
        const yearly = await fin(music, 'report', '&type=yearly_revenue');
        assert.ok(yearly.rows.length >= 1 && /^\d{4}-\d{2}$/.test(yearly.rows[0].period));
        const monthly = await fin(music, 'report', '&type=monthly_collection');
        assert.equal(monthly.totals.collected, (await fin(music, 'summary')).revenue.feesCollected);
        const branch = await fin(music, 'report', '&type=branch_revenue');
        assert.ok(branch.rows.some((r: Json) => r.branch === 'Main Campus'));
    });
});
