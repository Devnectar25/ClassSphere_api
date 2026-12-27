import { callFn, query } from '@/lib/db/db';
import type { RequestContext } from '@/lib/api/context';
import { requireStudentInScope, studentIdsInScope } from '@/lib/api/scope';
import { UUID, invalid } from '@/lib/api/validate';

/**
 * Branch rules for the category modules (memberships, teams, events, facilities, assessments, inventory).
 * A branch-scoped user only creates and changes records of their own branch; academy-wide records
 * (no branch) are left to users who are not branch-scoped.
 */

/** The JSON object of a request; anything else (null, a list, a number) is a clear 400. */
export async function readObject(req: Request) {
    const body = await req.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) invalid('The request must be a JSON object.');
    return body as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
}

/** The entries of a roster or entry list: each must be an object with a valid student id. */
export function checkEntries(list: unknown[], label: string) {
    for (const e of list) {
        if (!e || typeof e !== 'object' || !UUID.test(String((e as { studentId?: unknown }).studentId))) invalid(`Each ${label} needs a valid student.`);
    }
}

function scopeError(message: string) {
    return Object.assign(new Error(message), { code: '42501' });
}

function notFound(message: string) {
    return Object.assign(new Error(message), { code: 'P0002' });
}

/** Branch a new or edited record is saved under: always the user's own branch when they are branch-scoped. */
export function branchForWrite(context: RequestContext, requested: unknown): string | null {
    if (context.restrictedBranchId) return context.restrictedBranchId;
    return typeof requested === 'string' && requested ? requested : null;
}

type Entity = 'team' | 'event' | 'facility' | 'booking' | 'item' | 'issue' | 'membership' | 'assessment';

/** Refuses changes to a record of another branch (or another student scope); unknown ids become 404s. */
export async function requireRecordInScope(context: RequestContext, entity: Entity, id: unknown) {
    if (typeof id !== 'string' || !id) throw Object.assign(new Error(`${entity}Id is required.`), { code: '22023' });
    // A friendly 400 instead of a raw "invalid input syntax for type uuid" (QA S-004)
    if (!UUID.test(id)) throw Object.assign(new Error(`${entity}Id is not a valid id.`), { code: '22023' });
    const rec = await callFn<{ found: boolean; branchId?: string | null; studentId?: string | null }>('activities.fn_record_branch', context.tenantId, entity, id);
    if (!rec.found) throw notFound('Record not found.');
    if (rec.studentId) {
        await requireStudentInScope(context, rec.studentId);
        return;
    }
    if (context.restrictedBranchId && rec.branchId !== context.restrictedBranchId) {
        throw scopeError('This record belongs to another branch.');
    }
}

/**
 * Students a limited user (branch-restricted, or Staff/Instructor limited to batches) may see; null = no limit.
 */
export async function visibleStudentIds(context: RequestContext): Promise<Set<string> | null> {
    const staff = await studentIdsInScope(context);
    if (staff) return staff;
    if (!context.restrictedBranchId) return null;
    const rows = await query<{ student_id: string }>(
        `SELECT s.student_id FROM academics.students s
         WHERE s.tenant_id = $1 AND (s.branch_id = $2 OR EXISTS (
             SELECT 1 FROM academics.enrollments e JOIN academics.batches b ON b.batch_id = e.batch_id
             WHERE e.student_id = s.student_id AND b.branch_id = $2))`,
        [context.tenantId, context.restrictedBranchId]);
    return new Set(rows.map(r => r.student_id));
}

/**
 * For limited users, list rows show only students they may see (nested members / participants / issues), and
 * academy-wide rows are marked read-only (`canEdit: false`) since only unrestricted users may change them (QA S-016).
 */
export async function scopeActivityRows<T extends Record<string, unknown>>(context: RequestContext, rows: T[]): Promise<Array<T & { canEdit: boolean }>> {
    const visible = await visibleStudentIds(context);
    return rows.map(row => {
        const out: Record<string, unknown> = { ...row };
        if (visible) {
            for (const [key, value] of Object.entries(row)) {
                if (Array.isArray(value) && value.some(v => v && typeof v === 'object' && 'studentId' in v)) {
                    out[key] = value.filter(v => !v?.studentId || visible.has(String(v.studentId)));
                }
            }
        }
        out.canEdit = !(context.restrictedBranchId && !row.branchId);
        return out as T & { canEdit: boolean };
    });
}

/**
 * A limited user edits a list (team roster, entry list) of which they see only part. Students they cannot see are
 * kept exactly as they were: they can neither be removed nor changed by this user (QA S-013).
 * Returns the list to save: the submitted entries plus the preserved hidden ones.
 */
export async function mergeHiddenEntries<E extends { studentId?: unknown }>(context: RequestContext, submitted: E[], current: E[]): Promise<E[]> {
    const visible = await visibleStudentIds(context);
    if (!visible) return submitted;
    const sent = new Set(submitted.map(e => String(e.studentId)));
    const hidden = current.filter(e => !visible.has(String(e.studentId)) && !sent.has(String(e.studentId)));
    return [...submitted, ...hidden];
}
