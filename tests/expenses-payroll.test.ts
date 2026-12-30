// Expense tracker and staff salaries (payroll), through the real API route handlers.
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
const route = (path: string): Promise<any> => import(`@/app/api/v1/${path}/route`); // eslint-disable-line @typescript-eslint/no-explicit-any
const api = Object.fromEntries(await Promise.all(['expenses', 'salaries', 'staff'].map(async p => [p, await route(p)] as const)));

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type User = { id: string; role: string; branch?: string | null };
let tenantId = '', main = '', north = '';
const users: Record<string, User> = {};
const month = new Date().toISOString().slice(0, 7);
const today = new Date().toISOString().slice(0, 10);

async function call(path: string, method: string, user: User, opts: { body?: Json; search?: string } = {}) {
    const token = signToken({ sub: user.id, name: user.role, tid: tenantId, role: user.role as Json, bid: user.branch ?? null, pa: false });
    const res = await api[path][method](new NextRequest(`http://localhost/x${opts.search ?? ''}`, {
        method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(opts.body ? { body: JSON.stringify(opts.body) } : {}),
    }));
    const json: Json = await res.json();
    return { status: res.status as number, data: json.data, detail: json.detail as string };
}
async function must(p: ReturnType<typeof call>) {
    const r = await p;
    assert.ok(r.status < 300, `${r.status} ${r.detail}`);
    return r.data;
}
async function member(role: string, branch: string | null = null) {
    const [u] = await query<{ user_id: string }>(`INSERT INTO identity_app.users (email, full_name, password_hash) VALUES ($1, $2, 'x') RETURNING user_id`, [`${role}.${randomUUID().slice(0, 6)}@t.test`, `${role} Person`]);
    const [m] = await query<{ membership_id: string }>(`INSERT INTO tenant.memberships (tenant_id, user_id, role, branch_id) VALUES ($1, $2, $3, $4) RETURNING membership_id`, [tenantId, u.user_id, role, branch]);
    return { id: u.user_id, role, branch, membershipId: m.membership_id };
}

before(async () => {
    await applyScripts(['migrations', 'functions']);
    const t = await callFn<{ tenantId: string; branchId: string }>('tenant.fn_tenant_create', 'Money Academy', 'money', 'Sports', 'INR', 'Asia/Kolkata', 'Enterprise', null, null, null, randomUUID());
    tenantId = t.tenantId; main = t.branchId;
    [{ branch_id: north }] = await query<{ branch_id: string }>(`INSERT INTO tenant.branches (tenant_id, name, code) VALUES ($1, 'North', 'N') RETURNING branch_id`, [tenantId]);
    users.admin = await member('TenantAdmin');
    users.finance = await member('Finance');
    users.bm = await member('BranchManager', north);
    users.staff = await member('Staff', main);
});
after(closeDb);

test('expenses: record, validate, list with summary, edit, void', async () => {
    const add = (body: Json, u = users.admin) => call('expenses', 'POST', u, { body });
    const ok1 = await must(add({ category: 'Rent', title: 'December rent', amount: 25000, expenseDate: today, paymentMethod: 'Bank Transfer', branchId: main }));
    await must(add({ category: 'Utilities', title: 'Electricity', amount: 1234.5, expenseDate: today }));
    for (const [bad, why] of [
        [{ category: 'X', title: 'x x', amount: 1, expenseDate: today }, 'category too short'],
        [{ category: 'x'.repeat(61), title: 'x x', amount: 1, expenseDate: today }, 'category too long'],
        [{ category: 'Rent', title: ' ', amount: 1, expenseDate: today }, 'blank title'],
        [{ category: 'Rent', title: 'Rent', amount: 0, expenseDate: today }, 'zero'],
        [{ category: 'Rent', title: 'Rent', amount: -5, expenseDate: today }, 'negative'],
        [{ category: 'Rent', title: 'Rent', amount: 1.005, expenseDate: today }, '3 decimals'],
        [{ category: 'Rent', title: 'Rent', amount: 10, expenseDate: '2099-01-01' }, 'future'],
        [{ category: 'Rent', title: 'Rent', amount: 10, expenseDate: '2026-02-30' }, 'impossible date'],
        [{ category: 'Rent', title: 'Rent', amount: 10, expenseDate: today, paymentMethod: 'Gold' }, 'method'],
    ] as const) assert.equal((await add(bad)).status, 400, why);

    const list = await must(call('expenses', 'GET', users.finance));
    assert.equal(list.expenses.length, 2);
    assert.equal(list.summary.total, 26234.5);
    assert.equal(list.summary.thisMonth, 26234.5);
    assert.deepEqual(list.summary.byCategory.map((c: Json) => c.category), ['Rent', 'Utilities']);

    await must(call('expenses', 'PUT', users.admin, { body: { expenseId: ok1.expenseId, category: 'Rent', title: 'December rent', amount: 26000, expenseDate: today, branchId: main } }));
    await must(call('expenses', 'DELETE', users.admin, { search: `?expenseId=${ok1.expenseId}&reason=Duplicate` }));
    assert.equal((await must(call('expenses', 'GET', users.admin))).summary.total, 1234.5, 'voided expenses are not counted');
    assert.equal((await call('expenses', 'DELETE', users.admin, { search: `?expenseId=${ok1.expenseId}` })).status, 409);
});

