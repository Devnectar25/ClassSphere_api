// Expense categories follow the academy type (GET /expenses → categories): common running costs, the type's own spending,
// then Other; categories already used that are not in the list are still offered. Real route handler on a throw-away database.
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
const expenses = await import('@/app/api/v1/expenses/route');

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
let n = 0;

async function academy(type: string) {
    const t = await callFn<{ tenantId: string }>('tenant.fn_tenant_create', `${type} Academy`, `${type.toLowerCase()}-${randomUUID().slice(0, 6)}`, type, 'INR', 'Asia/Kolkata', 'Enterprise', null, null, null, randomUUID());
    const [u] = await query<{ user_id: string }>(`INSERT INTO identity_app.users (email, full_name, password_hash) VALUES ($1, 'Owner', 'x') RETURNING user_id`, [`owner${++n}@example.com`]);
    await query(`INSERT INTO tenant.memberships (tenant_id, user_id, role) VALUES ($1, $2, 'TenantAdmin')`, [t.tenantId, u.user_id]);
    return { tenantId: t.tenantId, owner: u.user_id };
}
async function call(a: { tenantId: string; owner: string }, method: 'GET' | 'POST', body?: Json) {
    const token = signToken({ sub: a.owner, name: 'Owner', tid: a.tenantId, role: 'TenantAdmin' as Json, bid: null, pa: false });
    const res = await (expenses as Json)[method](new NextRequest('http://localhost/api/v1/expenses', {
        method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
    }));
    const json: Json = await res.json();
    return { status: res.status as number, data: json.data, detail: json.detail as string };
}

before(async () => { await applyScripts(['migrations', 'functions']); });
after(async () => { await closeDb(); });

describe('expense categories per academy type', () => {
    test('dance: costumes and performances, not tournaments; Other comes last', async () => {
        const cats: string[] = (await call(await academy('Dance'), 'GET')).data.categories;
        for (const c of ['Rent', 'Salaries', 'Costumes', 'Performance Expenses', 'Music & Sound', 'Other']) assert.ok(cats.includes(c), c);
        for (const c of ['Tournament Expenses', 'Sports Equipment', 'Exam Board Fees']) assert.ok(!cats.includes(c), c);
        assert.equal(cats.at(-1), 'Other');
    });

    test('sports, music, creative and tuition each get their own', async () => {
        const of = async (type: string) => (await call(await academy(type), 'GET')).data.categories as string[];
        const sports = await of('Sports'), music = await of('Music'), arts = await of('Arts'), tuition = await of('Tuition');
        assert.ok(sports.includes('Tournament Expenses') && sports.includes('Ground & Facility Booking') && !sports.includes('Costumes'));
        assert.ok(music.includes('Instrument Purchase & Repair') && music.includes('Exam Board Fees') && !music.includes('Tournament Expenses'));
        assert.ok(arts.includes('Exhibition Expenses') && arts.includes('Art Supplies & Materials'));
        assert.ok(tuition.includes('Books & Study Material') && !tuition.includes('Costumes'));
    });

    test('a category already used that is not in the list is still offered (older expenses stay filterable)', async () => {
        const a = await academy('Dance');
        const today = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
        const r = await call(a, 'POST', { category: 'Supplies', title: 'Ghungroo bells', amount: 1200, expenseDate: today, paymentMethod: 'Cash' });
        assert.equal(r.status, 201, r.detail);
        const cats: string[] = (await call(a, 'GET')).data.categories;
        assert.ok(cats.includes('Supplies'), 'the earlier common category in use is kept');
        assert.equal(cats.filter(c => c === 'Supplies').length, 1);
        assert.equal(cats.at(-1), 'Other', 'Other stays last');
    });
});
