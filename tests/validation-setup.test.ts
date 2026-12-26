// Server-side validation of the setup forms (branches, courses, batches, staff, settings, late-fee rules),
// driven through the real route handlers. Always runs on a throw-away in-memory database; DATABASE_URL is ignored on purpose.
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
const api = Object.fromEntries(await Promise.all(['courses', 'batches', 'branches', 'tenants', 'staff', 'billing/late-fee-rules']
    .map(async p => [p, await route(p)] as const)));

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
let tenantId = '', branchId = '', admin = '';

async function call(path: string, method: string, body?: Json) {
    const token = signToken({ sub: admin, name: 'Admin', tid: tenantId, role: 'TenantAdmin', bid: null, pa: false });
    const res = await api[path][method](new NextRequest('http://localhost/x', {
        method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
    }));
    const json: Json = await res.json();
    return { status: res.status as number, data: json.data, detail: json.detail as string };
}
/** Asserts a refusal with the given status and a message containing `text`. */
async function refused(p: ReturnType<typeof call>, text: string, status = 400) {
    const r = await p;
    assert.equal(r.status, status, `expected ${status} (${text}), got ${r.status} ${r.detail}`);
    assert.ok(r.detail?.includes(text), `"${r.detail}" should mention "${text}"`);
}
async function must(p: ReturnType<typeof call>) {
    const r = await p;
    assert.ok(r.status < 300, `${r.status} ${r.detail}`);
    return r.data;
}

before(async () => {
    await applyScripts(['migrations', 'functions']);
    const t = await callFn<{ tenantId: string; branchId: string }>('tenant.fn_tenant_create', 'Setup Academy', 'setup', 'Tuition', 'INR', 'Asia/Kolkata', 'Enterprise', null, null, null, randomUUID());
    tenantId = t.tenantId; branchId = t.branchId;
    const [u] = await query<{ user_id: string }>(`INSERT INTO identity_app.users (email, full_name, password_hash) VALUES ('admin@setup.test', 'Admin', 'x') RETURNING user_id`);
    admin = u.user_id;
    await query(`INSERT INTO tenant.memberships (tenant_id, user_id, role) VALUES ($1, $2, 'TenantAdmin')`, [tenantId, admin]);
});
after(closeDb);

test('branches: manager name, code, address and phone are checked', async () => {
    const base = { name: 'East Campus', code: 'EAST-1', address: 'MG Road', phone: '+91 9876543210' };
    await refused(call('branches', 'POST', { ...base, headName: 'A' }), 'Manager name must be at least 2');
    await refused(call('branches', 'POST', { ...base, headName: 'x'.repeat(151) }), 'Manager name must be 150');
    await refused(call('branches', 'POST', { ...base, headName: 42 }), 'Manager name must be text');
    await refused(call('branches', 'POST', { ...base, code: 'EAST 1' }), 'Branch code may use');
    await refused(call('branches', 'POST', { ...base, code: 'C'.repeat(21) }), 'Branch code must be 20');
    await refused(call('branches', 'POST', { ...base, address: 'a'.repeat(501) }), 'Address must be 500');
    await refused(call('branches', 'POST', { ...base, phone: '+91 9999999999' }), 'valid phone number');
    await refused(call('branches', 'POST', { ...base, name: '12' }), 'must contain letters');
    const made = await must(call('branches', 'POST', { ...base, headName: '  Ravi   Kumar ' }));
    const [row] = await query<{ head_name: string; code: string }>(`SELECT head_name, code FROM tenant.branches WHERE branch_id = $1`, [made.branchId]);
    assert.deepEqual([row.head_name, row.code], ['Ravi Kumar', 'EAST-1']);
});

