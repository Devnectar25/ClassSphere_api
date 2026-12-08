import { callFn } from '@/lib/db/db';
import type { RequestContext } from '@/lib/api/context';
import { requireStudentInScope } from '@/lib/api/scope';

/**
 * Branch rules for the category modules (memberships, teams, events, facilities, assessments, inventory).
 * A branch-scoped user only creates and changes records of their own branch; academy-wide records
 * (no branch) are left to users who are not branch-scoped.
 */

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
