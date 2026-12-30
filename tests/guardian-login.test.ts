// Parent portal invites keep an existing password; only an explicit reset changes it. In-memory database, no email sent.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

delete process.env.DATABASE_URL;
for (const k of ['SMTP_HOST', 'SMTP_FROM', 'MAIL_FROM']) delete process.env[k];
process.env.DATABASE_DIR = 'memory://';
process.env.AUTH_SECRET = 'test-secret-for-session-tokens-0123456789';

const { NextRequest } = await import('next/server');
const nodemailer = (await import('nodemailer')).default;
const { callFn, query, closeDb } = await import('@/lib/db/db');
const { applyScripts } = await import('../database/migrate.ts');
const { signToken, verifyPassword } = await import('@/lib/auth');
const access = await import('@/app/api/v1/guardians/portal-access/route');
const send = await import('@/app/api/v1/guardians/send-credentials/route');
const guardians = await import('@/app/api/v1/guardians/route');

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
let tenantId = '', studentId = '';
let admin = '', n = 0;
const mails: Json[] = [];

async function post(route: Json, body: Json, user = admin, role = 'TenantAdmin') {
    const token = signToken({ sub: user, name: role, tid: tenantId, role: role as Json, bid: null, pa: false });
    const res = await route.POST(new NextRequest('http://localhost/x', {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    }));
    const json: Json = await res.json();
    return { status: res.status as number, data: json.data, detail: json.detail as string };
}
async function parent(email = `parent${++n}@example.com`) {
    const g = await callFn<{ guardianId: string }>('academics.fn_guardian_create', tenantId, 'Asha', 'Rao', 'Mother', '+919800000000', email, [studentId], admin);
    return { id: g.guardianId, email };
}
const hashOf = async (email: string) =>
    (await query<{ password_hash: string }>(`SELECT password_hash FROM identity_app.users WHERE lower(email) = $1`, [email]))[0]?.password_hash;
const invite = async (guardianId: string, extra: Json = {}) => {
    const r = await post(access, { guardianId, ...extra });
    assert.equal(r.status, 200, r.detail);
    return r.data.credentials;
};

before(async () => {
    await applyScripts(['migrations', 'functions']);
    const t = await callFn<{ tenantId: string; branchId: string }>('tenant.fn_tenant_create', 'Bright', 'bright', 'Coaching', 'INR', 'Asia/Kolkata', 'Enterprise', null, null, null, randomUUID());
    tenantId = t.tenantId;
    const [u] = await query<{ user_id: string }>(`INSERT INTO identity_app.users (email, full_name, password_hash) VALUES ('admin@example.com', 'Admin', 'x') RETURNING user_id`);
    admin = u.user_id;
    await query(`INSERT INTO tenant.memberships (tenant_id, user_id, role) VALUES ($1, $2, 'TenantAdmin')`, [tenantId, admin]);
    const [c] = await query<{ course_id: string }>(`INSERT INTO academics.courses (tenant_id, title, code, category, tuition_amount, duration_months, branch_id) VALUES ($1, 'C', 'C', 'X', 1000, 12, $2) RETURNING course_id`, [tenantId, t.branchId]);
    const [b] = await query<{ batch_id: string }>(`INSERT INTO academics.batches (tenant_id, course_id, branch_id, name, start_date) VALUES ($1, $2, $3, 'B', CURRENT_DATE) RETURNING batch_id`, [tenantId, c.course_id, t.branchId]);
    studentId = (await callFn<{ studentId: string }>('academics.fn_student_create', tenantId, 'Kid', 'Rao', 'kid@example.com', null, '2010-01-01', null, null, null, b.batch_id, t.branchId, admin)).studentId;
});
after(closeDb);

test('the first invite creates a password; later invites keep it', async () => {
    const p = await parent();
    const first = await invite(p.id);
    assert.ok(first.password);
    const hash = await hashOf(p.email);
    assert.ok(verifyPassword(first.password, hash));

    const again = await invite(p.id);
    assert.equal(again.password, null);
    assert.equal(again.existingAccount, false);
    assert.equal(await hashOf(p.email), hash);
});

