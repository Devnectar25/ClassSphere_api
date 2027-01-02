// Role & Page Access is saved on the academy and enforced by the API (QA O-1). Real route handlers on a throw-away database.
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
const route = (p: string): Promise<any> => import(`@/app/api/v1/${p}/route`); // eslint-disable-line @typescript-eslint/no-explicit-any
const api = Object.fromEntries(await Promise.all(['page-access', 'invoices', 'notices', 'students', 'reports'].map(async p => [p, await route(p)] as const)));

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type User = { id: string; role: string; branch: string | null };
let tenantId = '', main = '';
let admin: User, finance: User, staff: User, manager: User, instructor: User;
let n = 0;

async function call(path: string, method: string, u: User, body?: Json, search = '') {
    const token = signToken({ sub: u.id, name: u.role, tid: tenantId, role: u.role as Json, bid: u.branch, pa: false });
    const res = await api[path][method](new NextRequest(`http://localhost/api/v1/${path}${search}`, {
        method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }));
    const json: Json = await res.json();
    return { status: res.status as number, data: json.data, detail: json.detail as string };
}
async function member(role: string, branch: string | null = null): Promise<User> {
    const [u] = await query<{ user_id: string }>(`INSERT INTO identity_app.users (email, full_name, password_hash) VALUES ($1, $2, 'x') RETURNING user_id`, [`${role.toLowerCase()}${++n}@example.com`, `${role} ${n}`]);
    await query(`INSERT INTO tenant.memberships (tenant_id, user_id, role, branch_id) VALUES ($1, $2, $3, $4)`, [tenantId, u.user_id, role, branch]);
    return { id: u.user_id, role, branch };
}
const set = (role: string, path: string, access: string) => call('page-access', 'PUT', admin, { role, path, access });

before(async () => {
    await applyScripts(['migrations', 'functions']);
    const t = await callFn<{ tenantId: string; branchId: string }>('tenant.fn_tenant_create', 'Access Music', `access-${randomUUID().slice(0, 6)}`, 'Music', 'INR', 'Asia/Kolkata', 'Enterprise', null, null, null, randomUUID());
    tenantId = t.tenantId; main = t.branchId;
    admin = await member('TenantAdmin'); finance = await member('Finance'); staff = await member('Staff', main);
    manager = await member('BranchManager', main); instructor = await member('Instructor', main);
});
after(async () => { await closeDb(); });

describe('Role & Page Access', () => {
    test('only the academy owner changes it; the owner cannot be restricted; bad input is refused', async () => {
        assert.equal((await call('page-access', 'PUT', manager, { role: 'Staff', path: '/dashboard/notices', access: 'none' })).status, 403);
        assert.equal((await call('page-access', 'PUT', instructor, { role: 'Staff', path: '/dashboard/notices', access: 'none' })).status, 403);
        assert.equal((await set('TenantAdmin', '/dashboard/invoices', 'none')).status, 400);
        assert.equal((await set('Finance', '/dashboard/nowhere', 'none')).status, 400);
        assert.equal((await set('Finance', '/dashboard/invoices', 'maybe')).status, 400);
    });

    test('"No access" on an own page refuses reading and changing it; others keep their access', async () => {
        assert.equal((await call('invoices', 'GET', finance)).status, 200);
        assert.equal((await set('Finance', '/dashboard/invoices', 'none')).status, 200);
        const r = await call('invoices', 'GET', finance);
        assert.equal(r.status, 403);
        assert.match(r.detail, /turned off Invoices for your role/);
        assert.equal((await call('invoices', 'GET', admin)).status, 200, 'the owner is never restricted');
        const saved = (await call('page-access', 'GET', finance)).data.access;
        assert.equal(saved.Finance['/dashboard/invoices'], 'none', 'members can read their own settings (the menu uses them)');
    });

    test('each role reads only its own restrictions; parents read none (owner QA O-23)', async () => {
        assert.equal((await set('Staff', '/dashboard/notices', 'read')).status, 200);
        const own = (await call('page-access', 'GET', finance)).data.access;
        assert.deepEqual(Object.keys(own), ['Finance'], 'Finance does not see the other roles');
        assert.equal((await call('page-access', 'GET', instructor)).data.access.Staff, undefined);
        assert.ok((await call('page-access', 'GET', admin)).data.access.Staff, 'the owner sees every role');
        assert.ok((await call('page-access', 'GET', manager)).data.access.Finance, 'a branch manager (Staff page) sees every role');
        const parent = await member('Guardian');
        assert.equal((await call('page-access', 'GET', parent)).status, 403);
        assert.equal((await call('page-access', 'PUT', admin, { role: 'Staff', reset: true })).status, 200);
    });

    test('"View only" lets the role read but refuses changes', async () => {
        assert.equal((await set('Staff', '/dashboard/notices', 'read')).status, 200);
        assert.equal((await call('notices', 'GET', staff)).status, 200);
        const w = await call('notices', 'POST', staff, { title: 'Hello', content: 'World', noticeType: 'notice', priority: 'normal', targetAudience: 'all', status: 'published' });
        assert.equal(w.status, 403);
        assert.match(w.detail, /set Notices & Events to view only/);
    });

    test('a shared page turned off still lists for other pages, but refuses changes', async () => {
        assert.equal((await set('Staff', '/dashboard/students', 'none')).status, 200);
        assert.equal((await call('students', 'GET', staff)).status, 200, 'pickers on other pages keep working');
        assert.equal((await call('students', 'POST', staff, { firstName: 'Ann', lastName: 'Lee' })).status, 403);
    });

    test('Reports turned off does not break the dashboard', async () => {
        assert.equal((await set('BranchManager', '/dashboard/reports', 'none')).status, 200);
        assert.equal((await call('reports', 'GET', manager, undefined, '?type=dashboard')).status, 200);
        assert.equal((await call('reports', 'GET', manager, undefined, '?type=collection')).status, 403);
    });

    test('"Full" and reset give the normal access back', async () => {
        assert.equal((await set('Finance', '/dashboard/invoices', 'full')).status, 200);
        assert.equal((await call('invoices', 'GET', finance)).status, 200);
        assert.equal((await call('page-access', 'PUT', admin, { role: 'Staff', reset: true })).status, 200);
        const after = await call('students', 'POST', staff, { firstName: 'Ann', lastName: 'Lee' });
        assert.doesNotMatch(after.detail ?? '', /turned off|view only/, 'no longer refused by page access (other rules may still apply)');
    });
});
