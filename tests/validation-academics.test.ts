// Server-side validation of attendance, tests and notices, driven through the real API route handlers.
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
const { todayIn } = await import('@/lib/api/validate');
const route = (path: string): Promise<any> => import(`@/app/api/v1/${path}/route`); // eslint-disable-line @typescript-eslint/no-explicit-any
const api = Object.fromEntries(await Promise.all(['attendance', 'tests', 'notices'].map(async p => [p, await route(p)] as const)));

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
let tenantId = '', north = '', south = '', admin = '';
let n = 0;
const ADMIN = () => ({ id: admin, role: 'TenantAdmin' });

async function call(path: string, method: string, user: { id: string; role: string; branch?: string | null }, opts: { body?: Json; search?: string } = {}) {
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
/** Expects a refusal with this status whose message contains `text`. */
async function refused(p: ReturnType<typeof call>, status: number, text: string) {
    const r = await p;
    assert.equal(r.status, status, `${r.status} ${r.detail}`);
    assert.ok(r.detail?.includes(text), `"${r.detail}" should mention "${text}"`);
}
async function user(role: string, branch: string | null = null, active = true) {
    const [u] = await query<{ user_id: string }>(`INSERT INTO identity_app.users (email, full_name, password_hash) VALUES ($1, $2, 'x') RETURNING user_id`, [`${role}${++n}@t.test`, `${role} ${n}`]);
    await query(`INSERT INTO tenant.memberships (tenant_id, user_id, role, branch_id, is_active) VALUES ($1, $2, $3, $4, $5)`, [tenantId, u.user_id, role, branch, active]);
    return { id: u.user_id, role, branch };
}
const today = () => todayIn('Asia/Kolkata');
const dayOffset = (days: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(Date.now() + days * 864e5));
const inHours = (h: number) => new Date(Date.now() + h * 36e5).toISOString();

before(async () => {
    await applyScripts(['migrations', 'functions']);
    const t = await callFn<{ tenantId: string; branchId: string }>('tenant.fn_tenant_create', 'Validation Academy', 'validation', 'Tuition', 'INR', 'Asia/Kolkata', 'Enterprise', null, null, null, randomUUID());
    tenantId = t.tenantId; north = t.branchId;
    [{ branch_id: south }] = await query<{ branch_id: string }>(`INSERT INTO tenant.branches (tenant_id, name, code) VALUES ($1, 'South', 'S') RETURNING branch_id`, [tenantId]);
    admin = (await user('TenantAdmin')).id;
});
after(closeDb);

test('staff attendance: only active staff of the tenant, branch from the staff member, times and remarks checked', async () => {
    const date = today();
    const northStaff = await user('Staff', north), southStaff = await user('Staff', south), anywhere = await user('Finance', null);
    const inactive = await user('Staff', north, false), guardian = await user('Guardian', null);
    const manager = { id: (await user('BranchManager', north)).id, role: 'BranchManager', branch: north };
    const save = (records: Json[], by: Json = ADMIN()) => call('attendance', 'POST', by, { body: { type: 'staff', sessionDate: date, records } });
    const row = async (userId: string) => (await query<Json>(
        `SELECT branch_id, check_in_time::text AS cin, check_out_time::text AS cout, remarks FROM tenant.staff_attendance_records WHERE tenant_id = $1 AND user_id = $2`, [tenantId, userId]))[0];

    for (const id of [randomUUID(), inactive.id, guardian.id]) await refused(save([{ userId: id, status: 'present' }]), 400, 'Staff member not found.');
    await refused(save([{ userId: 'not-a-uuid', status: 'present' }]), 400, 'not a valid id');

    // The body's branch does not override the staff member's own branch
    await must(save([{ userId: northStaff.id, branchId: south, status: 'present' }]));
    assert.equal((await row(northStaff.id)).branch_id, north);

    // A branch-restricted user cannot file for another branch's staff, nor name another branch
    await refused(save([{ userId: southStaff.id, status: 'present' }], manager), 403, 'not in your branch');
    await refused(save([{ userId: anywhere.id, branchId: south, status: 'present' }], manager), 403, 'own branch');
    await must(save([{ userId: anywhere.id, status: 'present' }], manager));
    assert.equal((await row(anywhere.id)).branch_id, north, 'tenant-wide staff are filed under the user\'s branch');
    assert.equal((await save([{ userId: southStaff.id, branchId: 'x', status: 'present' }])).status, 200, 'staff branch wins, body branch ignored');

    // Unrestricted admin: a branch from the body (for staff without a branch) must be a branch of this tenant
    const floating = await user('Staff', null);
    await refused(save([{ userId: floating.id, branchId: randomUUID(), status: 'present' }]), 400, 'Branch not found.');
    await refused(save([{ userId: floating.id, branchId: 'nope', status: 'present' }]), 400, 'not a valid id');

    // Times: valid HH:MM, check-out after check-in, also against the time already saved
    await refused(save([{ userId: northStaff.id, status: 'present', checkInTime: '25:00' }]), 400, 'Check-in time must be a valid time');
    await refused(save([{ userId: northStaff.id, status: 'present', checkOutTime: '9am' }]), 400, 'Check-out time must be a valid time');
    await refused(save([{ userId: northStaff.id, status: 'present', checkInTime: '10:00', checkOutTime: '09:30' }]), 400, 'Check-out time must be after check-in time.');
    await refused(save([{ userId: northStaff.id, status: 'present', checkInTime: '10:00', checkOutTime: '10:00' }]), 400, 'after check-in');
    await must(save([{ userId: northStaff.id, status: 'present', checkInTime: '09:00' }]));
    await refused(save([{ userId: northStaff.id, status: 'present', checkOutTime: '08:45' }]), 400, 'after check-in');
    await must(save([{ userId: northStaff.id, status: 'present', checkOutTime: '17:30' }]));
    assert.deepEqual([(await row(northStaff.id)).cin, (await row(northStaff.id)).cout], ['09:00:00', '17:30:00']);

    // Remarks: trimmed, blank saved as no remark, at most 250
    await refused(save([{ userId: northStaff.id, status: 'present', remarks: 'x'.repeat(251) }]), 400, 'Remarks must be 250 characters or fewer.');
    await must(save([{ userId: northStaff.id, status: 'late', remarks: '  traffic  ' }]));
    assert.equal((await row(northStaff.id)).remarks, 'traffic');
    await must(save([{ userId: northStaff.id, status: 'late', remarks: '   ' }]));
    assert.equal((await row(northStaff.id)).remarks, null);

    // One bad record stops the whole save: nothing of the batch is written
    const other = await user('Staff', north);
    await refused(save([{ userId: other.id, status: 'present' }, { userId: northStaff.id, status: 'present', checkInTime: 'bad' }]), 400, 'valid time');
    assert.equal(await row(other.id), undefined);
});

test('student attendance remarks are trimmed and capped at 250', async () => {
    const [c] = await query<{ course_id: string }>(`INSERT INTO academics.courses (tenant_id, title, code, category, tuition_amount, duration_months, branch_id) VALUES ($1, 'Att', 'ATT', 'T', 1000, 12, $2) RETURNING course_id`, [tenantId, north]);
    const [b] = await query<{ batch_id: string }>(`INSERT INTO academics.batches (tenant_id, course_id, branch_id, name, start_date) VALUES ($1, $2, $3, 'Att-B', CURRENT_DATE - 30) RETURNING batch_id`, [tenantId, c.course_id, north]);
    const s = await callFn<{ studentId: string }>('academics.fn_student_create', tenantId, 'Ria', 'Test', `ria${++n}@t.test`, null, '2012-01-01', null, null, null, b.batch_id, north, admin);
    const mark = (remarks: unknown) => call('attendance', 'POST', ADMIN(), { body: { batchId: b.batch_id, sessionDate: today(), records: [{ studentId: s.studentId, status: 'present', remarks }] } });
    await refused(mark('y'.repeat(251)), 400, 'Remarks must be 250 characters or fewer.');
    await must(mark('  on time  '));
    const remarks = async () => (await query<{ remarks: string | null }>(`SELECT remarks FROM academics.attendance_records WHERE student_id = $1`, [s.studentId]))[0].remarks;
    assert.equal(await remarks(), 'on time');
    await must(mark(''));
    assert.equal(await remarks(), null);
});

test('tests: title, type, date window, subjects and max marks on create and edit', async () => {
    const course = async (code: string) => (await query<{ course_id: string }>(
        `INSERT INTO academics.courses (tenant_id, title, code, category, tuition_amount, duration_months, branch_id) VALUES ($1, $2, $2, 'T', 1000, 12, $3) RETURNING course_id`, [tenantId, code, north]))[0].course_id;
    const subject = async (courseId: string, name: string) => (await query<{ subject_id: string }>(
        `INSERT INTO academics.course_subjects (tenant_id, course_id, name) VALUES ($1, $2, $3) RETURNING subject_id`, [tenantId, courseId, name]))[0].subject_id;
    const math = await course('MATH'), art = await course('ART');
    const algebra = await subject(math, 'Algebra'), geometry = await subject(math, 'Geometry'), drawing = await subject(art, 'Drawing');
    const [{ batch_id: batchId }] = await query<{ batch_id: string }>(`INSERT INTO academics.batches (tenant_id, course_id, branch_id, name, start_date) VALUES ($1, $2, $3, 'M1', CURRENT_DATE) RETURNING batch_id`, [tenantId, math, north]);
    const base = { batchId, title: 'Unit Test 1', testType: 'Unit Test', testDate: dayOffset(3), startTime: '10:00', endTime: '11:00', subjects: [{ subjectId: algebra, maxMarks: 50 }] };
    const create = (body: Json) => call('tests', 'POST', ADMIN(), { body: { ...base, ...body } });

    await refused(create({ title: ' x ' }), 400, 'Title must be at least 2 characters.');
    await refused(create({ title: 'x'.repeat(201) }), 400, 'Title must be 200 characters or fewer.');
    await refused(create({ testType: 'Pop Quiz' }), 400, 'Test type must be one of');
    await refused(create({ testDate: '2026-02-30' }), 400, 'Test date must be a valid date');
    await refused(create({ testDate: dayOffset(-400) }), 400, 'Test date can be at most one year in the past.');
    await refused(create({ testDate: dayOffset(400) }), 400, 'at most one year ahead');
    await refused(create({ subjects: [] }), 400, 'at least one subject');
    await refused(create({ subjects: [{ subjectId: algebra, maxMarks: 50 }, { subjectId: algebra, maxMarks: 20 }] }), 400, 'only once');
    for (const maxMarks of [0, 1001, 'abc']) await refused(create({ subjects: [{ subjectId: algebra, maxMarks }] }), 400, 'Max marks must be');
    await refused(create({ subjects: [{ subjectId: algebra, maxMarks: 10.125 }] }), 400, 'at most 2 decimal places');
    await refused(create({ subjects: [{ subjectId: drawing, maxMarks: 10 }] }), 400, 'not part of this batch');

    const testId = (await must(create({ title: '  Unit Test 1  ', testDate: today(), subjects: [{ subjectId: algebra, maxMarks: 50 }, { subjectId: geometry, maxMarks: 25.5 }] }))).testId;
    const [saved] = await query<{ title: string }>(`SELECT title FROM academics.tests WHERE test_id = $1`, [testId]);
    assert.equal(saved.title, 'Unit Test 1', 'title is trimmed');

    const edit = (body: Json) => call('tests', 'PUT', ADMIN(), { body: { ...base, testId, testDate: today(), ...body } });
    await refused(edit({ title: 'a' }), 400, 'at least 2 characters');
    await refused(edit({ subjects: [{ subjectId: drawing, maxMarks: 10 }] }), 400, 'Subject is not part of this batch\'s course.');
    await refused(edit({ subjects: [] }), 400, 'at least one subject');
    await refused(edit({ subjects: [{ subjectId: algebra, maxMarks: 40 }, { subjectId: algebra, maxMarks: 40 }] }), 400, 'only once');
    await refused(edit({ subjects: [{ subjectId: algebra, maxMarks: 0 }] }), 400, 'Max marks must be at least 1.');
    await refused(edit({ testDate: dayOffset(-400) }), 400, 'one year in the past');

    // Marks already entered set the floor for max marks
    await query(`UPDATE academics.tests SET status = 'completed' WHERE test_id = $1`, [testId]);
    const s = await callFn<{ studentId: string }>('academics.fn_student_create', tenantId, 'Max', 'Test', `max${++n}@t.test`, null, '2012-01-01', null, null, null, batchId, north, admin);
    await query(`INSERT INTO academics.test_results (test_id, student_id, subject_id, tenant_id, marks_obtained, recorded_by_actor_id) VALUES ($1, $2, $3, $4, 42.5, $5)`,
        [testId, s.studentId, algebra, tenantId, admin]);
    await refused(edit({ subjects: [{ subjectId: algebra, maxMarks: 40 }] }), 400, 'Max marks for Algebra cannot be lower than marks already entered (42.5).');
    await must(edit({ title: 'Unit Test One', subjects: [{ subjectId: algebra, maxMarks: 42.5 }] }));

    // A test whose date has passed can still be edited while keeping its saved date
    await query(`UPDATE academics.tests SET test_date = $2::date, test_type = 'Legacy Type' WHERE test_id = $1`, [testId, dayOffset(-500)]);
    await must(edit({ testDate: dayOffset(-500), testType: 'Legacy Type', subjects: [{ subjectId: algebra, maxMarks: 50 }] }));
    await refused(edit({ testDate: dayOffset(-499), subjects: [{ subjectId: algebra, maxMarks: 50 }] }), 400, 'one year in the past');
});

test('notices: content, status / priority / audience lists, send time, expiry, venue, link and branch', async () => {
    const base = { title: 'Holiday', content: 'School closed on Monday', noticeType: 'notice', status: 'published', priority: 'normal', targetAudience: 'all' };
    const post = (body: Json) => call('notices', 'POST', ADMIN(), { body: { ...base, ...body } });

    await refused(post({ title: 'x'.repeat(201) }), 400, 'Title must be 200 characters or fewer.');
    await refused(post({ content: 'c'.repeat(5001) }), 400, 'Content must be 5000 characters or fewer.');
    await refused(post({ status: 'archived' }), 400, 'Status must be one of');
    await refused(post({ priority: 'critical' }), 400, 'Priority must be one of');
    await refused(post({ targetAudience: 'everyone' }), 400, 'Audience must be one of');

    await refused(post({ status: 'scheduled' }), 400, 'Choose the date and time');
    await refused(post({ status: 'scheduled', scheduledAt: 'tomorrow' }), 400, 'Scheduled send time is not a valid date and time.');
    await refused(post({ status: 'scheduled', scheduledAt: inHours(-1) }), 400, 'Scheduled send time must be in the future.');
    await refused(post({ expiresAt: 'soon' }), 400, 'Expiry is not a valid date and time.');
    await refused(post({ expiresAt: inHours(-1) }), 400, 'Expiry must be in the future.');
    await refused(post({ status: 'scheduled', scheduledAt: inHours(48), expiresAt: inHours(24) }), 400, 'Expiry must be after the scheduled send time.');
    const event = { noticeType: 'event', eventStartAt: inHours(24), eventEndAt: inHours(28), venue: 'Main hall' };
    await refused(post({ ...event, expiresAt: inHours(26) }), 400, 'Expiry must be after the event ends.');
    await refused(post({ ...event, venue: 'v'.repeat(256) }), 400, 'Venue must be 255 characters or fewer.');
    const meeting = { noticeType: 'meeting', eventStartAt: inHours(24), meetingLink: 'https://meet.example.com/abc' };
    await refused(post({ ...meeting, expiresAt: inHours(12) }), 400, 'Expiry must be after the meeting starts.');
    await refused(post({ ...meeting, meetingLink: `https://x.example.com/${'a'.repeat(480)}` }), 400, 'Meeting link must be 500 characters or fewer.');
    await refused(post({ ...meeting, meetingLink: 'ftp://files' }), 400, 'http(s) URL');
    await refused(post({ branchId: 'nope' }), 400, 'Branch is not a valid id.');
    await refused(post({ branchId: randomUUID() }), 400, 'Branch not found.');

    // A valid scheduled notice: the send time is stored (no longer swallowed), content keeps its line breaks
    const sendAt = inHours(5), expiry = inHours(72);
    const created = await must(post({ status: 'scheduled', scheduledAt: sendAt, expiresAt: expiry, content: '  Line one\nLine two  ', branchId: south }));
    const [row] = await query<Json>(`SELECT content, branch_id, published_at, expires_at FROM engagement.notices WHERE notice_id = $1`, [created.noticeId]);
    assert.equal(row.content, 'Line one\nLine two');
    assert.equal(row.branch_id, south);
    assert.equal(new Date(row.published_at).toISOString(), sendAt);
    assert.equal(new Date(row.expires_at).toISOString(), expiry);

    // Edit: same rules; a saved send time / expiry / legacy value can be kept even once it has passed
    const id = created.noticeId;
    const edit = (body: Json) => call('notices', 'PUT', ADMIN(), { body: { ...base, noticeId: id, status: 'scheduled', scheduledAt: sendAt, ...body } });
    await refused(edit({ content: 'c'.repeat(5001) }), 400, 'Content must be 5000');
    await refused(edit({ scheduledAt: inHours(-2) }), 400, 'must be in the future');
    await refused(edit({ priority: 'critical' }), 400, 'Priority must be one of');
    const past = new Date(Date.now() - 36e5).toISOString().slice(0, 16) + ':00.000Z';
    await query(`UPDATE engagement.notices SET published_at = $2, expires_at = $3, target_audience = 'batch' WHERE notice_id = $1`, [id, past, inHours(-0.5)]);
    const [kept] = await query<Json>(`SELECT expires_at FROM engagement.notices WHERE notice_id = $1`, [id]);
    await must(edit({ scheduledAt: past, expiresAt: new Date(kept.expires_at).toISOString(), targetAudience: 'batch' }));
    await refused(edit({ scheduledAt: past, expiresAt: inHours(-3) }), 400, 'Expiry must be in the future.');
    await refused(edit({ scheduledAt: past, targetAudience: 'everyone' }), 400, 'Audience must be one of');
});

test('notices: a branch manager changes their branch\'s notices, not the owner\'s academy-wide ones (QA-A-09)', async () => {
    const base = { title: 'Annual Recital', content: 'All families are invited', noticeType: 'notice', status: 'published', priority: 'normal', targetAudience: 'all' };
    const academyWide = (await must(call('notices', 'POST', ADMIN(), { body: base }))).noticeId as string;
    const [row] = await query<{ branch_id: string | null }>(`SELECT branch_id FROM engagement.notices WHERE notice_id = $1`, [academyWide]);
    assert.equal(row.branch_id, null);
    const manager = await user('BranchManager', north);
    await refused(call('notices', 'PUT', manager, { body: { ...base, noticeId: academyWide, title: 'Hacked' } }), 403, 'Only an academy administrator');
    await refused(call('notices', 'DELETE', manager, { search: `?noticeId=${academyWide}` }), 403, 'Only an academy administrator');
    const [kept] = await query<{ title: string }>(`SELECT title FROM engagement.notices WHERE notice_id = $1`, [academyWide]);
    assert.equal(kept.title, 'Annual Recital');
    // Their own branch notice stays theirs to edit and delete
    const own = (await must(call('notices', 'POST', manager, { body: { ...base, title: 'North Recital' } }))).noticeId as string;
    await must(call('notices', 'PUT', manager, { body: { ...base, noticeId: own, title: 'North Recital (moved)' } }));
    await must(call('notices', 'DELETE', manager, { search: `?noticeId=${own}` }));
});

test('student attendance: not for days before the learner joined the batch (B-13)', async () => {
    const [c] = await query<{ course_id: string }>(`INSERT INTO academics.courses (tenant_id, title, code, category, tuition_amount, duration_months, branch_id) VALUES ($1, 'Joined', 'JND', 'T', 1000, 12, $2) RETURNING course_id`, [tenantId, north]);
    const [b] = await query<{ batch_id: string }>(`INSERT INTO academics.batches (tenant_id, course_id, branch_id, name, start_date) VALUES ($1, $2, $3, 'Joined-B', CURRENT_DATE - 30) RETURNING batch_id`, [tenantId, c.course_id, north]);
    const s = await callFn<{ studentId: string }>('academics.fn_student_create', tenantId, 'Neel', 'Test', `neel${++n}@t.test`, null, '2012-01-01', null, null, null, b.batch_id, north, admin);
    await query(`UPDATE academics.enrollments SET enrolled_at = $2 WHERE student_id = $1`, [s.studentId, `${dayOffset(-3)}T06:00:00Z`]);
    const mark = (date: string) => call('attendance', 'POST', ADMIN(), { body: { batchId: b.batch_id, sessionDate: date, records: [{ studentId: s.studentId, status: 'present' }] } });
    await refused(mark(dayOffset(-5)), 400, `Neel Test joined this batch on ${dayOffset(-3)}`);
    await must(mark(dayOffset(-3)));
    await must(mark(today()));
});
