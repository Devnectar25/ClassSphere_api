// Every email to parents and staff uses the academy's branded layout (lib/academy-email.ts): sign-in details for parents and
// staff, invoices, fee reminders and password-reset codes. Real route handlers on a throw-away in-memory database and a fake
// SMTP server on 127.0.0.1, so no email leaves the machine.
import test, { before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import net from 'node:net';

delete process.env.DATABASE_URL;
delete process.env.AUTH_DEMO_OTP;
process.env.DATABASE_DIR = 'memory://';
process.env.AUTH_SECRET = 'test-secret-for-session-tokens-0123456789';
for (const k of ['SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM', 'MAIL_FROM']) delete process.env[k];

const { NextRequest } = await import('next/server');
const { callFn, query, closeDb } = await import('@/lib/db/db');
const { applyScripts } = await import('../database/migrate.ts');
const { signToken } = await import('@/lib/auth');
const staffCreds = await import('@/app/api/v1/staff/send-credentials/route');
const guardianCreds = await import('@/app/api/v1/guardians/send-credentials/route');
const finance = await import('@/app/api/v1/finance/route');
const forgot = await import('@/app/api/v1/auth/forgot-password/route');

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type User = { id: string; role: string; branch: string | null; tenant: string; membershipId: string; email: string };
let tenantId = '', main = '', studentId = '', invoiceId = '';
let admin: User, instructor: User;
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const SVG = 'data:image/svg+xml;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><circle cx="20" cy="20" r="18" fill="#7C3AED"/></svg>').toString('base64');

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

/** The decoded HTML part of a raw message, and the content types of its inline images. */
function parse(raw: string) {
    const m = /Content-Type: text\/html[^\r\n]*\r\nContent-Transfer-Encoding: (\S+)\r\n\r\n([\s\S]*?)\r\n--/i.exec(raw);
    assert.ok(m, 'the message has an HTML part');
    const html = m[1].toLowerCase() === 'base64'
        ? Buffer.from(m[2].replace(/\s+/g, ''), 'base64').toString('utf8')
        : Buffer.from(m[2].replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1').toString('utf8');
    const images = [...raw.matchAll(/Content-Type: (image\/[a-z+]+)[^]*?Content-ID: <academy-logo>/gi)].map(x => x[1]);
    return { html, images };
}

async function post(handler: (req: Json) => Promise<Response>, u: User | null, body: Json) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (u) headers.authorization = `Bearer ${signToken({ sub: u.id, name: u.role, tid: u.tenant, role: u.role as Json, bid: u.branch, pa: false })}`;
    const res = await handler(new NextRequest('http://localhost/x', { method: 'POST', headers, body: JSON.stringify(body) }));
    const json: Json = await res.json();
    return { status: res.status as number, data: json.data, detail: json.detail as string };
}
let n = 0;
async function user(role: string, branch: string | null = null): Promise<User> {
    const email = `${role.toLowerCase()}${++n}@example.com`;
    const [u] = await query<{ user_id: string }>(`INSERT INTO identity_app.users (email, full_name, password_hash) VALUES ($1, $2, 'x') RETURNING user_id`, [email, `${role} Person`]);
    const [m] = await query<{ membership_id: string }>(`INSERT INTO tenant.memberships (tenant_id, user_id, role, branch_id) VALUES ($1, $2, $3, $4) RETURNING membership_id`, [tenantId, u.user_id, role, branch]);
    return { id: u.user_id, role, branch, tenant: tenantId, membershipId: String(m.membership_id), email };
}
const brand = (logo: string) => query(`UPDATE tenant.organizations SET branding = jsonb_build_object('logoUrl', $2::text, 'primaryColor', '#7C3AED',
    'tagline', 'Where every note matters', 'academyAddress', '12 MG Road, Pune', 'academyPhone', '+91 98765 43210') WHERE tenant_id = $1`, [tenantId, logo]);

before(async () => {
    await applyScripts(['migrations', 'functions']);
    const t = await callFn<{ tenantId: string; branchId: string }>('tenant.fn_tenant_create', 'Harmony Music', `harmony-${randomUUID().slice(0, 6)}`, 'Music', 'INR', 'Asia/Kolkata', 'Enterprise', null, null, null, randomUUID());
    tenantId = t.tenantId; main = t.branchId;
    await brand(PNG);
    admin = await user('TenantAdmin');
    instructor = await user('Instructor', main);
    const [c] = await query<{ course_id: string }>(`INSERT INTO academics.courses (tenant_id, title, code, category, tuition_amount, duration_months) VALUES ($1, 'Piano Grade 1', 'PG1', 'Instrumental', 4500, 12) RETURNING course_id`, [tenantId]);
    const [b] = await query<{ batch_id: string }>(`INSERT INTO academics.batches (tenant_id, course_id, branch_id, name, start_date) VALUES ($1, $2, $3, 'Piano Mon 5pm', CURRENT_DATE) RETURNING batch_id`, [tenantId, c.course_id, main]);
    const s = await callFn<{ studentId: string }>('academics.fn_student_create', tenantId, 'Aarav', 'Shah', 'aarav@example.com', null, '2012-01-01', null, null, null, b.batch_id, main, admin.id);
    studentId = s.studentId;
    await callFn('academics.fn_guardian_create', tenantId, 'Meera', 'Shah', 'Mother', '9876500001', 'meera.shah@example.com', [studentId], admin.id);
    const [inv] = await query<{ invoice_id: string }>(
        `INSERT INTO billing.invoices (tenant_id, invoice_number, student_id, billing_period, subtotal_amount, total_amount, paid_amount, balance_amount, due_date, designation)
         VALUES ($1, 'INV-T-0042', $2, '2026-12', 5000, 4500, 1500, 3000, CURRENT_DATE - 10, 'Piano Grade 1 December') RETURNING invoice_id`, [tenantId, studentId]);
    invoiceId = inv.invoice_id;
    await query(`INSERT INTO billing.invoice_items (tenant_id, invoice_id, description, amount) VALUES ($1, $2, 'Tuition Piano Grade 1', 4500), ($1, $2, 'Keyboard rental', 500)`, [tenantId, invoiceId]);
    await new Promise<void>(r => smtp.listen(0, '127.0.0.1', () => r()));
    process.env.SMTP_HOST = '127.0.0.1';
    process.env.SMTP_PORT = String((smtp.address() as net.AddressInfo).port);
    process.env.MAIL_FROM = 'academy@example.com';
});
after(async () => { smtp.close(); await closeDb(); });