test('an invite turns a disabled login back on without changing its password', async () => {
    const p = await parent();
    await invite(p.id);
    const hash = await hashOf(p.email);
    await query(`UPDATE identity_app.users SET is_active = false WHERE lower(email) = $1`, [p.email]);
    await invite(p.id);
    const [u] = await query<{ is_active: boolean }>(`SELECT is_active FROM identity_app.users WHERE lower(email) = $1`, [p.email]);
    assert.equal(u.is_active, true);
    assert.equal(await hashOf(p.email), hash);
});

test('only an explicit reset, or a chosen password, replaces it', async () => {
    const p = await parent();
    const first = await invite(p.id);
    const reset = await invite(p.id, { reset: true });
    assert.ok(reset.password && reset.password !== first.password);
    assert.ok(verifyPassword(reset.password, await hashOf(p.email)));
    assert.equal(verifyPassword(first.password, await hashOf(p.email)), false);

    const chosen = await invite(p.id, { reset: true, password: 'Chosen@2468' });
    assert.equal(chosen.password, 'Chosen@2468');
    assert.ok(verifyPassword('Chosen@2468', await hashOf(p.email)));
});

test('a sign-in used elsewhere is never reset: the parent gets an account of their own (045_account_contexts)', async () => {
    // The owner's email used for a parent: a separate parent account with its own password, the owner's left as it was
    const p = await parent('admin@example.com');
    const r = await invite(p.id, { reset: true });
    assert.equal(r.existingAccount, false);
    assert.ok(r.password, 'the new parent account has a password to share');
    const [owner] = await query<{ password_hash: string }>(`SELECT password_hash FROM identity_app.users WHERE lower(email) = 'admin@example.com' AND account_tenant_id IS NULL`);
    assert.equal(owner.password_hash, 'x');
    const [own] = await query<{ password_hash: string; account_portal: string }>(`SELECT password_hash, account_portal FROM identity_app.users WHERE lower(email) = 'admin@example.com' AND account_tenant_id IS NOT NULL`);
    assert.equal(own.account_portal, 'parent');
    assert.ok(verifyPassword(r.password!, own.password_hash));
});

test('adding a guardian with a login keeps the password of an existing parent account', async () => {
    const p = await parent();
    await invite(p.id);
    const hash = await hashOf(p.email);
    await query(`UPDATE academics.guardians SET email = 'moved@example.com', user_id = NULL WHERE guardian_id = $1`, [p.id]);
    const r = await post(guardians, { firstName: 'Asha', lastName: 'Rao', phone: '+919800000001', email: p.email, studentIds: [studentId], createLogin: true });
    assert.equal(r.status, 201, r.detail);
    assert.equal(r.data.credentials.password, null);
    assert.equal(await hashOf(p.email), hash);
});

test('a parent cannot invite or reset', async () => {
    const p = await parent();
    await invite(p.id);
    const [u] = await query<{ user_id: string }>(`SELECT user_id FROM identity_app.users WHERE lower(email) = $1`, [p.email]);
    assert.equal((await post(access, { guardianId: p.id, reset: true }, u.user_id, 'Guardian')).status, 403);
});

test('emails: reset wording, no password for a kept login, only this academy\'s guardians', async () => {
    const p = await parent();
    assert.equal((await post(send, { to: p.email })).status, 503);

    // A fake transport stands in for the mail server
    process.env.SMTP_HOST = 'localhost'; process.env.SMTP_FROM = 'test@example.com';
    nodemailer.createTransport = (() => ({ sendMail: async (m: Json) => { mails.push(m); } })) as Json;

    assert.equal((await post(send, { to: p.email, password: 'New@12345', reset: true, portalUrl: 'https://x.test/login' })).status, 200);
    assert.match(mails[0].subject, /new Bright Parent Portal password/);
    assert.match(mails[0].text, /old password no longer works[\s\S]*Password   : New@12345/);

    assert.equal((await post(send, { to: p.email })).status, 200);
    assert.match(mails[1].text, /account is active[\s\S]*use your existing password/);
    assert.doesNotMatch(mails[1].text, /change this password/);

    assert.equal((await post(send, { to: 'stranger@example.com', password: 'x' })).status, 404);
    assert.equal((await post(send, { password: 'x' })).status, 400);
    assert.equal(mails.length, 2);
});