test('courses: fees, billing period, age group, completion policy and subjects are checked', async () => {
    const base = { title: 'Physics', code: 'PHY-1', category: 'Tuition', durationMonths: 12, tuitionAmount: 1000, billingPeriod: 'monthly', subjects: [{ name: 'Mechanics', feeAmount: 1000 }] };
    const post = (extra: Json) => call('courses', 'POST', { ...base, ...extra });
    await refused(post({ billingPeriod: 'weekly' }), 'Billing period must be monthly, term or annual');
    await refused(post({ tuitionAmount: 100_000_000, subjects: [{ name: 'Mechanics', feeAmount: 100_000_000 }] }), 'Total course fee must be at most');
    await refused(post({ tuitionAmount: 10.125, subjects: [{ name: 'Mechanics', feeAmount: 10.125 }] }), 'at most 2 decimal places');
    await refused(post({ subjects: [{ name: 'Mechanics', feeAmount: 'abc' }] }), 'must be a number');
    await refused(post({ subjects: [{ name: 'Mechanics', feeAmount: 999.999 }, { name: 'Optics', feeAmount: 0.001 }] }), 'no more than 2 decimal places');
    await refused(post({ subjects: [{ name: 'M'.repeat(151), feeAmount: 1000 }] }), 'must be 150 characters');
    await refused(post({ subjects: [{ name: { x: 1 }, feeAmount: 1000 }] }), 'must be text');
    await refused(post({ title: 'T'.repeat(201) }), 'Course title must be 200');
    await refused(post({ title: 7 }), 'required');
    await refused(post({ durationMonths: 121 }), 'Duration (months) must be at most 120');
    await refused(post({ durationMonths: 2.5 }), 'whole number');
    await refused(post({ ageGroup: 'a'.repeat(51) }), 'Age group must be 50');
    await refused(post({ completionPolicy: { minAttendancePct: 0 } }), 'Minimum attendance (%) must be at least 1');
    await refused(post({ completionPolicy: { requiredAssessments: 51 } }), 'Required assessments must be at most 50');
    await refused(post({ completionPolicy: { minPassingMarks: 101 } }), 'Minimum passing marks (%) must be at most 100');
    await refused(post({ completionPolicy: { requiredSessions: 501 } }), 'Required sessions must be at most 500');
    await refused(post({ completionPolicy: { requiredSessions: 1.5 } }), 'whole number');
    await refused(post({ completionPolicy: { enabled: 'yes' } }), 'must be true or false');
    await refused(post({ completionPolicy: [1] }), 'Completion policy must be an object');

    const made = await must(post({ tuitionAmount: 99_999_999.99, subjects: [{ name: 'Mechanics', feeAmount: 99_999_999.99 }], ageGroup: '10-12', completionPolicy: { enabled: true, minAttendancePct: 80, requiredSessions: 500, junk: 'dropped' } }));
    const [c] = await query<{ tuition_amount: string; age_group: string; completion_policy: Json }>(
        `SELECT tuition_amount::text, age_group, completion_policy FROM academics.courses WHERE course_id = $1`, [made.courseId]);
    assert.deepEqual([c.tuition_amount, c.age_group, c.completion_policy], ['99999999.99', '10-12', { enabled: true, minAttendancePct: 80, requiredSessions: 500 }]);

    // Quick-add of one subject
    const add = (subject: Json, courseId = made.courseId) => call('courses', 'PUT', { courseId, subject });
    await refused(add(''), 'Subject name is required');
    await refused(add('   '), 'Subject name is required');
    await refused(add(5), 'Subject name must be text');
    await refused(add('S'.repeat(151)), 'Subject name must be 150');
    await refused(add('Optics', 'not-a-uuid'), 'Course ID is not a valid id');
    await refused(add('Optics', randomUUID()), 'Course not found', 404);
    await must(add('  Optics '));
    await refused(add('OPTICS'), 'Subject "OPTICS" already exists in this course.', 409);
    await refused(add('mechanics'), 'already exists in this course', 409);
    const subjects = await query<{ name: string }>(`SELECT name FROM academics.course_subjects WHERE course_id = $1 ORDER BY sort_order`, [made.courseId]);
    assert.deepEqual(subjects.map(s => s.name), ['Mechanics', 'Optics'], 'no empty or duplicate subject was inserted');

    // Full update: same rules, and a malformed id is a 400
    await refused(call('courses', 'PUT', { ...base, courseId: 'abc' }), 'Course ID is not a valid id');
    await refused(call('courses', 'PUT', { ...base, courseId: made.courseId, billingPeriod: 'daily' }), 'Billing period');
    await refused(call('courses', 'PUT', { ...base, courseId: made.courseId, ageGroup: 'b'.repeat(60) }), 'Age group must be 50');
});

test('batches: course id and session rows are checked', async () => {
    const [course] = await query<{ course_id: string }>(
        `INSERT INTO academics.courses (tenant_id, title, code, category, tuition_amount, duration_months, branch_id) VALUES ($1, 'Chess', 'CH-1', 'T', 1000, 12, $2) RETURNING course_id`, [tenantId, branchId]);
    const base = { name: 'Morning', courseId: course.course_id, startDate: '2027-01-01', capacity: 20, schedules: [{ weekday: 1, startTime: '10:00', endTime: '11:00' }] };
    await refused(call('batches', 'POST', { ...base, courseId: 'abc' }), 'Course is not a valid id');
    await refused(call('batches', 'POST', { ...base, name: 5 }), 'Batch name and course are required');
    await refused(call('batches', 'POST', { ...base, schedules: [{ weekday: 1, startTime: '10:00', endTime: '11:00' }, { weekday: 1, startTime: '10:00', endTime: '12:00' }] }),
        'Sessions 1 and 2 are on the same day at the same start time');
    await refused(call('batches', 'POST', { ...base, schedules: [{ weekday: 2, startTime: '11:00', endTime: '10:00' }] }), 'must end after it starts');
    await refused(call('batches', 'POST', { ...base, capacity: 1001 }), 'Capacity must be at most 1000');
    await must(call('batches', 'POST', { ...base, schedules: [{ weekday: 1, startTime: '10:00', endTime: '11:00' }, { weekday: 3, startTime: '10:00', endTime: '11:00' }] }));
});

