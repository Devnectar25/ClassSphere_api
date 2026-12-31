import { query, withTransaction } from '@/lib/db/db';
import { readAssignments } from '@/lib/api/scope';
import { invalidateUserAccess } from '@/lib/api/context';
import { writeAudit } from '@/lib/billing/credit-ledger';
import { invalid } from '@/lib/api/validate';

/**
 * Instructor ↔ batch assignment, independent of creating either side.
 *
 * Instructors and batches are created on their own (a batch may have no instructor: "Unassigned"; an instructor may
 * have no batches yet). They are linked here, through one source of truth: academics.batches.instructor_user_id.
 * The instructor's membership profile (assignments.batchIds) is kept in step, so the Users & Roles access view, the
 * Staff/Instructor scope and the batch list always agree.
 *
 * Eligibility of an instructor for a batch:
 *  - an active membership of the academy with role Instructor (or TenantAdmin, who may also teach);
 *  - the instructor's branch is unset (works across branches) or equals the batch's branch;
 *  - the instructor's eligible courses (assignments.courseIds) are empty (any course) or include the batch's course.
 */

type Tx = { query: <R = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<R[]> };

export interface InstructorCandidate {
    userId: string;
    membershipId: string;
    fullName: string;
    role: string;
    title: string | null;
    branchId: string | null;
    branchName: string | null;
    courseIds: string[];
    batchCount: number;
}

export interface BatchOption {
    batchId: string;
    name: string;
    courseId: string;
    courseTitle: string;
    branchId: string | null;
    branchName: string | null;
    status: string;
    instructorUserId: string | null;
    instructorName: string | null;
}

/** Statuses of batches that can still get (or change) an instructor. */
const OPEN_BATCH = `b.status NOT IN ('completed', 'cancelled', 'inactive')`;

async function batchRow(db: Tx | { query: typeof query }, tenantId: string, batchId: string) {
    const [batch] = await db.query<{ batch_id: string; name: string; course_id: string; branch_id: string | null; status: string; instructor_user_id: string | null }>(
        `SELECT batch_id, name, course_id, branch_id, status, instructor_user_id FROM academics.batches WHERE tenant_id = $1 AND batch_id::text = $2`,
        [tenantId, batchId]);
    return batch;
}

async function instructorMembership(db: Tx | { query: typeof query }, tenantId: string, userId: string) {
    const rows = await db.query<{ membership_id: string; role: string; branch_id: string | null; full_name: string; assignments: unknown }>(
        `SELECT m.membership_id, m.role, m.branch_id, u.full_name, m.profile->'assignments' AS assignments
         FROM tenant.memberships m JOIN identity_app.users u ON u.user_id = m.user_id
         WHERE m.tenant_id = $1 AND m.user_id::text = $2 AND m.is_active AND u.is_active AND NOT u.is_suspended
           AND m.role IN ('Instructor', 'TenantAdmin')
         ORDER BY (m.role = 'Instructor') DESC LIMIT 1`,
        [tenantId, userId]);
    return rows[0];
}

/**
 * Same check for a batch that may not exist yet (create / edit with a new course or branch): throws a 400 explaining
 * why this person cannot teach it.
 */
export async function assertInstructorFitsBatch(db: Tx | { query: typeof query }, tenantId: string, userId: string,
    batch: { name: string; course_id: string; branch_id: string | null }) {
    const member = await instructorMembership(db, tenantId, userId);
    if (!member) invalid('Choose an active instructor of this academy.');
    if (member.branch_id && batch.branch_id && member.branch_id !== batch.branch_id) {
        invalid(`${member.full_name} works in another branch and cannot teach "${batch.name}".`);
    }
    const courses = readAssignments(member.assignments).courseIds;
    if (member.role === 'Instructor' && courses.length > 0 && !courses.includes(batch.course_id)) {
        invalid(`${member.full_name} is not eligible for this batch's course. Add the course to the instructor's eligible courses first.`);
    }
    return member;
}

const WEEKDAYS = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/**
 * One instructor teaches one batch at a time: refuses (409) when these weekly sessions overlap a session of another open
 * batch of the same instructor whose dates overlap (QA-A-05). `batchId` is the batch itself (left out of the check).
 */
