// POST /staff/send-credentials: staff sign-in details emailed through the server's SMTP settings.
// Real route handler on a throw-away in-memory database, and a fake SMTP server on 127.0.0.1, so no email leaves the machine.
import test, { before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import net from 'node:net';

delete process.env.DATABASE_URL;
process.env.DATABASE_DIR = 'memory://';
process.env.AUTH_SECRET = 'test-secret-for-session-tokens-0123456789';
for (const k of ['SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM', 'MAIL_FROM']) delete process.env[k];

const { NextRequest } = await import('next/server');
const { callFn, query, closeDb } = await import('@/lib/db/db');
const { applyScripts } = await import('../database/migrate.ts');
const { signToken } = await import('@/lib/auth');
const route = await import('@/app/api/v1/staff/send-credentials/route');

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type User = { id: string; role: string; branch: string | null; tenant: string; membershipId: string; email: string };
let tenantId = '', main = '', north = '';
let admin: User, manager: User, finance: User, instructor: User, guardian: User, outsider: User;
let n = 0;

/** Minimal SMTP server that records each message's recipients and data. */
const received: { rcpt: string[]; data: string }[] = [];
const smtp = net.createServer(socket => {
    let rcpt: string[] = [], inData = false, buf = '';
    socket.write('220 fake ESMTP\r\n');
    socket.on('data', chunk => {
        buf += chunk.toString();
        if (inData) {
            const end = buf.indexOf('\r\n.\r\n');
            if (end < 0) return;
            received.push({ rcpt, data: buf.slice(0, end) });
            buf = buf.slice(end + 5); inData = false; rcpt = [];
            socket.write('250 queued\r\n');
        }
        let i;
        while (!inData && (i = buf.indexOf('\r\n')) >= 0) {
            const line = buf.slice(0, i); buf = buf.slice(i + 2);
            const cmd = line.slice(0, 4).toUpperCase();
            if (cmd === 'EHLO' || cmd === 'HELO') socket.write('250 fake\r\n');
            else if (cmd === 'RCPT') { rcpt.push(line.replace(/^RCPT TO:\s*<?([^>]*)>?.*$/i, '$1')); socket.write('250 ok\r\n'); }
            else if (cmd === 'DATA') { inData = true; socket.write('354 go\r\n'); }
            else if (cmd === 'QUIT') { socket.end('221 bye\r\n'); }
            else socket.write('250 ok\r\n');
        }
    });
});

async function call(u: User, body: Json) {
    const token = signToken({ sub: u.id, name: u.role, tid: u.tenant, role: u.role as Json, bid: u.branch, pa: false });
    const res = await route.POST(new NextRequest('http://localhost/x', {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    }));
    const json: Json = await res.json();
    return { status: res.status as number, data: json.data, detail: json.detail as string };
}
async function user(role: string, branch: string | null = null, tenant = tenantId): Promise<User> {
    const email = `${role.toLowerCase()}${++n}@example.com`;
    const [u] = await query<{ user_id: string }>(`INSERT INTO identity_app.users (email, full_name, password_hash) VALUES ($1, $2, 'x') RETURNING user_id`, [email, `${role} ${n}`]);
    const [m] = await query<{ membership_id: string }>(`INSERT INTO tenant.memberships (tenant_id, user_id, role, branch_id) VALUES ($1, $2, $3, $4) RETURNING membership_id`, [tenant, u.user_id, role, branch]);
    return { id: u.user_id, role, branch, tenant, membershipId: String(m.membership_id), email };
}

before(async () => {
    await applyScripts(['migrations', 'functions']);
    const t = await callFn<{ tenantId: string; branchId: string }>('tenant.fn_tenant_create', 'Harmony Music', `harmony-${randomUUID().slice(0, 6)}`, 'Music', 'INR', 'Asia/Kolkata', 'Enterprise', null, null, null, randomUUID());
    tenantId = t.tenantId; main = t.branchId;
    [{ branch_id: north }] = await query<{ branch_id: string }>(`INSERT INTO tenant.branches (tenant_id, name, code) VALUES ($1, 'North Studio', 'N') RETURNING branch_id`, [tenantId]);
    admin = await user('TenantAdmin');
    manager = await user('BranchManager', north);
    finance = await user('Finance');
    instructor = await user('Instructor', main);
    guardian = await user('Guardian');
    const other = await callFn<{ tenantId: string }>('tenant.fn_tenant_create', 'Rival Music', `rival-${randomUUID().slice(0, 6)}`, 'Music', 'INR', 'Asia/Kolkata', 'Enterprise', null, null, null, randomUUID());
    outsider = await user('Instructor', null, other.tenantId);
    await new Promise<void>(r => smtp.listen(0, '127.0.0.1', () => r()));
});
after(async () => { smtp.close(); await closeDb(); });

describe('staff sign-in details by email', () => {
    test('without SMTP settings it answers 503 and sends nothing', async () => {
        const r = await call(admin, { membershipId: instructor.membershipId, password: 'Coach@1234' });
        assert.equal(r.status, 503, r.detail);
        assert.match(r.detail, /Copy credentials/);
    });

    test('sends to the member\'s own sign-in email through SMTP', async () => {
        process.env.SMTP_HOST = '127.0.0.1';
        process.env.SMTP_PORT = String((smtp.address() as net.AddressInfo).port);
        process.env.MAIL_FROM = 'academy@example.com';
        const r = await call(admin, { membershipId: instructor.membershipId, password: 'Coach@1234', loginUrl: 'http://localhost:3000/login', roleName: 'Coach', to: 'someone-else@example.com' });
        assert.equal(r.status, 200, r.detail);
        assert.equal(r.data.to, instructor.email);
        assert.equal(received.length, 1);
        assert.deepEqual(received[0].rcpt, [instructor.email], 'a "to" in the body is ignored');
        assert.match(received[0].data, /Coach@1234/);
        assert.match(received[0].data, /Harmony Music Coach account is ready/);
        assert.match(received[0].data, /http:\/\/localhost:3000\/login/);

        const reset = await call(admin, { membershipId: instructor.membershipId, password: 'Coach@5678', reset: true });
        assert.equal(reset.status, 200, reset.detail);
        assert.match(received[1].data, /password has been reset/);
    });

    test('same scope as resetting a password', async () => {
        const before = received.length;
        assert.equal((await call(manager, { membershipId: instructor.membershipId, password: 'Coach@1234' })).status, 403, 'branch managers have no staff.write');
        assert.equal((await call(finance, { membershipId: instructor.membershipId, password: 'Coach@1234' })).status, 403, 'no staff.write');
        assert.equal((await call(admin, { membershipId: guardian.membershipId, password: 'Parent@1234' })).status, 404, 'parents are emailed from Guardians');
        assert.equal((await call(admin, { membershipId: outsider.membershipId, password: 'Coach@1234' })).status, 404, 'another academy\'s staff');
        assert.equal(received.length, before, 'nothing was sent');
    });

    test('a rejected SMTP sign-in is explained, not "unexpected error"', async () => {
        // A server that asks for a login and refuses it, like Gmail with a wrong App Password
        const strict = net.createServer(socket => {
            socket.write('220 strict ESMTP\r\n');
            socket.on('data', chunk => {
                for (const line of chunk.toString().split('\r\n').filter(Boolean)) {
                    const cmd = line.slice(0, 4).toUpperCase();
                    if (cmd === 'EHLO') socket.write('250-strict\r\n250 AUTH PLAIN LOGIN\r\n');
                    else if (cmd === 'AUTH') socket.write('535 5.7.8 Username and Password not accepted\r\n');
                    else if (cmd === 'QUIT') socket.end('221 bye\r\n');
                    else socket.write('250 ok\r\n');
                }
            });
        });
        await new Promise<void>(r => strict.listen(0, '127.0.0.1', () => r()));
        const saved = { port: process.env.SMTP_PORT };
        process.env.SMTP_PORT = String((strict.address() as net.AddressInfo).port);
        process.env.SMTP_USER = 'academy@example.com';
        process.env.SMTP_PASS = 'wrong-password';
        try {
            const r = await call(admin, { membershipId: instructor.membershipId, password: 'Coach@1234' });
            assert.equal(r.status, 502, r.detail);
            assert.match(r.detail, /rejected the sign-in/);
            assert.doesNotMatch(r.detail, /wrong-password|unexpected/);
        } finally {
            process.env.SMTP_PORT = saved.port;
            delete process.env.SMTP_USER; delete process.env.SMTP_PASS;
            strict.close();
        }
    });

    test('validates the request', async () => {
        assert.equal((await call(admin, { password: 'Coach@1234' })).status, 400);
        assert.equal((await call(admin, { membershipId: instructor.membershipId })).status, 400);
        assert.equal((await call(admin, { membershipId: instructor.membershipId, password: 'a\r\nBcc: x@example.com' })).status, 400);
        assert.equal((await call(admin, { membershipId: instructor.membershipId, password: 'Coach@1234', loginUrl: 'javascript:alert(1)' })).status, 400);
    });
});
