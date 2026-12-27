import { NextRequest } from 'next/server';
import { callFn, query } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { batchInScope } from '@/lib/api/scope';
import { academyToday } from '@/lib/billing/course-period';
import { emitNotification } from '@/lib/notifications/service';

/** Marks a scheduled test as conducted (completed), which opens marks entry. Allowed on or after the test date. */
export async function POST(req: NextRequest) {
    const context = await authorize(req, 'tests.write');
    if (context instanceof Response) return context;
    try {
        const { testId } = await req.json();
        if (!testId) return problem(context, req, 400, 'Validation Error', 'testId is required.');
        const report = await callFn<{ test: { batchId: string } } | null>('academics.fn_test_report', context.tenantId, testId);
        if (!report || !(await batchInScope(context, report.test.batchId))) {
            return problem(context, req, 404, 'Not Found', 'Test not found.');
        }
        const today = await academyToday({ query }, context.tenantId);
        const completed = await callFn('academics.fn_test_complete', context.tenantId, testId, today, context.actorId);
        await emitNotification({
            tenantId: context.tenantId,
            branchId: context.restrictedBranchId ?? context.branchId,
            batchId: report.test.batchId,
            module: 'tests',
            eventType: 'test.completed',
            title: 'Test Ready for Marks Entry',
            message: 'A scheduled test has been marked conducted and is ready for marks submission.',
            priority: 'normal',
            entityType: 'test',
            entityId: testId,
            link: '/dashboard/tests',
            createdBy: context.actorId,
        });
        return ok(context, completed);
    } catch (err) {
        return fail(err, context, req);
    }
}
