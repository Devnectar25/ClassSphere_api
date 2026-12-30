// Instructors and batches are created independently and linked afterwards, through the real API route handlers.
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
const api = Object.fromEntries(await Promise.all(['batches', 'staff'].map(async p => [p, await route(p)] as const)));

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
let tenantId = '', north = '', south = '', admin = '';
let courseMath = '', courseArt = '', southCourse = '';
let n = 0;
const boss = () => ({ id: admin, role: 'TenantAdmin' });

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
async function createInstructor(branchId: string | null, courseIds: string[] = [], batchIds: string[] = []) {
    const created = await must(call('staff', 'POST', boss(), {
        body: { fullName: `Teacher ${String.fromCharCode(65 + (++n % 26))}${n > 25 ? String.fromCharCode(65 + Math.floor(n / 26)) : ''}`, email: `teacher${n}.${randomUUID().slice(0, 6)}@example.com`, role: 'Instructor', branchId, title: 'Subject Teacher', assignments: { courseIds, batchIds } },
    }));
    const [m] = await query<{ user_id: string }>(`SELECT user_id FROM tenant.memberships WHERE membership_id = $1`, [created.membershipId]);
    return { membershipId: created.membershipId as string, userId: m.user_id };
}
let slot = 0;
async function createBatch(name: string, courseId: string, branchId: string, instructorUserId?: string) {
    // Each batch at its own hour: one instructor cannot teach two batches at the same time (QA-A-05)
    const hour = String(6 + (slot++ % 16)).padStart(2, '0');
    return (await must(call('batches', 'POST', boss(), {
        body: { name, courseId, branchId, instructorUserId, schedules: [{ weekday: 1, startTime: `${hour}:00`, endTime: `${hour}:45` }] },
    }))).batchId as string;
}
const instructorOf = async (batchId: string) => (await query<{ instructor_user_id: string | null }>(
    `SELECT instructor_user_id FROM academics.batches WHERE batch_id = $1`, [batchId]))[0].instructor_user_id;
const batchIdsOf = async (membershipId: string) => ((await query<{ ids: string[] | null }>(
    `SELECT ARRAY(SELECT jsonb_array_elements_text(profile->'assignments'->'batchIds')) AS ids FROM tenant.memberships WHERE membership_id = $1`, [membershipId]))[0].ids ?? []).sort();

before(async () => {
    await applyScripts(['migrations', 'functions']);
    const t = await callFn<{ tenantId: string; branchId: string }>('tenant.fn_tenant_create', 'Assign Academy', 'assign', 'Tuition', 'INR', 'Asia/Kolkata', 'Enterprise', null, null, null, randomUUID());
    tenantId = t.tenantId; north = t.branchId;
    [{ branch_id: south }] = await query<{ branch_id: string }>(`INSERT INTO tenant.branches (tenant_id, name, code) VALUES ($1, 'South', 'S') RETURNING branch_id`, [tenantId]);
    const [u] = await query<{ user_id: string }>(`INSERT INTO identity_app.users (email, full_name, password_hash) VALUES ('owner@t.test', 'Owner', 'x') RETURNING user_id`);
    await query(`INSERT INTO tenant.memberships (tenant_id, user_id, role) VALUES ($1, $2, 'TenantAdmin')`, [tenantId, u.user_id]);
    admin = u.user_id;
    const course = async (title: string, branch: string | null) => (await query<{ course_id: string }>(
        `INSERT INTO academics.courses (tenant_id, title, code, category, tuition_amount, duration_months, branch_id) VALUES ($1, $2, $2, 'T', 1000, 12, $3) RETURNING course_id`,
        [tenantId, title, branch]))[0].course_id;
    courseMath = await course('Math', null); courseArt = await course('Art', null); southCourse = await course('SouthOnly', south);
});
after(closeDb);

test('instructor first, batch later: neither creation needs the other', async () => {
    const teacher = await createInstructor(north, [courseMath]);               // no batch at all
    assert.deepEqual(await batchIdsOf(teacher.membershipId), []);
    const batch = await createBatch('Math A', courseMath, north);              // no instructor at all
    assert.equal(await instructorOf(batch), null);
    const list = await must(call('batches', 'GET', boss(), { search: '?branchId=all&instructor=unassigned' }));
    assert.ok(list.some((b: Json) => b.batchId === batch && b.instructorStatus === 'unassigned'), 'listed as unassigned');

    const eligible = await must(call('batches', 'GET', boss(), { search: `?action=eligible-instructors&batchId=${batch}` }));
    assert.ok(eligible.some((c: Json) => c.userId === teacher.userId));
    await must(call('batches', 'PATCH', boss(), { body: { batchId: batch, instructorUserId: teacher.userId } }));
    assert.equal(await instructorOf(batch), teacher.userId);
    assert.deepEqual(await batchIdsOf(teacher.membershipId), [batch], 'the instructor access follows the batch');
    const assigned = await must(call('batches', 'GET', boss(), { search: '?branchId=all&instructor=assigned' }));
    assert.ok(assigned.some((b: Json) => b.batchId === batch));
});