export async function assertInstructorFree(db: Tx | { query: typeof query }, tenantId: string, userId: string,
    schedules: Array<{ weekday: number; startTime: string; endTime: string }>, batchId: string | null,
    dates: { startDate: string | null; endDate: string | null } = { startDate: null, endDate: null }) {
    for (const s of schedules) {
        const [clash] = await db.query<{ name: string; full_name: string; start_time: string; end_time: string }>(
            `SELECT b.name, u.full_name, to_char(bs.start_time, 'HH24:MI') AS start_time, to_char(bs.end_time, 'HH24:MI') AS end_time
             FROM academics.batches b
             JOIN academics.batch_schedules bs ON bs.batch_id = b.batch_id
             JOIN identity_app.users u ON u.user_id = b.instructor_user_id
             WHERE b.tenant_id = $1 AND b.instructor_user_id::text = $2 AND ${OPEN_BATCH} AND ($3::uuid IS NULL OR b.batch_id <> $3::uuid)
               AND bs.weekday = $4 AND bs.start_time < $6::time AND bs.end_time > $5::time
               AND ($7::date IS NULL OR b.end_date IS NULL OR b.end_date >= $7::date)
               AND ($8::date IS NULL OR b.start_date IS NULL OR b.start_date <= $8::date)
             LIMIT 1`,
            [tenantId, userId, batchId, s.weekday, s.startTime, s.endTime, dates.startDate, dates.endDate]);
        if (clash) {
            throw Object.assign(new Error(
                `${clash.full_name} already teaches "${clash.name}" on ${WEEKDAYS[s.weekday] ?? 'that day'} ${clash.start_time}-${clash.end_time}, at the same time. Choose another instructor or time.`),
                { code: '23505' });
        }
    }
}

/** Weekly sessions and dates of a saved batch, for assertInstructorFree. */
async function batchTimes(db: Tx, tenantId: string, batchId: string) {
    const schedules = await db.query<{ weekday: number; startTime: string; endTime: string }>(
        `SELECT weekday, to_char(start_time, 'HH24:MI') AS "startTime", to_char(end_time, 'HH24:MI') AS "endTime"
         FROM academics.batch_schedules WHERE tenant_id = $1 AND batch_id::text = $2`, [tenantId, batchId]);
    const [dates] = await db.query<{ startDate: string | null; endDate: string | null }>(
        `SELECT start_date::text AS "startDate", end_date::text AS "endDate" FROM academics.batches WHERE tenant_id = $1 AND batch_id::text = $2`, [tenantId, batchId]);
    return { schedules, dates: dates ?? { startDate: null, endDate: null } };
}

/** Throws a 400 explaining why this person cannot teach this batch; returns quietly when they can. */
export async function assertInstructorFits(db: Tx | { query: typeof query }, tenantId: string, userId: string, batchId: string) {
    const batch = await batchRow(db, tenantId, batchId);
    // Another academy's batch (or an unknown id) is not found, as everywhere else (QA E2E-11: it was a 400)
    if (!batch) throw Object.assign(new Error('Batch not found.'), { code: 'P0002' });
    const member = await assertInstructorFitsBatch(db, tenantId, userId, batch);
    return { batch, member };
}


/** Instructors who may teach the given batch (same branch or cross-branch, eligible for its course). */
export async function eligibleInstructors(tenantId: string, batchId: string): Promise<InstructorCandidate[]> {
    const batch = await batchRow({ query }, tenantId, batchId);
    if (!batch) return [];
    const rows = await query<{ user_id: string; membership_id: string; full_name: string; role: string; title: string | null; branch_id: string | null; branch_name: string | null; assignments: unknown; batch_count: number }>(
        `SELECT DISTINCT ON (m.user_id) m.user_id, m.membership_id, u.full_name, m.role, m.title, m.branch_id, br.name AS branch_name,
                m.profile->'assignments' AS assignments,
                (SELECT COUNT(*)::int FROM academics.batches b WHERE b.tenant_id = m.tenant_id AND b.instructor_user_id = m.user_id AND ${OPEN_BATCH}) AS batch_count
         FROM tenant.memberships m
         JOIN identity_app.users u ON u.user_id = m.user_id
         LEFT JOIN tenant.branches br ON br.branch_id = m.branch_id
         WHERE m.tenant_id = $1 AND m.is_active AND u.is_active AND NOT u.is_suspended
           AND m.role IN ('Instructor', 'TenantAdmin')
           AND ($2::uuid IS NULL OR m.branch_id IS NULL OR m.branch_id = $2::uuid)
         ORDER BY m.user_id, (m.role = 'Instructor') DESC`,
        [tenantId, batch.branch_id]);
    return rows
        .map(r => ({
            userId: r.user_id, membershipId: r.membership_id, fullName: r.full_name, role: r.role, title: r.title,
            branchId: r.branch_id, branchName: r.branch_name, courseIds: readAssignments(r.assignments).courseIds, batchCount: r.batch_count,
        }))
        .filter(c => c.role !== 'Instructor' || c.courseIds.length === 0 || c.courseIds.includes(batch.course_id))
        .sort((a, b) => (a.role === b.role ? a.fullName.localeCompare(b.fullName) : a.role === 'Instructor' ? -1 : 1));
}

