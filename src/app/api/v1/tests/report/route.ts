import { NextRequest } from 'next/server';
import { callFn, query } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { batchInScope } from '@/lib/api/scope';
import { emitNotification } from '@/lib/notifications/service';

/**
 * Test report card: marks per student and subject with totals, percentage, grade and rank
 */
type Report = { test: { batchId: string } } | null;

export async function GET(req: NextRequest) {
    const context = await authorize(req, 'academics.read');
    if (context instanceof Response) return context;
    try {
        await callFn('academics.fn_tests_auto_complete', context.tenantId);
        const report = await callFn<Report>('academics.fn_test_report', context.tenantId, req.nextUrl.searchParams.get('testId'));
        if (!report || !(await batchInScope(context, report.test.batchId))) {
            return problem(context, req, 404, 'Not Found', 'Test not found.');
        }
        return ok(context, report);
    } catch (err) {
        return fail(err, context, req);
    }
}

/** Saves marks: [{ studentId, subjectId, marks, absent, remarks }] */
export async function PUT(req: NextRequest) {
    const context = await authorize(req, 'tests.write');
    if (context instanceof Response) return context;
    try {
        const { testId, results } = await req.json();
        if (!testId || !Array.isArray(results)) {
            return problem(context, req, 400, 'Validation Error', 'testId and results are required.');
        }
        await callFn('academics.fn_tests_auto_complete', context.tenantId);
        const report = await callFn<Report>('academics.fn_test_report', context.tenantId, testId);
        if (!report || !(await batchInScope(context, report.test.batchId))) {
            return problem(context, req, 404, 'Not Found', 'Test not found.');
        }
        // Marks only for students still enrolled in the test's batch (QA BUG-A-05/S-09: transferred or withdrawn students were accepted)
        const ids = [...new Set(results.map((r: { studentId?: unknown }) => String(r?.studentId ?? '')).filter(id => /^[0-9a-f-]{36}$/i.test(id)))];
        if (ids.length > 0) {
            const active = await query<{ student_id: string }>(
                `SELECT DISTINCT student_id FROM academics.enrollments WHERE tenant_id = $1 AND batch_id = $2::uuid AND student_id::text = ANY($3::text[])
                   AND status IN ('enrolled', 'confirmed', 'active', 'approved')`, [context.tenantId, report.test.batchId, ids]);
            const enrolledNow = new Set(active.map(a => a.student_id));
            if (ids.some(id => !enrolledNow.has(id))) return problem(context, req, 400, 'Validation Error', 'Marks can be entered only for students currently enrolled in this batch.');
        }
        const saved = await callFn('academics.fn_test_results_save', context.tenantId, testId, JSON.stringify(results), context.actorId);
        await emitNotification({
            tenantId: context.tenantId,
            branchId: context.restrictedBranchId ?? context.branchId,
            batchId: report.test.batchId,
            module: 'tests',
            eventType: 'test.marks_submitted',
            title: 'Test Marks Submitted',
            message: `Marks for ${results.length} entry/entries were submitted for review.`,
            priority: 'normal',
            entityType: 'test',
            entityId: testId,
            link: '/dashboard/tests',
            createdBy: context.actorId,
        });
        return ok(context, saved);
    } catch (err) {
        return fail(err, context, req);
    }
}