test('batch first, instructor later; one instructor teaches several batches; removal and reassignment', async () => {
    const b1 = await createBatch('Art 1', courseArt, north);
    const b2 = await createBatch('Art 2', courseArt, north);
    const teacher = await createInstructor(north);                             // eligible for any course
    const compatible = await must(call('staff', 'GET', boss(), { search: `?action=compatible-batches&membershipId=${teacher.membershipId}` }));
    assert.ok([b1, b2].every(id => compatible.batches.some((b: Json) => b.batchId === id)));
    await must(call('staff', 'PUT', boss(), { body: { action: 'assign_batches', membershipId: teacher.membershipId, batchIds: [b1, b2] } }));
    assert.deepEqual([await instructorOf(b1), await instructorOf(b2)], [teacher.userId, teacher.userId]);

    // Another instructor takes over b2 from the batch side; the first instructor keeps b1 only
    const other = await createInstructor(north);
    await must(call('batches', 'PATCH', boss(), { body: { batchId: b2, instructorUserId: other.userId } }));
    assert.deepEqual(await batchIdsOf(teacher.membershipId), [b1]);
    assert.deepEqual(await batchIdsOf(other.membershipId), [b2]);

    // The "Eligible courses" dialog (action=assign) never changes an instructor's batches, even when it sends a
    // stale or empty batch list (QA BUG-037)
    await must(call('staff', 'PUT', boss(), { body: { action: 'assign', membershipId: other.membershipId, branchId: north, assignments: { courseIds: [], batchIds: [] } } }));
    assert.equal(await instructorOf(b2), other.userId);
    await must(call('staff', 'PUT', boss(), { body: { action: 'assign', membershipId: teacher.membershipId, branchId: north, assignments: { courseIds: [], batchIds: [b2] } } }));
    assert.deepEqual([await instructorOf(b1), await instructorOf(b2)], [teacher.userId, other.userId]);

    // Remove
    await must(call('batches', 'PATCH', boss(), { body: { batchId: b2, instructorUserId: null } }));
    assert.equal(await instructorOf(b2), null);
    assert.deepEqual(await batchIdsOf(other.membershipId), []);
});

test('incompatible branch or course is refused on every path', async () => {
    const southBatch = await createBatch('South S1', southCourse, south);
    const northTeacher = await createInstructor(north);
    const mathOnly = await createInstructor(null, [courseMath]);
    const artBatch = await createBatch('Art 3', courseArt, north);

    assert.equal((await call('batches', 'PATCH', boss(), { body: { batchId: southBatch, instructorUserId: northTeacher.userId } })).status, 400, 'other branch');
    assert.equal((await call('batches', 'PATCH', boss(), { body: { batchId: artBatch, instructorUserId: mathOnly.userId } })).status, 400, 'course not eligible');
    assert.equal((await call('batches', 'POST', boss(), { body: { name: 'Art 4', courseId: courseArt, branchId: north, instructorUserId: mathOnly.userId } })).status, 400, 'create refuses too');
    assert.equal((await call('staff', 'PUT', boss(), { body: { action: 'assign_batches', membershipId: northTeacher.membershipId, batchIds: [southBatch] } })).status, 400);
    assert.equal(await instructorOf(southBatch), null);

    const eligible = await must(call('batches', 'GET', boss(), { search: `?action=eligible-instructors&batchId=${artBatch}` }));
    assert.ok(!eligible.some((c: Json) => c.userId === mathOnly.userId), 'not offered for a course outside their eligibility');
    const compatible = await must(call('staff', 'GET', boss(), { search: `?action=compatible-batches&membershipId=${northTeacher.membershipId}` }));
    assert.ok(!compatible.batches.some((b: Json) => b.batchId === southBatch), 'other-branch batches are not offered');

    // A role without courses.write cannot assign
    const [fu] = await query<{ user_id: string }>(`INSERT INTO identity_app.users (email, full_name, password_hash) VALUES ('fin@t.test', 'Fin', 'x') RETURNING user_id`);
    await query(`INSERT INTO tenant.memberships (tenant_id, user_id, role) VALUES ($1, $2, 'Finance')`, [tenantId, fu.user_id]);
    assert.equal((await call('batches', 'PATCH', { id: fu.user_id, role: 'Finance' }, { body: { batchId: artBatch, instructorUserId: northTeacher.userId } })).status, 403);
});
