// Notice expiry reminders (migration 041): the setting is saved with the notice, and the reminder sync sends one
// reminder to the notice's parents when the chosen number of days before expiry is reached.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

delete process.env.DATABASE_URL;
process.env.DATABASE_DIR = 'memory://';
process.env.AUTH_SECRET = 'test-secret-for-session-tokens-0123456789';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const { NextRequest } = await import('next/server');
const { callFn, query, closeDb } = await import('@/lib/db/db');
const { applyScripts } = await import('../database/migrate.ts');
const { signToken } = await import('@/lib/auth');
const { enableGuardianLogin } = await import('@/lib/guardian-login');
const { syncScheduledReminders } = await import('@/lib/notifications/service');
const notices = await import('@/app/api/v1/notices/route');

let tenantId = '', admin = '', parentUser = '';
const hours = (h: number) => new Date(Date.now() + h * 3600_000).toISOString();

async function call(method: 'GET' | 'POST' | 'PUT', body?: Json) {
    const token = signToken({ sub: admin, name: 'Admin', tid: tenantId, role: 'TenantAdmin', bid: null, pa: false });
    const res = await (notices as Json)[method](new NextRequest('http://localhost/api/v1/notices', {
        method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
    }));
    const json: Json = await res.json();
    return { status: res.status as number, data: json.data, detail: json.detail as string };
}
const create = async (title: string, extra: Json) => {
    const r = await call('POST', { title, content: `${title} details`, noticeType: 'notice', priority: 'normal', targetAudience: 'all', status: 'published', channels: ['in-app'], ...extra });
    assert.equal(r.status, 201, r.detail);
    return r.data.noticeId as string;
};
const daysOf = async (id: string) => (await query<{ d: number | null }>(`SELECT expiry_reminder_days AS d FROM engagement.notices WHERE notice_id = $1`, [id]))[0].d;
/** Makes a notice look published `h` hours ago (the reminder only goes to notices published before its window opened) */
const publishedHoursAgo = (id: string, h: number) => query(`UPDATE engagement.notices SET published_at = now() - make_interval(hours => $2) WHERE notice_id = $1`, [id, h]);
const parentReminders = async (id: string) => (await query<{ n: number }>(
    `SELECT count(*)::int AS n FROM engagement.notifications nt JOIN engagement.notification_recipients r ON r.notification_id = nt.notification_id
     WHERE nt.tenant_id = $1 AND nt.event_type = 'notice.expiring.parent' AND nt.entity_id = $2 AND r.user_id = $3`, [tenantId, id, parentUser]))[0].n;

before(async () => {
    await applyScripts(['migrations', 'functions']);
    const t = await callFn<{ tenantId: string; branchId: string }>('tenant.fn_tenant_create', 'Reminder Club', 'reminder-club', 'Sports', 'INR', 'Asia/Kolkata', 'Enterprise', null, null, null, randomUUID());
    tenantId = t.tenantId;
    const [u] = await query<{ user_id: string }>(`INSERT INTO identity_app.users (email, full_name, password_hash) VALUES ('admin@example.com', 'Admin', 'x') RETURNING user_id`);
    admin = u.user_id;
    await query(`INSERT INTO tenant.memberships (tenant_id, user_id, role) VALUES ($1, $2, 'TenantAdmin')`, [tenantId, admin]);
    const [c] = await query<{ course_id: string }>(`INSERT INTO academics.courses (tenant_id, title, code, category, tuition_amount, duration_months, branch_id) VALUES ($1, 'C', 'C', 'X', 1000, 12, $2) RETURNING course_id`, [tenantId, t.branchId]);
    const [b] = await query<{ batch_id: string }>(`INSERT INTO academics.batches (tenant_id, course_id, branch_id, name, start_date) VALUES ($1, $2, $3, 'B', CURRENT_DATE) RETURNING batch_id`, [tenantId, c.course_id, t.branchId]);
    const studentId = (await callFn<{ studentId: string }>('academics.fn_student_create', tenantId, 'Kid', 'Rao', 'kid@example.com', null, '2010-01-01', null, null, null, b.batch_id, t.branchId, admin)).studentId;
    const g = await callFn<{ guardianId: string }>('academics.fn_guardian_create', tenantId, 'Asha', 'Rao', 'Mother', '+919800000001', 'asha.rao@example.com', [studentId], admin);
    await enableGuardianLogin(tenantId, g.guardianId, admin, { reset: true, password: 'Test@1234' });
    parentUser = (await query<{ user_id: string }>(`SELECT user_id FROM academics.guardians WHERE guardian_id = $1`, [g.guardianId]))[0].user_id;
});
after(closeDb);

