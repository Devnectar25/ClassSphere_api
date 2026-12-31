// Dashboard cards for academy types without tournaments (GET /reports?type=dashboard → categoryCards): music recitals and
// recital/rental fees, dance performances, creative exhibitions (none for tuition, sports or karate). Real route handler on a throw-away database.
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
const { academyToday } = await import('@/lib/billing/course-period');
const reports = await import('@/app/api/v1/reports/route');

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type Academy = { tenantId: string; main: string; north: string; admin: string; manager: string; course: string; batch: string; northBatch: string; today: string };
let n = 0;

async function academy(type: string): Promise<Academy> {
    const t = await callFn<{ tenantId: string; branchId: string }>('tenant.fn_tenant_create', `${type} Test Academy`, `${type.toLowerCase()}-${randomUUID().slice(0, 6)}`, type, 'INR', 'Asia/Kolkata', 'Enterprise', null, null, null, randomUUID());
    const [{ branch_id: north }] = await query<{ branch_id: string }>(`INSERT INTO tenant.branches (tenant_id, name, code) VALUES ($1, 'North', 'N${++n}') RETURNING branch_id`, [t.tenantId]);
    const member = async (role: string, branch: string | null) => {
        const [u] = await query<{ user_id: string }>(`INSERT INTO identity_app.users (email, full_name, password_hash) VALUES ($1, $2, 'x') RETURNING user_id`, [`${role.toLowerCase()}${++n}@example.com`, role]);
        await query(`INSERT INTO tenant.memberships (tenant_id, user_id, role, branch_id) VALUES ($1, $2, $3, $4)`, [t.tenantId, u.user_id, role, branch]);
        return u.user_id;
    };
    const admin = await member('TenantAdmin', null), manager = await member('BranchManager', t.branchId);
    const [c] = await query<{ course_id: string }>(`INSERT INTO academics.courses (tenant_id, title, code, category, tuition_amount, duration_months) VALUES ($1, 'Program', $2, 'General', 1000, 12) RETURNING course_id`, [t.tenantId, `P${++n}`]);
    const batch = async (branch: string) => (await query<{ batch_id: string }>(`INSERT INTO academics.batches (tenant_id, course_id, branch_id, name, start_date) VALUES ($1, $2, $3, $4, CURRENT_DATE - 30) RETURNING batch_id`, [t.tenantId, c.course_id, branch, `Batch ${++n}`]))[0].batch_id;
    return { tenantId: t.tenantId, main: t.branchId, north, admin, manager, course: c.course_id, batch: await batch(t.branchId), northBatch: await batch(north), today: await academyToday({ query }, t.tenantId) };
}
async function student(a: Academy, north = false) {
    return (await callFn<{ studentId: string }>('academics.fn_student_create', a.tenantId, `Kid${++n}`, 'Test', `kid${n}@example.com`, null, '2012-01-01', null, null, null, north ? a.northBatch : a.batch, north ? a.north : a.main, a.admin)).studentId;
}
async function event(a: Academy, kind: string, date: string, status = 'scheduled', branch: string | null = null, entrants: string[] = []) {
    const [e] = await query<{ event_id: string }>(`INSERT INTO activities.events (tenant_id, kind, title, event_date, status, branch_id) VALUES ($1, $2, $3, $4::date, $5, $6) RETURNING event_id`, [a.tenantId, kind, `${kind} ${++n}`, date, status, branch]);
    for (const s of entrants) await query(`INSERT INTO activities.event_participants (event_id, student_id) VALUES ($1, $2)`, [e.event_id, s]);
    return e.event_id;
}
async function invoice(a: Academy, studentId: string, key: string, total: number, paid: number, status = 'pending') {
    await query(`INSERT INTO billing.invoices (tenant_id, invoice_number, student_id, billing_period, subtotal_amount, total_amount, paid_amount, balance_amount, due_date, status, designation, idempotency_key)
                 VALUES ($1, $2, $3, 'Dec 2026', $4, $4, $5, $6, CURRENT_DATE, $7, 'Charge', $8)`, [a.tenantId, `INV-T-${++n}`, studentId, total, paid, status === 'void' ? 0 : total - paid, status, key]);
}
async function issue(a: Academy, kind: string, studentId: string, quantity: number, status = 'issued') {
    const [it] = await query<{ item_id: string }>(`INSERT INTO activities.inventory_items (tenant_id, kind, name, total_quantity) VALUES ($1, $2, $3, 20) RETURNING item_id`, [a.tenantId, kind, `Item ${++n}`]);
    await query(`INSERT INTO activities.inventory_issues (tenant_id, item_id, student_id, quantity, status) VALUES ($1, $2, $3, $4, $5)`, [a.tenantId, it.item_id, studentId, quantity, status]);
}
async function assessment(a: Academy, kind: string, studentId: string, date: string, result = 'pending') {
    await query(`INSERT INTO activities.assessments (tenant_id, student_id, kind, title, assessed_on, result) VALUES ($1, $2, $3, $4, $5::date, $6)`, [a.tenantId, studentId, kind, `${kind} ${++n}`, date, result]);
}
async function cards(a: Academy, as: 'admin' | 'manager') {
    const token = signToken({ sub: as === 'admin' ? a.admin : a.manager, name: as, tid: a.tenantId, role: (as === 'admin' ? 'TenantAdmin' : 'BranchManager') as Json, bid: as === 'admin' ? null : a.main, pa: false });
    const res = await reports.GET(new NextRequest('http://localhost/api/v1/reports?type=dashboard', { headers: { authorization: `Bearer ${token}` } }));
    const json: Json = await res.json();
    assert.equal(res.status, 200, json.detail);
    return json.data.categoryCards;
}
const plus = (day: string, d: number) => new Date(Date.parse(`${day}T00:00:00Z`) + d * 86_400_000).toISOString().slice(0, 10);

