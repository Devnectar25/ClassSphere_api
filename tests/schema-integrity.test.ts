// Structural rules of the database (migration 039 and Project Root/DATABASE_ARCHITECTURE.md).
// Checks the catalogue of the schema built from every migration, so a new table or column that breaks
// a rule fails here instead of in production.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';

delete process.env.DATABASE_URL;
process.env.DATABASE_DIR = 'memory://';

const { query, callFn, closeDb } = await import('@/lib/db/db');
const { applyScripts } = await import('../database/migrate.ts');

before(async () => {
    await applyScripts(['migrations', 'functions']);
});

after(async () => {
    await closeDb();
});

const SYSTEM = `('pg_catalog', 'information_schema', 'pg_toast')`;

/** tenant_id columns that deliberately have no foreign key (they must outlive the academy) */
const TENANT_ID_WITHOUT_FK = ['audit.compliance_logs', 'integration.outbox_messages'];

test('every tenant_id column references tenant.organizations, except the audit and outbox logs', async () => {
    const rows = await query<{ t: string }>(`
        SELECT c.table_schema || '.' || c.table_name AS t
        FROM information_schema.columns c
        JOIN information_schema.tables x ON x.table_schema = c.table_schema AND x.table_name = c.table_name AND x.table_type = 'BASE TABLE'
        WHERE c.column_name = 'tenant_id' AND c.table_schema NOT IN ${SYSTEM}
          AND NOT EXISTS (
              SELECT 1 FROM pg_constraint con
              JOIN pg_class k ON k.oid = con.conrelid JOIN pg_namespace n ON n.oid = k.relnamespace
              JOIN pg_attribute a ON a.attrelid = k.oid AND a.attnum = ANY (con.conkey)
              WHERE con.contype IN ('f', 'p') AND n.nspname = c.table_schema AND k.relname = c.table_name AND a.attname = 'tenant_id')`);
    assert.deepEqual(rows.map(r => r.t).sort(), [...TENANT_ID_WITHOUT_FK].sort());
});

test('student, batch, enrollment, invoice and guardian keys are indexed for lookups', async () => {
    const rows = await query<{ t: string; col: string }>(`
        SELECT n.nspname || '.' || c.relname AS t, a.attname AS col
        FROM pg_constraint con
        JOIN pg_class c ON c.oid = con.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = con.conkey[1]
        WHERE con.contype = 'f'
          AND a.attname IN ('student_id', 'batch_id', 'enrollment_id', 'invoice_id', 'guardian_id', 'user_id')
          AND NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indkey[0] = con.conkey[1])
        ORDER BY 1, 2`);
    // Rows always read through a wider index (tenant first) or by their parent
    const allowed = new Set([
        'academics.course_completions.batch_id', 'activities.facility_bookings.batch_id', 'billing.fee_plans.batch_id',
        'billing.payment_orders.enrollment_id', 'billing.payment_orders.student_id', 'billing.consumption_reviews.student_id',
        'billing.course_transfers.to_enrollment_id', 'billing.credit_ledger.source_enrollment_id', 'billing.credit_ledger.target_enrollment_id',
        'engagement.event_participants.student_id', 'billing.enrollment_fee_plans.template_plan_id',
        'engagement.achievements.student_id', 'academics.student_id_cards.enrollment_id',
    ]);
    const unexpected = rows.map(r => `${r.t}.${r.col}`).filter(k => !allowed.has(k));
    assert.deepEqual(unexpected, [], `foreign keys without an index: ${unexpected.join(', ')}`);
});

test('no index duplicates another one on the same columns', async () => {
    const rows = await query<{ t: string; idx: string[] }>(`
        SELECT n.nspname || '.' || c.relname AS t, array_agg(ic.relname) AS idx
        FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_class ic ON ic.oid = i.indexrelid
        WHERE n.nspname NOT IN ${SYSTEM}
        GROUP BY n.nspname, c.relname, i.indkey::text, coalesce(pg_get_expr(i.indpred, i.indrelid), ''), coalesce(pg_get_expr(i.indexprs, i.indrelid), '')
        HAVING count(*) > 1`);
    assert.deepEqual(rows, []);
});

test('edited tables keep updated_at current through the trigger', async () => {
    const [{ n }] = await query<{ n: number }>(`SELECT count(*)::int AS n FROM information_schema.triggers WHERE trigger_name = 'trg_touch_updated_at' AND event_manipulation = 'UPDATE'`);
    assert.equal(n, 30);
    const t = await callFn<{ tenantId: string; branchId: string }>('tenant.fn_tenant_create', 'Schema Club', 'schema-club', 'Sports', 'INR', 'Asia/Kolkata', 'Enterprise', null, null, null, crypto.randomUUID());
    const [before] = await query<{ updated_at: Date }>(`SELECT updated_at FROM tenant.branches WHERE branch_id = $1`, [t.branchId]);
    await new Promise(r => setTimeout(r, 15));
    const [afterEdit] = await query<{ updated_at: Date }>(`UPDATE tenant.branches SET name = name || ' Campus' WHERE branch_id = $1 RETURNING updated_at`, [t.branchId]);
    assert.ok(afterEdit.updated_at > before.updated_at);
});

test('migrations re-run cleanly and keep the new keys on rows that already break them', async () => {
    const t = await callFn<{ tenantId: string }>('tenant.fn_tenant_create', 'Rerun Club', 'rerun-club', 'Sports', 'INR', 'Asia/Kolkata', 'Enterprise', null, null, null, crypto.randomUUID());
    // An older database: the key is missing and a row points at a user who does not exist
    await query(`ALTER TABLE tenant.staff_attendance_records DROP CONSTRAINT fk_staff_attendance_user`);
    await query(`INSERT INTO tenant.staff_attendance_records (tenant_id, user_id, session_date, recorded_by_actor_id) VALUES ($1, gen_random_uuid(), CURRENT_DATE, gen_random_uuid())`, [t.tenantId]);
    const log = console.log; console.log = () => {};
    try { await applyScripts(['migrations', 'functions']); } finally { console.log = log; }
    const [fk] = await query<{ convalidated: boolean }>(`SELECT convalidated FROM pg_constraint WHERE conname = 'fk_staff_attendance_user'`);
    assert.equal(fk.convalidated, false, 'added NOT VALID because of the old row');
    await assert.rejects(query(`INSERT INTO tenant.staff_attendance_records (tenant_id, user_id, session_date, recorded_by_actor_id) VALUES ($1, gen_random_uuid(), CURRENT_DATE + 1, gen_random_uuid())`, [t.tenantId]), /foreign key/);
});