test('expenses: branch managers only see and record their own branch; staff have no access', async () => {
    const mine = await must(call('expenses', 'POST', users.bm, { body: { category: 'Supplies', title: 'Cones', amount: 500, expenseDate: today, branchId: main } }));
    const [row] = await query<{ branch_id: string }>(`SELECT branch_id FROM billing.expenses WHERE expense_id = $1`, [mine.expenseId]);
    assert.equal(row.branch_id, north, 'forced to the manager\'s branch');
    const seen = await must(call('expenses', 'GET', users.bm));
    assert.ok(seen.expenses.every((e: Json) => e.branchId === north));
    assert.equal((await call('expenses', 'GET', users.staff)).status, 403);
    assert.equal((await call('salaries', 'GET', users.bm)).status, 403, 'salaries are admin + Finance only');
});

test('payroll: allocate salary on staff creation, generate, adjust, pay → expense, undo', async () => {
    const created = await must(call('staff', 'POST', users.admin, {
        body: { fullName: 'Coach Ravi', email: `ravi.${randomUUID().slice(0, 6)}@example.com`, role: 'Instructor', branchId: main,
            salary: { payType: 'monthly', baseAmount: 30000, allowances: [{ name: 'Travel', amount: 2000 }], deductions: [{ name: 'PF', amount: 1800 }], effectiveFrom: `${month}-01` } },
    }));
    assert.equal(created.salaryAllocated, true);
    assert.equal((await call('staff', 'POST', users.admin, { body: { fullName: 'Bad Pay', email: `bad.${randomUUID().slice(0, 6)}@example.com`, role: 'Staff', salary: { payType: 'monthly', baseAmount: -1 } } })).status, 400);
    const [noUser] = await query(`SELECT 1 FROM identity_app.users WHERE full_name = 'Bad Pay'`);
    assert.equal(noUser, undefined, 'an invalid salary creates no user');

    const hourly = await member('Instructor', main);
    await must(call('salaries', 'PUT', users.finance, { body: { action: 'set_salary', membershipId: hourly.membershipId, payType: 'hourly', baseAmount: 500 } }));
    const structures = await must(call('salaries', 'GET', users.finance, { search: '?view=structures' }));
    assert.equal(structures.find((s: Json) => s.membershipId === created.membershipId).salary.baseAmount, 30000);

    assert.equal((await must(call('salaries', 'POST', users.finance, { body: { action: 'generate', month } }))).created, 2);
    assert.equal((await must(call('salaries', 'POST', users.finance, { body: { action: 'generate', month } }))).created, 0, 'no duplicates');
    const payroll = await must(call('salaries', 'GET', users.finance, { search: `?view=payroll&month=${month}` }));
    const ravi = payroll.payouts.find((p: Json) => p.membershipId === created.membershipId);
    assert.equal(ravi.netAmount, 30200);
    const hourlySlip = payroll.payouts.find((p: Json) => p.membershipId === hourly.membershipId);

    assert.equal((await call('salaries', 'PUT', users.finance, { body: { action: 'pay', payoutId: hourlySlip.payoutId } })).status, 400, 'hours needed first');
    const adjusted = await must(call('salaries', 'PUT', users.finance, { body: { action: 'adjust', payoutId: hourlySlip.payoutId, units: 40 } }));
    assert.equal(adjusted.netAmount, 20000);
    await must(call('salaries', 'PUT', users.finance, { body: { action: 'pay', payoutIds: [ravi.payoutId, hourlySlip.payoutId], paymentMethod: 'Bank Transfer', reference: 'NEFT-1' } }));
    const salaries = await must(call('expenses', 'GET', users.finance, { search: '?category=Salaries' }));
    assert.equal(salaries.summary.total, 50200, 'paid salaries appear in the expense tracker');
    assert.equal((await call('expenses', 'DELETE', users.admin, { search: `?expenseId=${salaries.expenses[0].expenseId}` })).status, 409, 'changed through payroll only');

    await must(call('salaries', 'PUT', users.finance, { body: { action: 'undo_payment', payoutId: ravi.payoutId } }));
    assert.equal((await must(call('expenses', 'GET', users.finance, { search: '?category=Salaries' }))).summary.total, 20000);
    assert.equal((await call('salaries', 'PUT', users.finance, { body: { action: 'pay', payoutId: ravi.payoutId, paidOn: '2099-01-01' } })).status, 400);
    await must(call('salaries', 'PUT', users.finance, { body: { action: 'cancel', payoutId: ravi.payoutId } }));
    assert.equal((await must(call('salaries', 'POST', users.finance, { body: { action: 'generate', month } }))).created, 1, 'a cancelled payslip can be regenerated');
    assert.equal((await call('salaries', 'POST', users.finance, { body: { action: 'generate', month: '2099-01' } })).status, 400, 'no future payroll');
});