/** Open batches the instructor may teach, with their current instructor (so reassignments are visible). */
export async function compatibleBatches(tenantId: string, userId: string): Promise<{ instructor: { fullName: string; branchId: string | null; courseIds: string[] }; batches: BatchOption[] }> {
    const member = await instructorMembership({ query }, tenantId, userId);
    if (!member) invalid('Choose an active instructor of this academy.');
    const courseIds = member.role === 'Instructor' ? readAssignments(member.assignments).courseIds : [];
    const rows = await query<{ batch_id: string; name: string; course_id: string; course_title: string; branch_id: string | null; branch_name: string | null; status: string; instructor_user_id: string | null; instructor_name: string | null }>(
        `SELECT b.batch_id, b.name, b.course_id, c.title AS course_title, b.branch_id, br.name AS branch_name, b.status,
                b.instructor_user_id, u.full_name AS instructor_name
         FROM academics.batches b
         JOIN academics.courses c ON c.course_id = b.course_id
         LEFT JOIN tenant.branches br ON br.branch_id = b.branch_id
         LEFT JOIN identity_app.users u ON u.user_id = b.instructor_user_id
         WHERE b.tenant_id = $1 AND ${OPEN_BATCH}
           AND ($2::uuid IS NULL OR b.branch_id IS NULL OR b.branch_id = $2::uuid)
           AND (cardinality($3::text[]) = 0 OR b.course_id::text = ANY($3::text[]))
         ORDER BY br.name NULLS FIRST, c.title, b.name`,
        [tenantId, member.branch_id, courseIds]);
    return {
        instructor: { fullName: member.full_name, branchId: member.branch_id, courseIds },
        batches: rows.map(r => ({
            batchId: r.batch_id, name: r.name, courseId: r.course_id, courseTitle: r.course_title, branchId: r.branch_id,
            branchName: r.branch_name, status: r.status, instructorUserId: r.instructor_user_id, instructorName: r.instructor_name,
        })),
    };
}

/** Adds or removes one batch id in a member's assignments.batchIds (keeps the access view in step with the batch). */
async function syncMembershipBatch(tx: Tx, tenantId: string, userId: string, batchId: string, add: boolean) {
    const rows = await tx.query<{ membership_id: string; assignments: unknown }>(
        `SELECT membership_id, profile->'assignments' AS assignments FROM tenant.memberships
         WHERE tenant_id = $1 AND user_id::text = $2 AND role = 'Instructor' FOR UPDATE`, [tenantId, userId]);
    for (const row of rows) {
        const a = readAssignments(row.assignments);
        const batchIds = add ? [...new Set([...a.batchIds, batchId])] : a.batchIds.filter(id => id !== batchId);
        if (batchIds.length === a.batchIds.length && batchIds.every((id, i) => id === a.batchIds[i])) continue;
        await tx.query(
            `UPDATE tenant.memberships SET profile = jsonb_set(COALESCE(profile, '{}'::jsonb), '{assignments}', $3::jsonb)
             WHERE membership_id = $1 AND tenant_id = $2`,
            [row.membership_id, tenantId, JSON.stringify({ courseIds: a.courseIds, batchIds })]);
    }
    invalidateUserAccess(userId);
}

/**
 * Sets (or with null removes) the instructor of one batch inside a transaction: validates eligibility, updates the
 * batch, keeps both instructors' memberships in step and writes an audit entry. Returns the previous instructor.
 */