before(async () => { await applyScripts(['migrations', 'functions']); });
after(async () => { await closeDb(); });

describe('dashboard cards per academy type', () => {
    test('music: recitals, recital and rental fees, grade exams ahead, instruments on rent; branch manager sees their branch', async () => {
        const a = await academy('Music');
        const s1 = await student(a), s2 = await student(a), sn = await student(a, true);
        const upcoming = await event(a, 'recital', plus(a.today, 5), 'scheduled', a.main, [s1, s2]);
        await event(a, 'recital', a.today, 'scheduled', a.main);
        const northDone = await event(a, 'recital', plus(a.today, -1), 'completed', a.north);
        await event(a, 'recital', plus(a.today, 3), 'cancelled', a.main);
        await event(a, 'tournament', plus(a.today, 4), 'scheduled', null, [s1]); // another kind: not counted
        await invoice(a, s1, `event-entry-${upcoming}-${s1}`, 500, 200);
        await invoice(a, s2, `rental-${randomUUID()}`, 300, 300);
        await invoice(a, s2, `event-entry-${upcoming}-${s2}`, 500, 0, 'void');
        await invoice(a, sn, `event-entry-${northDone}-${sn}`, 400, 0);
        await invoice(a, s1, `tournament-entry-${randomUUID()}-${s1}`, 999, 999); // not a recital fee
        await assessment(a, 'grade-exam', s1, plus(a.today, 10));
        await assessment(a, 'grade-exam', s2, plus(a.today, -10), 'pass');
        await issue(a, 'instrument', s1, 2);
        await issue(a, 'instrument', s2, 1, 'returned');

        const c = await cards(a, 'admin');
        assert.equal(c.category, 'music');
        assert.deepEqual(c.events, { upcoming: 1, inProgress: 1, entries: 2, completedThisYear: 1 });
        assert.deepEqual(c.fees, { invoiced: 1200, collected: 500, outstanding: 700, unpaidInvoices: 2 });
        assert.equal(c.gradeExamsAhead, 1);
        assert.equal(c.itemsIssued, 2);

        const m = await cards(a, 'manager');
        assert.equal(m.events.completedThisYear, 0, 'the North recital is not in the Main manager\'s figures');
        assert.deepEqual(m.fees, { invoiced: 800, collected: 500, outstanding: 300, unpaidInvoices: 1 });
    });

    test('dance: performances, performance fees, costumes issued', async () => {
        const a = await academy('Dance');
        const s1 = await student(a);
        const show = await event(a, 'performance', plus(a.today, 7), 'scheduled', null, [s1]);
        await invoice(a, s1, `event-entry-${show}-${s1}`, 800, 800);
        await invoice(a, s1, `rental-${randomUUID()}`, 100, 0); // rentals count only for music
        await issue(a, 'costume', s1, 3);
        await assessment(a, 'grade-exam', s1, plus(a.today, 2));
        const c = await cards(a, 'admin');
        assert.equal(c.category, 'dance');
        assert.deepEqual(c.events, { upcoming: 1, inProgress: 0, entries: 1, completedThisYear: 0 });
        assert.deepEqual(c.fees, { invoiced: 800, collected: 800, outstanding: 0, unpaidInvoices: 0 });
        assert.equal(c.itemsIssued, 3);
        assert.equal(c.gradeExamsAhead, 1);
    });

    test('creative: exhibitions, kits issued, portfolio reviews this month', async () => {
        const a = await academy('Arts');
        const s1 = await student(a);
        await event(a, 'exhibition', plus(a.today, 1), 'scheduled', null, [s1]);
        await issue(a, 'kit', s1, 1);
        await assessment(a, 'portfolio', s1, a.today, 'reviewed');
        const c = await cards(a, 'admin');
        assert.equal(c.category, 'creative');
        assert.equal(c.events.upcoming, 1);
        assert.equal(c.itemsIssued, 1);
        assert.equal(c.portfolioReviewsThisMonth, 1);
    });

    test('tuition gets no extra cards', async () => {
        const a = await academy('Tuition');
        assert.equal(await cards(a, 'admin'), null);
    });

    test('sports keeps its tournament cards and gets no category cards', async () => {
        const a = await academy('Sports');
        assert.equal(await cards(a, 'admin'), null);
    });
});
