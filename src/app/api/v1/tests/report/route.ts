import { NextRequest } from 'next/server';
import { callFn } from '@/lib/db/db';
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
