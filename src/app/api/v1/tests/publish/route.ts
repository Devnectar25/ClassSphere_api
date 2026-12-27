import { NextRequest } from 'next/server';
import { callFn, query } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { batchInScope } from '@/lib/api/scope';
import { emitNotification, notifyGuardians } from '@/lib/notifications/service';

/** Publishes a test's results to the parent portal. */
export async function POST(req: NextRequest) {
    const context = await authorize(req, 'tests.write');
    if (context instanceof Response) return context;
    try {
        const { testId } = await req.json();
        const report = await callFn<{ test: { batchId: string; title?: string } } | null>('academics.fn_test_report', context.tenantId, testId ?? null);
        if (!report || !(await batchInScope(context, report.test.batchId))) {
            return problem(context, req, 404, 'Not Found', 'Test not found.');
        }
        const published = await callFn('academics.fn_test_publish', context.tenantId, testId, context.actorId);
        await emitNotification({
            tenantId: context.tenantId,
            branchId: context.restrictedBranchId ?? context.branchId,
            batchId: report.test.batchId,
            module: 'tests',
            eventType: 'test.approved',
            title: 'Test Results Approved & Published',
            message: 'Test marks have been approved and published.',
            priority: 'normal',
            entityType: 'test',
            entityId: testId,
            link: '/dashboard/tests',
            createdBy: context.actorId,
        });
        // Parents of the batch's students see the results in their portal
        const students = await query<{ student_id: string }>(
            `SELECT DISTINCT student_id FROM academics.enrollments
             WHERE tenant_id = $1 AND batch_id = $2 AND status IN ('enrolled', 'confirmed', 'active', 'approved', 'completed')`,
            [context.tenantId, report.test.batchId]);
        await notifyGuardians({
            tenantId: context.tenantId, studentIds: students.map(s => s.student_id), page: 'results',
            module: 'tests', eventType: 'test.results_published',
            title: 'Test results published',
            message: `Results for "${report.test.title ?? 'a test'}" are now available, with marks and grades.`,
            entityType: 'test', entityId: testId, createdBy: context.actorId,
        });
        return ok(context, published);
    } catch (err) {
        return fail(err, context, req);
    }
}
