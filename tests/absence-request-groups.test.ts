import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

delete process.env.DATABASE_URL;
process.env.DATABASE_DIR = 'memory://';
process.env.AUTH_SECRET = 'test-secret-for-session-tokens-0123456789';

const { NextRequest } = await import('next/server');
const { callFn, query, execScript, closeDb } = await import('@/lib/db/db');
const { applyScripts } = await import('../database/migrate.ts');
const { signToken } = await import('@/lib/auth');
const { GET, PATCH } = await import('@/app/api/v1/absence-requests/route');

before(async () => {
    await applyScripts(['migrations', 'functions']);
});
after(closeDb);

test('absence request API returns one record per submitted date-range request', async () => {
    const tenant = await callFn<{ tenantId: string; branchId: string }>(
        'tenant.fn_tenant_create', 'Absence Group Test', `absence-group-${randomUUID()}`, 'Sports', 'INR', 'UTC', 'Enterprise', null, null, null, randomUUID()
    );
    const [admin] = await query<{ user_id: string }>(
        `INSERT INTO identity_app.users (email, full_name, password_hash)
         VALUES ($1, 'Absence Test Coach', 'x') RETURNING user_id`,
        [`absence-test-${randomUUID()}@example.test`]
    );
    await query(
        `INSERT INTO tenant.memberships (tenant_id, user_id, branch_id, role)
         VALUES ($1, $2, $3, 'TenantAdmin')`,
        [tenant.tenantId, admin.user_id, tenant.branchId]
    );
    const [course] = await query<{ course_id: string }>(
        `INSERT INTO academics.courses (tenant_id, title, code, category, tuition_amount, duration_months, branch_id)
         VALUES ($1, 'Absence Test Course', $2, 'Sports', 0, 1, $3) RETURNING course_id`,
        [tenant.tenantId, `AT-${randomUUID().slice(0, 8)}`, tenant.branchId]
    );
    const [batch] = await query<{ batch_id: string }>(
        `INSERT INTO academics.batches (tenant_id, course_id, branch_id, name, start_date)
         VALUES ($1, $2, $3, 'Absence Test Batch', CURRENT_DATE) RETURNING batch_id`,
        [tenant.tenantId, course.course_id, tenant.branchId]
    );
    const student = await callFn<{ studentId: string }>(
        'academics.fn_student_create', tenant.tenantId, 'Range', 'Athlete', `student-${randomUUID()}@example.test`,
        null, '2012-01-01', null, null, null, batch.batch_id, tenant.branchId, admin.user_id
    );
    const guardian = await callFn<{ guardianId: string }>(
        'academics.fn_guardian_create', tenant.tenantId, 'Test', 'Guardian', 'Parent', '9876500000',
        `guardian-${randomUUID()}@example.test`, [student.studentId], admin.user_id
    );
    await query(`UPDATE academics.guardians SET user_id = $1 WHERE guardian_id = $2`, [admin.user_id, guardian.guardianId]);

    const submitGroup = async (dates: string[], reason: string, makeupRequested: boolean) => {
        const requestId = randomUUID();
        for (const date of dates) {
            await callFn('academics.fn_absence_request_create_grouped',
                tenant.tenantId, guardian.guardianId, student.studentId, date, reason, makeupRequested, admin.user_id, requestId);
        }
        return requestId;
    };

    const singleId = await submitGroup(['2026-12-12'], 'Single-day request', false);
    const rangeId = await submitGroup(
        ['2026-12-12', '2026-12-13', '2026-12-14', '2026-12-15', '2026-12-16'],
        'Multi-day request', true
    );
    const overlappingId = await submitGroup(['2026-12-15', '2026-12-16'], 'Separate overlapping request', false);

    const token = signToken({ sub: admin.user_id, name: 'Absence Test Coach', tid: tenant.tenantId, role: 'TenantAdmin', bid: null, pa: false });
    const response = await GET(new NextRequest('http://localhost/api/v1/absence-requests', {
        headers: { authorization: `Bearer ${token}` },
    }));
    assert.equal(response.status, 200);
    const payload = await response.json() as { data: Array<{
        requestId: string; fromDate: string; toDate: string; makeupRequested: boolean; reason: string; requesterName: string | null;
    }> };
    assert.equal(payload.data.length, 3, 'card count should equal unique request groups, not date rows');

    const single = payload.data.find(request => request.requestId === singleId);
    assert.ok(single);
    assert.equal(single.fromDate, '2026-12-12');
    assert.equal(single.toDate, '2026-12-12');

    const range = payload.data.find(request => request.requestId === rangeId);
    assert.ok(range);
    assert.equal(range.fromDate, '2026-12-12');
    assert.equal(range.toDate, '2026-12-16');
    assert.equal(range.makeupRequested, true);
    assert.equal(range.requesterName, 'Test Guardian', 'show the guardian record name instead of the sign-in account name');

    const overlapping = payload.data.find(request => request.requestId === overlappingId);
    assert.ok(overlapping);
    assert.equal(overlapping.fromDate, '2026-12-15');
    assert.equal(overlapping.toDate, '2026-12-16');
    assert.notEqual(overlapping.requestId, range.requestId, 'overlapping date ranges remain separate requests');

    const update = await PATCH(new NextRequest('http://localhost/api/v1/absence-requests', {
        method: 'PATCH',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ requestId: rangeId, status: 'approved' }),
    }));
    assert.equal(update.status, 200);
    const [groupState] = await query<{ count: string; all_approved: boolean }>(
        `SELECT COUNT(*)::text AS count, BOOL_AND(status = 'approved') AS all_approved
         FROM academics.absence_requests WHERE tenant_id = $1 AND request_group_id = $2`,
        [tenant.tenantId, rangeId]
    );
    assert.equal(groupState.count, '5');
    assert.equal(groupState.all_approved, true, 'confirming a range updates every date row');
    const confirmedNotifications = await query<{
        message: string; link: string; event_type: string; recipient_id: string; unread: boolean;
    }>(
        `SELECT n.message, n.link, n.event_type, nr.user_id AS recipient_id, NOT nr.is_read AS unread
         FROM engagement.notifications n
         JOIN engagement.notification_recipients nr ON nr.notification_id = n.notification_id
         WHERE n.tenant_id = $1 AND n.entity_type = 'absence_request' AND n.entity_id = $2`,
        [tenant.tenantId, rangeId]
    );
    assert.equal(confirmedNotifications.length, 1, 'one decision creates one parent notification');
    assert.equal(confirmedNotifications[0].recipient_id, admin.user_id, 'only the linked guardian receives the notification');
    assert.equal(confirmedNotifications[0].unread, true, 'new notification is unread');
    assert.match(confirmedNotifications[0].message, /Your absence request has been confirmed\./);
    assert.match(confirmedNotifications[0].message, /Range Athlete/);
    assert.match(confirmedNotifications[0].message, /2026-12-12 – 2026-12-16/);
    assert.match(confirmedNotifications[0].message, /Decision date: \d{4}-\d{2}-\d{2}/);
    assert.equal(confirmedNotifications[0].event_type, 'absence.approved');
    assert.match(confirmedNotifications[0].link, new RegExp(`absenceRequestId=${rangeId}`));

    const duplicateResponse = await PATCH(new NextRequest('http://localhost/api/v1/absence-requests', {
        method: 'PATCH',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ requestId: rangeId, status: 'approved' }),
    }));
    assert.equal(duplicateResponse.status, 409, 'a request cannot be decided twice');

    const cancelResponse = await PATCH(new NextRequest('http://localhost/api/v1/absence-requests', {
        method: 'PATCH',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ requestId: overlappingId, status: 'rejected' }),
    }));
    assert.equal(cancelResponse.status, 200);
    const cancelledNotifications = await query<{ message: string; event_type: string }>(
        `SELECT n.message, n.event_type
         FROM engagement.notifications n
         WHERE n.tenant_id = $1 AND n.entity_type = 'absence_request' AND n.entity_id = $2`,
        [tenant.tenantId, overlappingId]
    );
    assert.equal(cancelledNotifications.length, 1);
    assert.equal(cancelledNotifications[0].event_type, 'absence.rejected');
    assert.match(cancelledNotifications[0].message, /Your absence request was not approved by the academy\./);
    assert.match(cancelledNotifications[0].message, /2026-12-15 – 2026-12-16/);
    assert.match(cancelledNotifications[0].message, /Decision date: \d{4}-\d{2}-\d{2}/);

    await query(
        `INSERT INTO academics.absence_requests (
            tenant_id, student_id, absence_date, reason, makeup_requested, status, requested_by_actor_id, created_at
         )
         SELECT $1, $2, DATE '2026-12-20' + day, 'Legacy date-range request', false, 'submitted', $3,
                TIMESTAMPTZ '2026-12-12 10:00:00+00'
         FROM generate_series(0, 4) AS day`,
        [tenant.tenantId, student.studentId, admin.user_id]
    );
    await execScript(await readFile('database/migrations/033_backfill_legacy_absence_ranges.sql', 'utf8'));
    const [legacyGroup] = await query<{ count: string }>(
        `SELECT COUNT(DISTINCT request_group_id)::text AS count
         FROM academics.absence_requests
         WHERE tenant_id = $1 AND student_id = $2 AND reason = 'Legacy date-range request'`,
        [tenant.tenantId, student.studentId]
    );
    assert.equal(legacyGroup.count, '1', 'the safe backfill groups the legacy range into one request');

    const legacyResponse = await GET(new NextRequest('http://localhost/api/v1/absence-requests', {
        headers: { authorization: `Bearer ${token}` },
    }));
    const legacyPayload = await legacyResponse.json() as { data: Array<{
        fromDate: string; toDate: string; reason: string;
    }> };
    assert.equal(legacyPayload.data.length, 4);
    const legacyRequest = legacyPayload.data.find(request => request.reason === 'Legacy date-range request');
    assert.ok(legacyRequest);
    assert.equal(legacyRequest.fromDate, '2026-12-20');
    assert.equal(legacyRequest.toDate, '2026-12-24');
});
