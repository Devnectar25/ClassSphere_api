import { NextRequest } from 'next/server';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { batchInScope, requireStudentInScope, staffScope } from '@/lib/api/scope';
import { query } from '@/lib/db/db';
import {
    calculateStudentCourseProgress,
    listCourseCompletionCandidates,
    approveCourseCompletion,
    returnCourseCompletion
} from '@/lib/academics/course-completion';

/**
 * Course Completion Management API
 * Step 1-5: Course completion progress tracking, eligibility, review, and finalization
 */
export async function GET(req: NextRequest) {
    const context = await authorize(req, 'academics.read');
    if (context instanceof Response) return context;

    try {
        const { searchParams } = new URL(req.url);
        const enrollmentId = searchParams.get('enrollmentId');

        if (enrollmentId) {
            const progress = await calculateStudentCourseProgress(context.tenantId, enrollmentId);
            if (!progress) {
                return problem(context, req, 404, 'Not Found', 'Course enrollment record not found.');
            }
            if (!(await batchInScope(context, progress.batchId))) {
                return problem(context, req, 403, 'Forbidden', 'This enrollment is not in a batch assigned to you.');
            }
            return ok(context, progress);
        }

        // A branch-restricted user always sees their own branch, whatever is asked for
        const branchId = context.restrictedBranchId || searchParams.get('branchId') || undefined;
        const courseId = searchParams.get('courseId') || undefined;
        const batchId = searchParams.get('batchId') || undefined;
        const status = searchParams.get('status') || undefined;

        const candidates = await listCourseCompletionCandidates(context.tenantId, {
            branchId,
            courseId,
            batchId,
            status
        });

        const scope = await staffScope(context);
        return ok(context, scope ? candidates.filter(c => scope.batchIds.includes(c.batchId)) : candidates);
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function POST(req: NextRequest) {
    let context = await authorize(req, 'students.write');
    if (context instanceof Response) {
        context = await authorize(req, 'tests.write');
        if (context instanceof Response) return context;
    }

    try {
        const body = await req.json();
        const { action, enrollmentId, remarks, finalResult, forceApprove } = body;

        if (!enrollmentId) {
            return problem(context, req, 400, 'Validation Error', 'enrollmentId is required.');
        }
        // The enrollment's student must be within the caller's branch / assigned batches
        const [enrollment] = await query<{ student_id: string }>(
            `SELECT student_id FROM academics.enrollments WHERE tenant_id = $1 AND enrollment_id::text = $2`, [context.tenantId, String(enrollmentId)]);
        if (!enrollment) return problem(context, req, 404, 'Not Found', 'Enrollment not found.');
        await requireStudentInScope(context, enrollment.student_id);

        if (action === 'approve') {
            const result = await approveCourseCompletion(context.tenantId, context.actorId, {
                enrollmentId,
                remarks,
                finalResult,
                forceApprove: Boolean(forceApprove)
            });
            return ok(context, result, 200);
        } else if (action === 'return') {
            if (!remarks?.trim()) {
                return problem(context, req, 400, 'Validation Error', 'Remarks are required when returning a course completion for review.');
            }
            const result = await returnCourseCompletion(context.tenantId, context.actorId, {
                enrollmentId,
                remarks: remarks.trim()
            });
            return ok(context, result, 200);
        } else {
            return problem(context, req, 400, 'Validation Error', 'Invalid action. Supported actions are "approve" and "return".');
        }
    } catch (err) {
        // Scope refusals and other coded errors keep their status; business-rule messages stay 400 as before
        const e = err as { code?: string; status?: number; message?: string };
        if (e?.code || e?.status) return fail(err, context, req);
        return problem(context, req, 400, 'Course Completion Error', e?.message || 'Operation failed.');
    }
}
