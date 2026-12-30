// Separate sign-ins per academy context (045_account_contexts): the same email as a parent in an Education academy and a
// coach in a Sports academy is two accounts, each with its own password. Real route handlers on a throw-away in-memory
// database; emails go to a fake transport, so nothing leaves the machine.
import test, { before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import nodemailer from 'nodemailer';

delete process.env.DATABASE_URL;
process.env.DATABASE_DIR = 'memory://';
process.env.AUTH_SECRET = 'test-secret-for-session-tokens-0123456789';
// The reset code is returned instead of emailed (local development mode), so the test can complete a reset
process.env.AUTH_DEMO_OTP = 'true';
for (const k of ['SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM', 'MAIL_FROM']) delete process.env[k];

const { NextRequest } = await import('next/server');
const { callFn, query, closeDb } = await import('@/lib/db/db');
const { applyScripts } = await import('../database/migrate.ts');
const { signToken, hashPassword, verifyPassword } = await import('@/lib/auth');
const login = await import('@/app/api/v1/auth/login/route');
const switchRoute = await import('@/app/api/v1/auth/switch/route');
const register = await import('@/app/api/v1/auth/register/route');
const forgot = await import('@/app/api/v1/auth/forgot-password/route');
const verify = await import('@/app/api/v1/auth/forgot-password/verify/route');
const resetRoute = await import('@/app/api/v1/auth/forgot-password/reset/route');
const staff = await import('@/app/api/v1/staff/route');
const access = await import('@/app/api/v1/guardians/portal-access/route');
const sendParent = await import('@/app/api/v1/guardians/send-credentials/route');
const sendStaff = await import('@/app/api/v1/staff/send-credentials/route');

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const EMAIL = 'hemant.mahajan@example.com';
const PHONE = '+919800000777';
let edu = { tenantId: '', branchId: '', slug: '', adminId: '' };
let sports = { tenantId: '', branchId: '', slug: '', adminId: '' };
let guardianId = '';
let parentPassword = '', coachPassword = '', coachMembership = '';
const mails: Json[] = [];

async function call(route: Json, method: string, body: Json, token?: string) {
    const res = await route[method](new NextRequest('http://localhost/x', {
        method, body: JSON.stringify(body),
        headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.0.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    }));
    const json: Json = await res.json();
    return { status: res.status as number, detail: (json.detail ?? json.title ?? '') as string, data: json.data };
}
const owner = (t: typeof edu) => signToken({ sub: t.adminId, name: 'Owner', tid: t.tenantId, role: 'TenantAdmin', bid: null, pa: false });
const signIn = (body: Json) => call(login, 'POST', { identifier: EMAIL, ...body });
const accounts = () => query<{ user_id: string; password_hash: string; account_tenant_id: string | null; account_portal: string | null }>(
    `SELECT user_id, password_hash, account_tenant_id, account_portal FROM identity_app.users WHERE lower(email) = $1 ORDER BY created_at`, [EMAIL]);
const accountOf = async (tenantId: string, portal: string) => (await accounts()).find(a => a.account_tenant_id === tenantId && a.account_portal === portal)!;

async function academy(name: string, type: string, adminEmail: string) {
    const slug = `${name.toLowerCase().replace(/\W+/g, '-')}-${randomUUID().slice(0, 5)}`;
    const t = await callFn<{ tenantId: string; branchId: string; adminUserId: string }>('tenant.fn_tenant_create', name, slug, type, 'INR', 'Asia/Kolkata', 'Enterprise', `${name} Owner`, adminEmail, hashPassword('Owner@12345'), null);
    return { tenantId: t.tenantId, branchId: t.branchId, slug, adminId: t.adminUserId };
}

before(async () => {
    await applyScripts(['migrations', 'functions']);
    edu = await academy('Bright Minds Education', 'Tuition', 'owner.edu@example.com');
    sports = await academy('Sunrise Sports Academy', 'Sports', 'owner.sports@example.com');
    const [c] = await query<{ course_id: string }>(`INSERT INTO academics.courses (tenant_id, title, code, category, tuition_amount, duration_months) VALUES ($1, 'Maths', 'M1', 'Tuition', 1000, 12) RETURNING course_id`, [edu.tenantId]);
    const [b] = await query<{ batch_id: string }>(`INSERT INTO academics.batches (tenant_id, course_id, branch_id, name, start_date) VALUES ($1, $2, $3, 'Morning', CURRENT_DATE - 30) RETURNING batch_id`, [edu.tenantId, c.course_id, edu.branchId]);
    const student = await callFn<{ studentId: string }>('academics.fn_student_create', edu.tenantId, 'Riya', 'Mahajan', 'riya.m@example.com', null, '2014-01-01', null, null, null, b.batch_id, edu.branchId, edu.adminId);
    guardianId = (await callFn<{ guardianId: string }>('academics.fn_guardian_create', edu.tenantId, 'Hemant', 'Mahajan', 'Father', PHONE, EMAIL, [student.studentId], edu.adminId)).guardianId;
});
after(closeDb);

describe('the same email in an Education academy (parent) and a Sports academy (coach)', () => {
    test('1. a parent account in the Education academy', async () => {
        const r = await call(access, 'POST', { guardianId }, owner(edu));
        assert.equal(r.status, 200, r.detail);
        assert.equal(r.data.credentials.existingAccount, false);
        parentPassword = r.data.credentials.password;
        assert.ok(parentPassword, 'a new parent account gets its own password');
        const rows = await accounts();
        assert.equal(rows.length, 1);
        assert.deepEqual([rows[0].account_tenant_id, rows[0].account_portal], [edu.tenantId, 'parent']);
    });

    test('2 and 7. a coach account in the Sports academy with the same email leaves the parent account as it was', async () => {
        const parentBefore = await accountOf(edu.tenantId, 'parent');
        const r = await call(staff, 'POST', { fullName: 'Hemant Mahajan', email: EMAIL, phone: PHONE, role: 'Instructor', branchId: sports.branchId }, owner(sports));
        assert.equal(r.status, 201, r.detail);
        coachPassword = r.data.temporaryPassword;
        coachMembership = r.data.membershipId;
        assert.ok(coachPassword);
        const parentAfter = await accountOf(edu.tenantId, 'parent');
        assert.deepEqual(parentAfter, parentBefore, 'the parent account is not reused, overwritten or changed');
        const [{ n }] = await query<{ n: number }>(`SELECT count(*)::int AS n FROM tenant.memberships WHERE user_id = $1`, [parentAfter.user_id]);
        assert.equal(n, 1, 'the parent account gained no Sports membership');
    });

    test('3. the two accounts have separate passwords, stored only as hashes', async () => {
        const parent = await accountOf(edu.tenantId, 'parent');
        const coach = await accountOf(sports.tenantId, 'staff');
        assert.notEqual(parent.user_id, coach.user_id);
        assert.notEqual(parentPassword, coachPassword);
        for (const a of [parent, coach]) assert.doesNotMatch(a.password_hash, new RegExp(parentPassword.replace(/[^\w]/g, '.') + '|' + coachPassword.replace(/[^\w]/g, '.')));
        assert.ok(verifyPassword(parentPassword, parent.password_hash) && !verifyPassword(parentPassword, coach.password_hash));
        assert.ok(verifyPassword(coachPassword, coach.password_hash) && !verifyPassword(coachPassword, parent.password_hash));
    });

    test('4 and 5. password A opens the Education parent portal, password B the Sports coach panel', async () => {
        const a = await signIn({ password: parentPassword });
        assert.equal(a.status, 200, a.detail);
        assert.deepEqual([a.data.session.tenantId, a.data.session.role], [edu.tenantId, 'Guardian']);
        assert.equal(a.data.memberships.length, 1, 'only the Education academy is listed');
        const b = await signIn({ password: coachPassword });
        assert.equal(b.status, 200, b.detail);
        assert.deepEqual([b.data.session.tenantId, b.data.session.role], [sports.tenantId, 'Instructor']);
        assert.equal(b.data.memberships.length, 1, 'only the Sports academy is listed');
        // The academy named first (the link in a credentials email: ?academy=<slug>)
        assert.equal((await signIn({ password: parentPassword, academy: edu.slug })).data.session.tenantId, edu.tenantId);
        assert.equal((await signIn({ password: coachPassword, academy: sports.slug })).data.session.tenantId, sports.tenantId);
        // The mobile number on both accounts: the password decides which one
        assert.equal((await call(login, 'POST', { identifier: '9800000777', password: coachPassword })).data.session.tenantId, sports.tenantId);
        assert.equal((await call(login, 'POST', { identifier: '9800000777', password: parentPassword })).data.session.tenantId, edu.tenantId);
    });

    test('6. password A cannot open the Sports account and password B cannot open the Education account', async () => {
        for (const [password, academy] of [[parentPassword, sports.slug], [coachPassword, edu.slug], [parentPassword, sports.tenantId], [coachPassword, edu.tenantId]]) {
            const r = await signIn({ password, academy });
            assert.equal(r.status, 401, `${academy}: ${r.detail}`);
            assert.equal(r.detail, 'Incorrect email/mobile number or password.');
        }
        assert.equal((await signIn({ password: parentPassword, academy: 'no-such-academy' })).status, 401);
        assert.equal((await signIn({ password: 'Wrong@12345' })).status, 401);
        // A session of one account never opens the other academy
        const a = await signIn({ password: parentPassword });
        const moved = await call(switchRoute, 'POST', { tenantId: sports.tenantId }, a.data.token);
        assert.equal(moved.status, 403, moved.detail);
    });

    test('8. no duplicate account within the same academy context', async () => {
        const again = await call(staff, 'POST', { fullName: 'Hemant Mahajan', email: EMAIL.toUpperCase(), role: 'Staff', branchId: sports.branchId }, owner(sports));
        assert.equal(again.status, 409);
        assert.match(again.detail, /already belongs to a staff member of this academy/);
        const parent = await accountOf(edu.tenantId, 'parent');
        const invite = await call(access, 'POST', { guardianId }, owner(edu));
        assert.equal(invite.status, 200, invite.detail);
        assert.equal(invite.data.credentials.password, null, 'the existing parent account is used, its password kept');
        assert.deepEqual(await accountOf(edu.tenantId, 'parent'), parent);
        assert.equal((await accounts()).length, 2);
        // The database refuses a second account in one context whatever the caller
        await assert.rejects(query(`INSERT INTO identity_app.users (email, password_hash, full_name, account_tenant_id, account_portal) VALUES ($1, 'x', 'Dup', $2, 'parent')`, [EMAIL.toUpperCase(), edu.tenantId]), /duplicate key|unique/i);
        // Self-registration: the Education parent portal has this email, the Sports parent portal does not
        const self = (tenantId: string) => callFn('tenant.fn_portal_register', tenantId, 'parent', 'Hemant', 'Mahajan', EMAIL, null, hashPassword('Self@12345'), 'Kabir', 'Mahajan', 'Father');
        await assert.rejects(self(edu.tenantId), /already exists at this academy/);
        await self(sports.tenantId);
        assert.equal((await accounts()).length, 3);
    });

    test('9. password reset by the person (Forgot password) changes only the sign-in picked', async () => {
        const start = await call(forgot, 'POST', { identifier: EMAIL });
        assert.equal(start.status, 200, start.detail);
        const { resetToken, demoOtp } = start.data;
        const checked = await call(verify, 'POST', { resetToken, otp: demoOtp });
        assert.equal(checked.status, 200, checked.detail);
        assert.equal(checked.data.accounts.length, 3, 'every sign-in of the email is offered');
        const coach = await accountOf(sports.tenantId, 'staff');
        const choice = checked.data.accounts.find((a: Json) => a.accountId === coach.user_id);
        assert.match(choice.label, /Sunrise Sports Academy \(Instructor\)/);

        const body = { resetToken, otp: demoOtp, newPassword: 'Coach@New789', confirmPassword: 'Coach@New789' };
        assert.equal((await call(resetRoute, 'POST', body)).status, 400, 'several sign-ins: one must be picked');
        assert.equal((await call(resetRoute, 'POST', { ...body, accountId: randomUUID() })).status, 400, 'only a sign-in the code was sent for');
        const parentBefore = await accountOf(edu.tenantId, 'parent');
        const done = await call(resetRoute, 'POST', { ...body, accountId: coach.user_id });
        assert.equal(done.status, 200, done.detail);
        assert.match(done.data.message, /Sunrise Sports Academy[\s\S]*other sign-ins keep their passwords/);
        assert.deepEqual(await accountOf(edu.tenantId, 'parent'), parentBefore, 'the parent account is untouched');
        assert.equal((await signIn({ password: 'Coach@New789' })).data.session.tenantId, sports.tenantId);
        assert.equal((await signIn({ password: coachPassword })).status, 401, 'the old coach password is gone');
        assert.equal((await signIn({ password: parentPassword })).data.session.tenantId, edu.tenantId, 'password A still opens Education');
        coachPassword = 'Coach@New789';
        // The code is spent for the sign-in it reset
        assert.equal((await call(resetRoute, 'POST', { ...body, newPassword: 'Coach@Again1', confirmPassword: 'Coach@Again1', accountId: coach.user_id })).status, 400);
    });

    test('9. password reset by each academy changes only its own account', async () => {
        const coachBefore = await accountOf(sports.tenantId, 'staff');
        const parentReset = await call(access, 'POST', { guardianId, reset: true }, owner(edu));
        assert.equal(parentReset.status, 200, parentReset.detail);
        parentPassword = parentReset.data.credentials.password;
        assert.deepEqual(await accountOf(sports.tenantId, 'staff'), coachBefore, 'the coach account is untouched');
        assert.equal((await signIn({ password: parentPassword })).data.session.tenantId, edu.tenantId);

        const parentBefore = await accountOf(edu.tenantId, 'parent');
        const coachReset = await call(staff, 'PUT', { action: 'reset_password', membershipId: coachMembership }, owner(sports));
        assert.equal(coachReset.status, 200, coachReset.detail);
        coachPassword = coachReset.data.temporaryPassword;
        assert.deepEqual(await accountOf(edu.tenantId, 'parent'), parentBefore, 'the parent account is untouched');
        assert.equal((await signIn({ password: coachPassword })).data.session.tenantId, sports.tenantId);
        // One academy cannot reset the other's account
        assert.equal((await call(staff, 'PUT', { action: 'reset_password', membershipId: coachMembership }, owner(edu))).status, 404);
        assert.equal((await call(access, 'POST', { guardianId, reset: true }, owner(sports))).status, 404);
    });

    test('10. each academy emails its own sign-in details, with a link to that academy', async () => {
        process.env.SMTP_HOST = 'localhost'; process.env.SMTP_FROM = 'academy@example.com';
        const original = nodemailer.createTransport;
        nodemailer.createTransport = (() => ({ sendMail: async (m: Json) => { mails.push(m); } })) as Json;
        try {
            const p = await call(sendParent, 'POST', { to: EMAIL, password: parentPassword, portalUrl: 'http://localhost:3000/login' }, owner(edu));
            assert.equal(p.status, 200, p.detail);
            assert.equal(mails[0].to, EMAIL);
            assert.match(mails[0].text, new RegExp(`Academy    : Bright Minds Education[\\s\\S]*login\\?academy=${edu.slug}[\\s\\S]*Password   : ${parentPassword.replace(/[^\w]/g, '.')}`));
            const c = await call(sendStaff, 'POST', { membershipId: coachMembership, password: coachPassword, loginUrl: 'http://localhost:3000/login' }, owner(sports));
            assert.equal(c.status, 200, c.detail);
            assert.equal(mails[1].to, EMAIL);
            assert.match(mails[1].text, new RegExp(`Academy      : Sunrise Sports Academy[\\s\\S]*login\\?academy=${sports.slug}`));
            // Isolation: neither academy can email the other's account
            assert.equal((await call(sendStaff, 'POST', { membershipId: coachMembership, password: 'x@Y12345' }, owner(edu))).status, 404);
            await query(`INSERT INTO academics.guardians (tenant_id, household_code, first_name, last_name, relationship, phone, email) VALUES ($1, 'HH-SPORT1', 'Only', 'Sports', 'Mother', '+919800000999', 'sports.only@example.com')`, [sports.tenantId]);
            assert.equal((await call(sendParent, 'POST', { to: 'sports.only@example.com', password: 'x@Y12345' }, owner(edu))).status, 404);
            assert.equal(mails.length, 2);
        } finally {
            nodemailer.createTransport = original;
            delete process.env.SMTP_HOST; delete process.env.SMTP_FROM;
        }
    });

    test('the same password on two accounts: the person picks the academy, then signs in to it', async () => {
        const coach = await accountOf(sports.tenantId, 'staff');
        await query(`UPDATE identity_app.users SET password_hash = $1 WHERE user_id = $2`, [hashPassword(parentPassword), coach.user_id]);
        const r = await signIn({ password: parentPassword });
        assert.equal(r.status, 200, r.detail);
        assert.equal(r.data.chooseAcademy, true);
        assert.equal(r.data.token, undefined, 'no session until an academy is picked');
        assert.deepEqual(r.data.academies.map((a: Json) => [a.tenantName, a.portal]).sort(), [['Bright Minds Education', 'parent'], ['Sunrise Sports Academy', 'staff']]);
        const picked = await signIn({ password: parentPassword, tenantId: sports.tenantId, portal: 'staff' });
        assert.deepEqual([picked.data.session.tenantId, picked.data.session.role], [sports.tenantId, 'Instructor']);
        // A wrong password never shows the list
        assert.equal((await signIn({ password: 'Wrong@12345' })).data?.academies, undefined);
        await query(`UPDATE identity_app.users SET password_hash = $1 WHERE user_id = $2`, [hashPassword(coachPassword), coach.user_id]);
    });

    test('an academy owner can sign up a new academy with an email that signs in elsewhere', async () => {
        const r = await call(register, 'POST', {
            academyName: 'Hemant Music House', firstName: 'Hemant', lastName: 'Mahajan', email: EMAIL, phone: '9812300077',
            password: 'Owner@New123', academyType: 'Music', country: 'India', state: 'Maharashtra', city: 'Pune', address: '12 MG Road, Camp', location: '411001',
            acceptTerms: true,
        });
        assert.ok(r.status === 200 || r.status === 201, r.detail);
        const own = (await accounts()).filter(a => a.account_portal === 'staff');
        assert.equal(own.length, 2, 'the coach account and the new owner account');
        assert.equal((await signIn({ password: coachPassword })).data.session.tenantId, sports.tenantId, 'the coach password is unchanged');
    });
});

describe('accounts made before separate sign-ins', () => {
    test('a shared older account keeps working; an invite keeps it; a reset gives the academy its own parent account', async () => {
        const email = 'legacy.parent@example.com';
        const [u] = await query<{ user_id: string }>(`INSERT INTO identity_app.users (email, full_name, password_hash, phone) VALUES ($1, 'Lata Shah', $2, '+919811100022') RETURNING user_id`, [email, hashPassword('Legacy@1234')]);
        await query(`INSERT INTO tenant.memberships (tenant_id, user_id, role) VALUES ($1, $2, 'Guardian'), ($3, $2, 'Instructor')`, [edu.tenantId, u.user_id, sports.tenantId]);
        const [s] = await query<{ student_id: string }>(`SELECT student_id FROM academics.students WHERE tenant_id = $1 LIMIT 1`, [edu.tenantId]);
        const g = await callFn<{ guardianId: string }>('academics.fn_guardian_create', edu.tenantId, 'Lata', 'Shah', 'Mother', '+919811100022', email, [s.student_id], edu.adminId);
        await query(`UPDATE academics.guardians SET user_id = $1 WHERE guardian_id = $2`, [u.user_id, g.guardianId]);
        const hashBefore = (await query<{ password_hash: string }>(`SELECT password_hash FROM identity_app.users WHERE user_id = $1`, [u.user_id]))[0].password_hash;

        // Sign-in as before: one account, both academies
        const before = await call(login, 'POST', { identifier: email, password: 'Legacy@1234' });
        assert.equal(before.status, 200, before.detail);
        assert.equal(before.data.memberships.length, 2);
        // The parent portal of an academy where the same account is also staff: picked with portal
        const asParent = await call(login, 'POST', { identifier: email, password: 'Legacy@1234', tenantId: edu.tenantId, portal: 'parent' });
        assert.equal(asParent.data.session.role, 'Guardian');

        // An invite keeps the shared account and its password
        const invite = await call(access, 'POST', { guardianId: g.guardianId }, owner(edu));
        assert.deepEqual([invite.data.credentials.password, invite.data.credentials.existingAccount], [null, true]);

        // A reset never changes the shared password: this academy's parent portal moves to an account of its own
        const reset = await call(access, 'POST', { guardianId: g.guardianId, reset: true }, owner(edu));
        assert.equal(reset.status, 200, reset.detail);
        assert.equal(reset.data.credentials.separated, true);
        const fresh = reset.data.credentials.password;
        assert.ok(fresh);
        const [still] = await query<{ password_hash: string }>(`SELECT password_hash FROM identity_app.users WHERE user_id = $1`, [u.user_id]);
        assert.equal(still.password_hash, hashBefore, 'the shared account keeps its password');
        const old = await call(login, 'POST', { identifier: email, password: 'Legacy@1234' });
        assert.deepEqual([old.data.session.tenantId, old.data.memberships.length], [sports.tenantId, 1], 'the shared account still opens the Sports academy');
        assert.equal((await call(login, 'POST', { identifier: email, password: 'Legacy@1234', academy: edu.slug })).status, 401);
        const own = await call(login, 'POST', { identifier: email, password: fresh });
        assert.deepEqual([own.data.session.tenantId, own.data.session.role], [edu.tenantId, 'Guardian']);
        const [linked] = await query<{ user_id: string }>(`SELECT user_id FROM academics.guardians WHERE guardian_id = $1`, [g.guardianId]);
        assert.equal(linked.user_id, own.data.user.userId, 'the guardian record follows the new account');
    });
});