export async function setBatchInstructorTx(tx: Tx, tenantId: string, batchId: string, userId: string | null, actorId: string) {
    const batch = await batchRow(tx, tenantId, batchId);
    // Another academy's batch (or an unknown id) is not found, as everywhere else (QA E2E-11: it was a 400)
    if (!batch) throw Object.assign(new Error('Batch not found.'), { code: 'P0002' });
    const previous = batch.instructor_user_id;
    if (previous === userId) return { previous, changed: false, batch };
    // Who taught a closed batch stays on record: it is neither changed nor removed (QA-A-20)
    if (['completed', 'cancelled'].includes(batch.status)) invalid(`"${batch.name}" is ${batch.status}; its instructor can no longer be changed.`);
    if (userId) {
        await assertInstructorFits(tx, tenantId, userId, batchId);
        const times = await batchTimes(tx, tenantId, batch.batch_id);
        await assertInstructorFree(tx, tenantId, userId, times.schedules, batch.batch_id, times.dates);
    }

    await tx.query(`UPDATE academics.batches SET instructor_user_id = $3 WHERE tenant_id = $1 AND batch_id = $2`, [tenantId, batch.batch_id, userId]);
    if (previous) await syncMembershipBatch(tx, tenantId, previous, batch.batch_id, false);
    if (userId) await syncMembershipBatch(tx, tenantId, userId, batch.batch_id, true);
    await writeAudit(tx, {
        tenantId, actorId,
        action: userId ? (previous ? 'batch.instructor_reassigned' : 'batch.instructor_assigned') : 'batch.instructor_removed',
        entityType: 'batch', entityId: batch.batch_id,
        details: { batchName: batch.name, previousInstructorId: previous, instructorId: userId },
    });
    return { previous, changed: true, batch };
}

export function setBatchInstructor(tenantId: string, batchId: string, userId: string | null, actorId: string) {
    return withTransaction(tx => setBatchInstructorTx(tx, tenantId, batchId, userId, actorId));
}

/**
 * Makes `batchIds` exactly the instructor's open batches: assigns those (taking them over from another instructor
 * when needed) and unassigns the instructor from open batches no longer listed. Completed batches keep their history.
 */
export async function assignBatchesToInstructor(tenantId: string, userId: string, batchIds: string[], actorId: string) {
    const wanted = [...new Set(batchIds.map(String).filter(Boolean))];
    return withTransaction(async tx => {
        const current = await tx.query<{ batch_id: string }>(
            `SELECT b.batch_id FROM academics.batches b WHERE b.tenant_id = $1 AND b.instructor_user_id::text = $2 AND ${OPEN_BATCH}`,
            [tenantId, userId]);
        // Batches handed back first, so they do not count as a timetable clash for the new ones (QA-A-05)
        const removed: string[] = [];
        for (const row of current) {
            if (!wanted.includes(row.batch_id)) {
                await setBatchInstructorTx(tx, tenantId, row.batch_id, null, actorId);
                removed.push(row.batch_id);
            }
        }
        const assigned: string[] = [];
        const reassignedFrom: Array<{ batchId: string; previousInstructorId: string }> = [];
        for (const id of wanted) {
            const result = await setBatchInstructorTx(tx, tenantId, id, userId, actorId);
            if (result.changed) assigned.push(id);
            if (result.changed && result.previous && result.previous !== userId) reassignedFrom.push({ batchId: id, previousInstructorId: result.previous });
        }
        return { assigned, removed, reassignedFrom, total: wanted.length };
    });
}

/**
 * What the academy calls its instructors in messages, as the panel does: Coach (sports), Sensei (karate),
 * Choreographer (dance), Mentor (arts), Teacher (tuition), otherwise Instructor (music, …) (QA-A-18).
 */
export async function instructorWord(tenantId: string): Promise<string> {
    const [org] = await query<{ academy_type: string | null }>(`SELECT academy_type FROM tenant.organizations WHERE tenant_id = $1`, [tenantId]);
    const type = (org?.academy_type ?? '').toLowerCase();
    if (type.includes('sport')) return 'Coach';
    if (type.includes('karate') || type.includes('martial')) return 'Sensei';
    if (type.includes('dance')) return 'Choreographer';
    if (type.includes('art')) return 'Mentor';
    if (type.includes('tuition') || type.includes('test prep')) return 'Teacher';
    return 'Instructor';
}