test('the reminder setting: 1 day by default with an expiry, none without, validated and editable', async () => {
    const id = await create('Default reminder', { expiresAt: hours(72) });
    assert.equal(await daysOf(id), 1);
    assert.equal(await daysOf(await create('No expiry', {})), null);
    assert.equal(await daysOf(await create('Explicitly off', { expiresAt: hours(72), expiryReminderDays: null })), null);
    const r = await call('POST', { title: 'Bad', content: 'x', targetAudience: 'all', status: 'published', expiresAt: hours(72), expiryReminderDays: 9 });
    assert.equal(r.status, 400);
    assert.match(r.detail, /1 to 7 days/);
    const listed = (await call('GET')).data.find((n: Json) => n.noticeId === id);
    assert.equal(listed.expiryReminderDays, 1);
    const edited = await call('PUT', { noticeId: id, title: 'Default reminder', content: 'x', noticeType: 'notice', targetAudience: 'all', status: 'published', expiresAt: hours(72), expiryReminderDays: 3 });
    assert.equal(edited.status, 200, edited.detail);
    assert.equal(await daysOf(id), 3);
    const kept = await call('PUT', { noticeId: id, title: 'Default reminder', content: 'y', noticeType: 'notice', targetAudience: 'all', status: 'published', expiresAt: hours(72) });
    assert.equal(kept.status, 200, kept.detail);
    assert.equal(await daysOf(id), 3, 'an edit that leaves the setting out keeps it');
});

test('the reminder reaches the parents once, only inside the window, and not for notices without one', async () => {
    const due = await create('Sports day kit', { expiresAt: hours(20), expiryReminderDays: 1 });
    await publishedHoursAgo(due, 48);
    const early = await create('Not yet', { expiresAt: hours(60), expiryReminderDays: 1 });
    await publishedHoursAgo(early, 48);
    const off = await create('Reminder off', { expiresAt: hours(20), expiryReminderDays: null });
    await publishedHoursAgo(off, 48);
    const late = await create('Published inside the window', { expiresAt: hours(20), expiryReminderDays: 1 });

    await syncScheduledReminders(tenantId, true);
    assert.equal(await parentReminders(due), 1);
    assert.equal(await parentReminders(early), 0, 'the window has not opened');
    assert.equal(await parentReminders(off), 0, 'no reminder chosen');
    assert.equal(await parentReminders(late), 0, 'published inside the window: the notice itself is the news');
    const [msg] = await query<{ title: string; message: string; link: string }>(
        `SELECT title, message, link FROM engagement.notifications WHERE event_type = 'notice.expiring.parent' AND entity_id = $1`, [due]);
    assert.match(msg.title, /Reminder: notice "Sports day kit" expires soon/);
    assert.match(msg.message, /expires on \d{2} \w{3} \d{4}/);
    assert.equal(msg.link, `/portal?page=notices&focus=${due}`, 'the link opens the notice itself');

    await syncScheduledReminders(tenantId, true);
    assert.equal(await parentReminders(due), 1, 'sent once');
    // A new expiry is a new reminder
    await query(`UPDATE engagement.notices SET expires_at = now() + interval '10 hours' WHERE notice_id = $1`, [due]);
    await syncScheduledReminders(tenantId, true);
    assert.equal(await parentReminders(due), 2);
});

test('before migration 041 (no column) notices still save, list and sync without errors', async () => {
    await query(`ALTER TABLE engagement.notices DROP COLUMN expiry_reminder_days`);
    const id = await create('Old database', { expiresAt: hours(20), expiryReminderDays: 1 });
    const listed = (await call('GET')).data.find((n: Json) => n.noticeId === id);
    assert.equal(listed.expiryReminderDays, null);
    await syncScheduledReminders(tenantId, true);
    assert.equal(await parentReminders(id), 0);
});