test('QA round fixes: decimals, number strings, literal search, payroll privacy, own salary, past-month salary, zero pay, month gaps', async () => {
    const add = (body: Json, u = users.admin) => call('expenses', 'POST', u, { body });
    // F-001: valid 2-decimal amounts are accepted (19.99 * 100 is 1998.9999999999998 in floating point)
    for (const amount of [19.99, 4.35, 1.1, 0.29]) await must(add({ category: 'Travel', title: `Fare ${amount}`, amount, expenseDate: today }));
    // F-019: only plain decimal strings count as numbers
    for (const amount of ['1e3', '0x10', '  ']) assert.equal((await add({ category: 'Travel', title: 'Fare', amount, expenseDate: today })).status, 400, String(amount));
    // F-007: 5 years back is an exact date, not a calendar year
    const back = (y: number, d: number) => { const t = new Date(`${today}T00:00:00Z`); t.setUTCFullYear(t.getUTCFullYear() - y); t.setUTCDate(t.getUTCDate() + d); return t.toISOString().slice(0, 10); };
    assert.equal((await add({ category: 'Travel', title: 'Old fare', amount: 1, expenseDate: back(5, -1) })).status, 400);
    await must(add({ category: 'Travel', title: 'Old fare', amount: 1, expenseDate: back(5, 1) }));
    // F-011: % and _ are searched literally
    assert.equal((await must(call('expenses', 'GET', users.admin, { search: '?search=%25' }))).expenses.length, 0);
    // F-014: months without spending are in the chart with 0
    const threeBack = (() => { const t = new Date(`${month}-01T00:00:00Z`); t.setUTCMonth(t.getUTCMonth() - 3); return t.toISOString().slice(0, 10); })();
    await must(add({ category: 'Events', title: 'Old event', amount: 100, expenseDate: threeBack }));
    const events = await must(call('expenses', 'GET', users.admin, { search: `?category=Events&from=${threeBack}&to=${today}` }));
    assert.equal(events.summary.byMonth.length, 4);
    assert.deepEqual(events.summary.byMonth.map((m: Json) => m.total), [100, 0, 0, 0]);
    // F-013: period cards follow the category filter
    assert.equal(events.summary.thisMonth, 0);

    // F-005: Finance cannot change or pay their own salary, nor an admin's
    const finance = await query<{ membership_id: string }>(`SELECT membership_id FROM tenant.memberships WHERE user_id = $1`, [users.finance.id]);
    const admin = await query<{ membership_id: string }>(`SELECT membership_id FROM tenant.memberships WHERE user_id = $1`, [users.admin.id]);
    const setFor = (u: User, membershipId: string, extra: Json = {}) => call('salaries', 'PUT', u, { body: { action: 'set_salary', membershipId, payType: 'monthly', baseAmount: 4.35, ...extra } });
    assert.equal((await setFor(users.finance, finance[0].membership_id)).status, 403, 'own salary');
    assert.equal((await setFor(users.finance, admin[0].membership_id)).status, 403, 'an admin\'s salary');
    // F-016: saving an unchanged salary adds no history row
    const effectiveFrom = `${month}-01`;
    await must(setFor(users.admin, finance[0].membership_id, { effectiveFrom }));
    assert.equal((await must(setFor(users.admin, finance[0].membership_id, { effectiveFrom }))).unchanged, true);
    assert.equal((await must(call('salaries', 'GET', users.admin, { search: `?view=history&membershipId=${finance[0].membership_id}` }))).length, 1);

    // F-003: a past month uses the salary in effect then
    const coach = await member('Instructor', north);
    const prev = threeBack.slice(0, 7);
    await must(setFor(users.finance, coach.membershipId, { baseAmount: 10000, effectiveFrom: threeBack }));
    await must(setFor(users.finance, coach.membershipId, { baseAmount: 15000, effectiveFrom }));
    await must(call('salaries', 'POST', users.finance, { body: { action: 'generate', month: prev } }));
    await must(call('salaries', 'POST', users.finance, { body: { action: 'generate', month } }));
    const slip = async (m: string, id: string) => (await must(call('salaries', 'GET', users.finance, { search: `?view=payroll&month=${m}` }))).payouts.find((p: Json) => p.membershipId === id);
    assert.equal((await slip(prev, coach.membershipId)).netAmount, 10000);
    const coachNow = await slip(month, coach.membershipId);
    assert.equal(coachNow.netAmount, 15000);
    // F-005: Finance cannot pay their own payslip
    const ownSlip = await slip(month, finance[0].membership_id);
    assert.equal((await call('salaries', 'PUT', users.finance, { body: { action: 'pay', payoutId: ownSlip.payoutId } })).status, 403);

    // F-004: branch managers never see salary payments
    await must(call('salaries', 'PUT', users.finance, { body: { action: 'pay', payoutId: coachNow.payoutId } }));
    const bmView = await must(call('expenses', 'GET', users.bm, { search: '?includeVoid=true' }));
    assert.ok(bmView.expenses.every((e: Json) => e.source !== 'payroll'), 'no payroll rows for a branch manager');
    const financeView = await must(call('expenses', 'GET', users.finance, { search: '?category=Salaries' }));
    const coachExpense = financeView.expenses.find((e: Json) => e.branchId === north && !e.isVoid);
    assert.ok(coachExpense, 'Finance sees it');
    assert.equal((await call('expenses', 'DELETE', users.bm, { search: `?expenseId=${coachExpense.expenseId}` })).status, 404);

    // F-002: a payslip with net pay 0 gets a clear message, not a database error
    const zero = await member('Staff', main);
    await must(setFor(users.admin, zero.membershipId, { baseAmount: 1000, deductions: [{ name: 'Advance', amount: 1000 }], effectiveFrom }));
    await must(call('salaries', 'POST', users.finance, { body: { action: 'generate', month } }));
    const zeroSlip = await slip(month, zero.membershipId);
    const r = await call('salaries', 'PUT', users.finance, { body: { action: 'pay', payoutId: zeroSlip.payoutId } });
    assert.equal(r.status, 400);
    assert.match(r.detail, /net pay is 0/);
});

