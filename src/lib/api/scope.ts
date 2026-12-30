import { query } from '@/lib/db/db';
import { UUID, invalid } from '@/lib/api/validate';
import type { RequestContext } from '@/lib/api/context';

/**
 * What a signed-in user may reach.
 *
 * Branch: users whose account belongs to a branch only reach that branch.
 * Staff additionally reach only the courses and batches assigned to them under Users & Roles. Staff of a branch without
 * any assignment reach none; Staff without a branch and without assignments work across the academy.
 */
export interface StaffScope { branchId: string | null; batchIds: string[]; courseIds: string[] }
export interface StaffAssignments { courseIds: string[]; batchIds: string[] }

/** Enrollment statuses that no longer connect a student with a batch. */
const LEFT = ['cancelled', 'rejected', 'expired', 'transferred', 'dropped'];

const forbidden = (message: string) => Object.assign(new Error(message), { code: '42501' });
const strings = (value: unknown) => (Array.isArray(value) ? value.map(String) : []);

export function readAssignments(value: unknown): StaffAssignments {
    const v = (value ?? {}) as Record<string, unknown>;
    return { courseIds: strings(v.courseIds), batchIds: strings(v.batchIds) };
}

/** Current branch and assignments of a Staff or Instructor account; read on every request so that changes apply at once. */
export async function staffMembership(tenantId: string, userId: string): Promise<{ branchId: string | null; assignments: StaffAssignments } | null> {
    const [row] = await query<{ branch_id: string | null; assignments: unknown }>(
        `SELECT branch_id, profile->'assignments' AS assignments FROM tenant.memberships
         WHERE tenant_id = $1 AND user_id = $2 AND role IN ('Staff', 'Instructor') AND is_active ORDER BY created_at DESC LIMIT 1`, [tenantId, userId]);
    return row ? { branchId: row.branch_id, assignments: readAssignments(row.assignments) } : null;
}

const scopes = new WeakMap<RequestContext, Promise<StaffScope | null>>();

/** Courses and batches a Staff or Instructor user may reach; null when the user is not limited to assignments. */
export function staffScope(context: RequestContext): Promise<StaffScope | null> {
    if ((context.actorRole !== 'Staff' && context.actorRole !== 'Instructor') || context.isPlatformAdmin) return Promise.resolve(null);
    let scope = scopes.get(context);
    if (!scope) scopes.set(context, scope = loadScope(context));
    return scope;
}

async function loadScope(context: RequestContext): Promise<StaffScope | null> {
    const isInstructor = context.actorRole === 'Instructor';
    const member = await staffMembership(context.tenantId, context.actorId);
    const branchId = member?.branchId ?? null;
    const assignments = member?.assignments ?? { courseIds: [], batchIds: [] };

    if (!isInstructor && !member) return { branchId: null, batchIds: [], courseIds: [] };
    if (!isInstructor && !branchId && assignments.courseIds.length === 0 && assignments.batchIds.length === 0) return null;

    const batches = await query<{ batch_id: string; course_id: string; instructor_user_id: string | null }>(
        `SELECT batch_id, course_id, instructor_user_id FROM academics.batches WHERE tenant_id = $1 AND ($2::uuid IS NULL OR branch_id = $2::uuid)`,
        [context.tenantId, branchId]);

    const assignedBatchIds = new Set(assignments.batchIds);
    if (isInstructor) {
        for (const b of batches) {
            if (b.instructor_user_id === context.actorId) assignedBatchIds.add(b.batch_id);
        }
    }

    const chosen = batches.filter(b => assignedBatchIds.has(b.batch_id));
    // A course without a chosen batch means all of its batches
    const narrowed = new Set(chosen.map(b => b.course_id));
    const allowed = [...chosen, ...batches.filter(b => assignments.courseIds.includes(b.course_id) && !narrowed.has(b.course_id))];
    const courses = assignments.courseIds.length === 0 ? [] : await query<{ course_id: string }>(
        `SELECT course_id FROM academics.courses
         WHERE tenant_id = $1 AND course_id::text = ANY($2::text[]) AND ($3::uuid IS NULL OR branch_id IS NULL OR branch_id = $3::uuid)`,
        [context.tenantId, assignments.courseIds, branchId]);
    return {
        branchId, batchIds: allowed.map(b => b.batch_id),
        courseIds: [...new Set([...allowed.map(b => b.course_id), ...courses.map(c => c.course_id)])],
    };
}