function assertBranded(html: string) {
    assert.match(html, /Harmony Music/, 'academy name');
    assert.match(html, /src="cid:academy-logo"/, 'inline academy logo');
    assert.match(html, /#7C3AED/, 'academy colour');
    assert.match(html, /Where every note matters/, 'tagline');
    assert.match(html, /12 MG Road, Pune/, 'address in the footer');
}

describe('branded emails', () => {
    test('staff sign-in details: academy logo, details table, sign-in button', async () => {
        const r = await post(staffCreds.POST, admin, { membershipId: instructor.membershipId, password: 'Coach@1234', loginUrl: 'http://localhost:3000/login', roleName: 'Coach' });
        assert.equal(r.status, 200, r.detail);
        const { html, images } = parse(received.at(-1)!.data);
        assertBranded(html);
        assert.deepEqual(images, ['image/png']);
        assert.match(html, /Coach@1234/);
        assert.match(html, />Sign in &rarr;</);
        assert.match(html, /Security tip:/);
    });

    test('parent sign-in details', async () => {
        const r = await post(guardianCreds.POST, admin, { to: 'meera.shah@example.com', password: 'Parent@4821', portalUrl: 'http://localhost:3000/login' });
        assert.equal(r.status, 200, r.detail);
        const { html } = parse(received.at(-1)!.data);
        assertBranded(html);
        assert.match(html, /Parent Portal account is active/);
        assert.match(html, /Sign in to the Parent Portal/);
    });

    test('invoice: amount due, itemised lines, totals and pay button', async () => {
        const r = await post(finance.POST, admin, { action: 'email_invoice', invoiceId, portalUrl: 'http://localhost:3000/login' });
        assert.equal(r.status, 200, r.detail);
        const last = received.at(-1)!;
        assert.deepEqual(last.rcpt, ['meera.shah@example.com']);
        const { html } = parse(last.data);
        assertBranded(html);
        for (const s of ['INV-T-0042', 'Aarav Shah', 'Amount overdue', 'INR 3,000.00', 'Tuition Piano Grade 1', 'Keyboard rental', 'INR 500.00',
            'Adjustments', '− INR 500.00', 'Balance due', 'Overdue', 'Pay in the Parent Portal']) assert.ok(html.includes(s), s);
        assert.match(last.data, /INV-T-0042/, 'plain-text version is still sent');
    });

    test('fee reminder by email; an SVG logo is sent as PNG (Gmail does not show SVG)', async () => {
        await brand(SVG);
        const before = received.length;
        const r = await post(finance.POST, admin, { action: 'send_reminders', invoiceIds: [invoiceId], email: true, portalUrl: 'http://localhost:3000/login' });
        assert.equal(r.status, 200, r.detail);
        assert.equal(r.data.emailed, 1);
        assert.equal(received.length, before + 1);
        const { html, images } = parse(received.at(-1)!.data);
        assertBranded(html);
        assert.deepEqual(images, ['image/png'], 'SVG converted to PNG');
        assert.ok(html.includes('Amount due') && html.includes('INR 3,000.00') && html.includes('Fee overdue'));
        await brand(PNG);
    });

    test('password-reset code in the academy\'s branding', async () => {
        const before = received.length;
        const r = await post(forgot.POST, null, { identifier: admin.email });
        assert.equal(r.status, 200, r.detail);
        assert.equal(r.data.demoOtp, undefined, 'the code is never in the response');
        assert.equal(received.length, before + 1);
        const last = received.at(-1)!;
        assert.match(last.data, /Subject: Your Harmony Music password reset code/);
        const { html } = parse(last.data);
        assertBranded(html);
        assert.match(html, /Your reset code/);
        assert.match(html, />\d{6}</, 'the 6-digit code is shown large');
    });

    test('user-entered values are escaped in the HTML', async () => {
        await query(`UPDATE academics.guardians SET first_name = '<b>Meera</b>' WHERE tenant_id = $1 AND lower(email) = 'meera.shah@example.com'`, [tenantId]);
        const r = await post(finance.POST, admin, { action: 'email_invoice', invoiceId });
        assert.equal(r.status, 200, r.detail);
        const { html } = parse(received.at(-1)!.data);
        assert.ok(html.includes('&lt;b&gt;Meera&lt;/b&gt;') && !html.includes('<b>Meera</b>'));
        assert.ok(!html.includes('Pay in the Parent Portal'), 'no button without a portal link');
    });
});