test('retest fixes: an old effective date can be kept (F-020); arrays are not numbers (F-019)', async () => {
    const old = await member('Staff', main);
    const oldDate = (() => { const t = new Date(); t.setUTCFullYear(t.getUTCFullYear() - 3); return t.toISOString().slice(0, 10); })();
    // Saved directly: such a row can exist from before the 2-year rule or when time has passed
    await query(`INSERT INTO tenant.staff_salaries (tenant_id, membership_id, pay_type, base_amount, effective_from) VALUES ($1, $2, 'monthly', 9000, $3)`, [tenantId, old.membershipId, oldDate]);
    const set = (extra: Json) => call('salaries', 'PUT', users.admin, { body: { action: 'set_salary', membershipId: old.membershipId, payType: 'monthly', baseAmount: 9000, paymentMethod: 'Bank Transfer', effectiveFrom: oldDate, ...extra } });
    assert.equal((await must(set({}))).unchanged, true, 'unchanged save with the stored old date');
    await must(set({ baseAmount: 9500 }));
    const older = (() => { const t = new Date(`${oldDate}T00:00:00Z`); t.setUTCDate(t.getUTCDate() - 1); return t.toISOString().slice(0, 10); })();
    assert.equal((await set({ effectiveFrom: older })).status, 400, 'any other date over 2 years back is still refused');
    assert.equal((await call('expenses', 'POST', users.admin, { body: { category: 'Travel', title: 'Array', amount: [5], expenseDate: today } })).status, 400);
});