/** Batches the user may work with: of their branch and, for Staff, assigned to them. */
export async function batchInScope(context: RequestContext, batchId: string): Promise<boolean> {
    const scope = await staffScope(context);
    if (scope && !scope.batchIds.includes(String(batchId))) return false;
    // No query here for unrestricted users: callers such as students/subjects run this inside a transaction, where the
    // global query() would deadlock on PGlite. Routes that take a batch id from the request check the academy with
    // requireAssignedBatch (QA B-20).
    if (!context.restrictedBranchId) return true;
    const [row] = await query(`SELECT 1 FROM academics.batches WHERE tenant_id = $1 AND batch_id = $2 AND branch_id = $3`, [context.tenantId, batchId, context.restrictedBranchId]);
    return Boolean(row);
}

/** For Staff only: the batch must be one of theirs. Other roles keep their own rules. */
export async function requireAssignedBatch(context: RequestContext, batchId: string | null | undefined, message = 'This batch is not assigned to you.') {
    const scope = await staffScope(context);
    if (scope && !scope.batchIds.includes(String(batchId ?? ''))) throw forbidden(message);
    if (!scope && batchId) {
        // Everyone else: the batch must belong to this academy, and to the user's branch if they have one (QA BUG-R-07)
        if (!UUID.test(String(batchId))) invalid('Batch is not a valid id.');
        const [b] = await query<{ branch_id: string | null }>(`SELECT branch_id FROM academics.batches WHERE tenant_id = $1 AND batch_id = $2`, [context.tenantId, String(batchId)]);
        if (!b) throw Object.assign(new Error('Batch not found.'), { code: 'P0002' });
        if (context.restrictedBranchId && b.branch_id && b.branch_id !== context.restrictedBranchId) throw forbidden('This batch belongs to another branch.');
    }
}

/** Ids of the students a Staff user may see; null when there is no such limit. */
export async function studentIdsInScope(context: RequestContext): Promise<Set<string> | null> {
    const scope = await staffScope(context);
    if (!scope) return null;
    const rows = await query<{ student_id: string }>(
        `SELECT DISTINCT student_id FROM academics.enrollments WHERE tenant_id = $1 AND batch_id = ANY($2::uuid[]) AND status <> ALL($3::text[])`,
        [context.tenantId, scope.batchIds, LEFT]);
    return new Set(rows.map(r => r.student_id));
}

/**
 * Students a user may see in lists: Staff and Instructors their batches' students (as studentIdsInScope), branch-restricted
 * users (Branch Managers) their branch's students, academy admins everyone (null). QA BUG-P-02/P-03/R-03: the request
 * lists used studentIdsInScope, which is null for Branch Managers, so they saw every branch's requests.
 */
export async function studentIdsVisible(context: RequestContext): Promise<Set<string> | null> {
    const staff = await studentIdsInScope(context);
    if (staff || !context.restrictedBranchId) return staff;
    const rows = await query<{ student_id: string }>(
        `SELECT s.student_id FROM academics.students s
         WHERE s.tenant_id = $1 AND (s.branch_id = $2::uuid
               OR EXISTS (SELECT 1 FROM academics.enrollments e JOIN academics.batches b ON b.batch_id = e.batch_id WHERE e.student_id = s.student_id AND b.branch_id = $2::uuid AND e.status <> ALL($3::text[])))`,
        [context.tenantId, context.restrictedBranchId, LEFT]);
    return new Set(rows.map(r => r.student_id));
}

