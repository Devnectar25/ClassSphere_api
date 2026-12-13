import { NextRequest } from 'next/server';
import { callFn } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { batchInScope } from '@/lib/api/scope';
import { emitNotification } from '@/lib/notifications/service';

/** Publishes a test's results to the parent portal. */
export async function POST(req: NextRequest) {
    const context = await authorize(req, 'tests.write');
    if (context instanceof Response) return context;
    try {
        const { testId } = await req.json();
        const report = await callFn<{ test: { batchId: string } } | null>('academics.fn_test_report', context.tenantId, testId ?? null);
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
        return ok(context, published);
    } catch (err) {
        return fail(err, context, req);
    }
}