test('expenses: permanent delete for manual expenses, never salary ones; a copy stays in the audit log', async () => {
    const add = await must(call('expenses', 'POST', users.admin, { body: { category: 'Supplies', title: 'Delete me', amount: 75.5, expenseDate: today } }));
    assert.equal((await call('expenses', 'DELETE', users.staff, { search: `?expenseId=${add.expenseId}&permanent=true` })).status, 403);
    await must(call('expenses', 'DELETE', users.admin, { search: `?expenseId=${add.expenseId}&permanent=true` }));
    assert.equal((await query('SELECT 1 FROM billing.expenses WHERE expense_id = $1', [add.expenseId])).length, 0);
    const [log] = await query<{ details: Json }>(`SELECT details FROM audit.compliance_logs WHERE action = 'expense.deleted' AND entity_id = $1`, [add.expenseId]);
    assert.equal(log.details.title, 'Delete me');
    assert.equal((await call('expenses', 'DELETE', users.admin, { search: `?expenseId=${add.expenseId}&permanent=true` })).status, 404, 'already gone');
    const salary = (await must(call('expenses', 'GET', users.admin, { search: '?category=Salaries&includeVoid=true' }))).expenses[0];
    if (salary) assert.equal((await call('expenses', 'DELETE', users.admin, { search: `?expenseId=${salary.expenseId}&permanent=true` })).status, 409, 'salary payments are changed in Staff Salaries');
});


test('expenses: a typed category ("Other") is saved; a typed standard name is stored as the standard one; typed ones can be filtered', async () => {
    const add = (body: Json) => call('expenses', 'POST', users.admin, { body });
    await must(add({ category: 'Trophies & Medals', title: 'Winner trophies', amount: 1200, expenseDate: today, paymentMethod: 'Cash', branchId: main }));
    const std = await must(add({ category: 'travel', title: 'Team bus', amount: 800, expenseDate: today, paymentMethod: 'Cash', branchId: main }));
    const all = await must(call('expenses', 'GET', users.finance));
    assert.ok(all.categories.includes('Trophies & Medals'), 'typed category offered again');
    assert.equal(all.expenses.find((e: Json) => e.expenseId === std.expenseId).category, 'Travel');
    const filtered = await must(call('expenses', 'GET', users.finance, { search: '?category=Trophies%20%26%20Medals' }));
    assert.deepEqual(filtered.expenses.map((e: Json) => e.title), ['Winner trophies']);
});

test('QA B-12: a branch manager only sees the typed categories of their own branch', async () => {
    await must(call('expenses', 'POST', users.admin, { body: { category: 'QA Main Secret Cat', title: 'Main only', amount: 10, expenseDate: today, branchId: main } }));
    await must(call('expenses', 'POST', users.bm, { body: { category: 'QA North Cat', title: 'North only', amount: 10, expenseDate: today } }));
    const north = (await must(call('expenses', 'GET', users.bm))).categories as string[];
    assert.ok(north.includes('QA North Cat') && !north.includes('QA Main Secret Cat'));
    const all = (await must(call('expenses', 'GET', users.admin))).categories as string[];
    assert.ok(all.includes('QA North Cat') && all.includes('QA Main Secret Cat'), 'academy-wide users see every typed category');
});