test('staff: name, title and password are checked; phone stays optional', async () => {
    const base = { fullName: 'Asha Rao', email: `asha.${randomUUID().slice(0, 6)}@setup.test`, role: 'Staff', password: 'Strong#Pass1' };
    await refused(call('staff', 'POST', { ...base, fullName: 'A' }), 'Full name must be at least 2');
    await refused(call('staff', 'POST', { ...base, title: 't'.repeat(101) }), 'Title must be 100');
    await refused(call('staff', 'POST', { ...base, password: 'weakpass' }), 'uppercase');
    await refused(call('staff', 'POST', { ...base, password: ' Strong#Pass1' }), 'cannot start or end with a space');
    await refused(call('staff', 'POST', { ...base, phone: '9999999999' }), 'valid phone number');
    await must(call('staff', 'POST', base));
});

test('settings: address fields, PIN code and branding are checked', async () => {
    const put = (body: Json) => call('tenants', 'PUT', body);
    await refused(put({ settings: { city: 'c'.repeat(101) } }), 'City must be 100');
    await refused(put({ settings: { state: 's'.repeat(101) } }), 'State must be 100');
    await refused(put({ settings: { country: 'c'.repeat(101) } }), 'Country must be 100');
    await refused(put({ settings: { category: 'c'.repeat(51) } }), 'Class category must be 50');
    await refused(put({ settings: { location: '1'.repeat(21) } }), 'PIN / postal code must be 20');
    await refused(put({ settings: { location: '012345' } }), 'valid 6-digit Indian PIN code');
    await refused(put({ settings: { location: '41100' } }), 'valid 6-digit Indian PIN code');
    await must(put({ settings: { country: 'United States', location: '94105' } }));
    await must(put({ settings: { country: 'India', city: 'Pune', location: '411001' } }));
    const [b] = await query<{ city: string; pincode: string }>(`SELECT city, pincode FROM tenant.branches WHERE branch_id = $1`, [branchId]);
    assert.deepEqual([b.city, b.pincode], ['Pune', '411001']);

    await refused(put({ branding: { favicon: 'x' } }), 'Unknown branding setting "favicon"');
    await refused(put({ branding: [] }), 'branding must be an object');
    await refused(put({ branding: { primaryColor: 'red' } }), 'Primary colour must be a hex colour');
    await refused(put({ branding: { secondaryColor: '#12345' } }), 'Secondary colour must be a hex colour');
    await refused(put({ branding: { tagline: 't'.repeat(151) } }), 'Tagline must be 150');
    await refused(put({ branding: { academyAddress: 'a'.repeat(301) } }), 'Academy address must be 300');
    await refused(put({ branding: { signatoryName: 'n'.repeat(101) } }), 'Signatory name must be 100');
    await refused(put({ branding: { signatoryDesignation: 'd'.repeat(101) } }), 'Signatory designation must be 100');
    await refused(put({ branding: { academyPhone: '9999999999' } }), 'valid academy contact number');
    await refused(put({ branding: { signatorySignatureUrl: 'data:text/plain;base64,aGk=' } }), 'Signatory signature must be a PNG');
    await must(put({ branding: { primaryColor: '#1e3a8a', tagline: '  Learn  well ', academyPhone: '+91 9876543210', signatoryName: 'Dr. Rao' } }));
    const [o] = await query<{ branding: Json }>(`SELECT branding FROM tenant.organizations WHERE tenant_id = $1`, [tenantId]);
    assert.deepEqual([o.branding.primaryColor, o.branding.tagline, o.branding.signatoryName], ['#1e3a8a', 'Learn well', 'Dr. Rao']);
});

test('late-fee rule: a percentage above 100 is refused', async () => {
    await refused(call('billing/late-fee-rules', 'PUT', { calcMethod: 'percent', value: 101, graceDays: 5 }), 'between 0 and 100');
    await must(call('billing/late-fee-rules', 'PUT', { calcMethod: 'percent', value: 100, graceDays: 5 }));
});