/** Refuses students outside the user's branch or, for Staff, outside their batches. An unknown student is left to the caller. */
export async function requireStudentInScope(context: RequestContext, studentId: string) {
    if (!UUID.test(String(studentId))) invalid('studentId is not a valid id.');
    const scope = await staffScope(context);
    if (!scope && !context.restrictedBranchId) {
        // Unrestricted users (academy admins) still only reach their own academy's students (QA BUG-P-01: a student of
        // another academy could be linked to a parent here)
        const [own] = await query<{ found: number }>(`SELECT 1 AS found FROM academics.students WHERE tenant_id = $1 AND student_id = $2`, [context.tenantId, studentId]);
        if (!own) throw Object.assign(new Error('Student not found.'), { code: 'P0002' });
        return;
    }
    const [row] = await query<{ ok: boolean }>(
        `SELECT (CASE WHEN $3::uuid[] IS NOT NULL
                      THEN EXISTS (SELECT 1 FROM academics.enrollments e WHERE e.student_id = s.student_id AND e.batch_id = ANY($3::uuid[]) AND e.status <> ALL($4::text[]))
                      ELSE s.branch_id IS NULL OR s.branch_id = $5::uuid
                           OR EXISTS (SELECT 1 FROM academics.enrollments e JOIN academics.batches b ON b.batch_id = e.batch_id WHERE e.student_id = s.student_id AND b.branch_id = $5::uuid AND e.status <> ALL($4::text[]))
                 END) AS ok
         FROM academics.students s WHERE s.tenant_id = $1 AND s.student_id = $2`,
        [context.tenantId, studentId, scope?.batchIds ?? null, LEFT, context.restrictedBranchId]);
    // A student of another academy is not found at all (it used to pass, because there was no row to refuse)
    if (!row) throw Object.assign(new Error('Student not found.'), { code: 'P0002' });
    if (!row.ok) throw forbidden(scope ? 'This student is not in a batch assigned to you.' : 'This student belongs to another branch.');
}

/** Ids of the invoices a Staff user may see; null when there is no such limit. */
export async function invoiceIdsInScope(context: RequestContext): Promise<Set<string> | null> {
    const scope = await staffScope(context);
    const students = await studentIdsInScope(context);
    if (!scope || !students) return null;
    const rows = await query<{ invoice_id: string }>(
        `SELECT i.invoice_id FROM billing.invoices i LEFT JOIN academics.enrollments e ON e.enrollment_id = i.enrollment_id
         WHERE i.tenant_id = $1 AND i.student_id = ANY($2::uuid[]) AND (i.enrollment_id IS NULL OR e.batch_id = ANY($3::uuid[]))`,
        [context.tenantId, [...students], scope.batchIds]);
    return new Set(rows.map(r => r.invoice_id));
}

/** Branches the user may choose from; null = every branch of the academy. */
export async function branchIdsInScope(context: RequestContext): Promise<Set<string> | null> {
    if (context.restrictedBranchId) return new Set([context.restrictedBranchId]);
    const scope = await staffScope(context);
    if (!scope) return null;
    const rows = await query<{ branch_id: string }>(
        `SELECT DISTINCT branch_id FROM academics.batches WHERE tenant_id = $1 AND batch_id = ANY($2::uuid[]) AND branch_id IS NOT NULL`, [context.tenantId, scope.batchIds]);
    return new Set(rows.map(r => r.branch_id));
}

/**
 * Refuses a guardian (parent) outside the user's reach: for branch-restricted users and Staff/Instructors, at least one
 * of the guardian's children must be a student they can reach. Unrestricted users pass; an unknown guardian is left to
 * the caller (404).
 */
export async function requireGuardianInScope(context: RequestContext, guardianId: string) {
    // Everyone, admins included, only reaches their own academy's parents (as requireStudentInScope, QA NEW-05)
    if (!UUID.test(String(guardianId))) invalid('Guardian is not a valid id.');
    const [own] = await query<{ found: number }>(`SELECT 1 AS found FROM academics.guardians WHERE tenant_id = $1 AND guardian_id = $2`, [context.tenantId, String(guardianId)]);
    if (!own) throw Object.assign(new Error('Guardian not found.'), { code: 'P0002' });
    if (!context.restrictedBranchId && !(await staffScope(context))) return;
    const children = await query<{ student_id: string }>(
        `SELECT student_id FROM academics.student_guardian_links WHERE tenant_id = $1 AND guardian_id::text = $2`,
        [context.tenantId, guardianId]);
    for (const c of children) {
        try {
            await requireStudentInScope(context, c.student_id);
            return;
        } catch {
            // try the next child
        }
    }
    const [exists] = await query(`SELECT 1 FROM academics.guardians WHERE tenant_id = $1 AND guardian_id::text = $2`, [context.tenantId, guardianId]);
    if (exists) throw forbidden('This guardian belongs to another branch.');
}
