import { NextRequest } from 'next/server';
import { callFn, query, withTransaction } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { batchInScope, staffScope } from '@/lib/api/scope';

/**
 * Tests: schedule tests for a batch across course subjects — branch-scoped
 */
export async function GET(req: NextRequest) {
    const context = await authorize(req, 'academics.read');
    if (context instanceof Response) return context;
    try {
        await callFn('academics.fn_tests_auto_complete', context.tenantId);
        const tests = await callFn<Array<{ batchId: string }>>('academics.fn_test_list', context.tenantId, context.branchId);
        const scope = await staffScope(context);
        return ok(context, scope ? tests.filter(t => scope.batchIds.includes(t.batchId)) : tests);
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function POST(req: NextRequest) {
    const context = await authorize(req, 'tests.write');
    if (context instanceof Response) return context;
    try {
        const { batchId, title, testType, testDate, subjects, startTime, endTime } = await req.json();
        if (!batchId || !title || !testDate || !Array.isArray(subjects)) {
            return problem(context, req, 400, 'Validation Error', 'batchId, title, testDate and subjects are required.');
        }
        const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
        if (!startTime || !endTime || !TIME.test(startTime) || !TIME.test(endTime)) {
            return problem(context, req, 400, 'Validation Error', 'Start time and end time are required (HH:MM).');
        }
        if (endTime <= startTime) {
            return problem(context, req, 400, 'Validation Error', 'End time must be after the start time.');
        }
        if (!(await batchInScope(context, batchId))) {
            return problem(context, req, 403, 'Forbidden', 'This batch is not available to you: it is in another branch or not assigned to you.');
        }
        const result = await withTransaction(async tx => {
            const [{ result: created }] = await tx.query<{ result: { success: boolean; testId: string } }>(
                'SELECT academics.fn_test_schedule($1, $2, $3, $4, $5, $6, $7) AS result',
                [context.tenantId, batchId, title, testType || null, testDate, JSON.stringify(subjects), context.actorId]);
            await tx.query('UPDATE academics.tests SET start_time = $1, end_time = $2 WHERE test_id = $3 AND tenant_id = $4',
                [startTime, endTime, created.testId, context.tenantId]);
            return created;
        });
        return ok(context, result, 201);
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function PUT(req: NextRequest) {
    const context = await authorize(req, 'tests.write');
    if (context instanceof Response) return context;
    try {
        const { testId, batchId, title, testType, testDate, subjects, startTime, endTime } = await req.json();
        if (!testId || !batchId || !title || !testDate || !Array.isArray(subjects) || subjects.length === 0) {
            return problem(context, req, 400, 'Validation Error', 'testId, batchId, title, testDate and at least one subject are required.');
        }
        const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
        if (!startTime || !endTime || !TIME.test(startTime) || !TIME.test(endTime)) {
            return problem(context, req, 400, 'Validation Error', 'Start time and end time are required (HH:MM).');
        }
        if (endTime <= startTime) {
            return problem(context, req, 400, 'Validation Error', 'End time must be after the start time.');
        }
        if (!(await batchInScope(context, batchId))) {
            return problem(context, req, 403, 'Forbidden', 'This batch is not available to you: it is in another branch or not assigned to you.');
        }
        // The test being edited must also belong to a batch the caller may work with (not only the new batch)
        const [current] = await query<{ batch_id: string }>(
            'SELECT batch_id FROM academics.tests WHERE test_id = $1 AND tenant_id = $2', [testId, context.tenantId]);
        if (current && !(await batchInScope(context, current.batch_id))) {
            return problem(context, req, 403, 'Forbidden', 'This test belongs to a batch that is not available to you.');
        }

        await withTransaction(async tx => {
            const [existing] = await tx.query<{ status: string }>(
                'SELECT status FROM academics.tests WHERE test_id = $1 AND tenant_id = $2 FOR UPDATE',
                [testId, context.tenantId]
            );
            if (!existing) {
                throw Object.assign(new Error('Test not found.'), { status: 404 });
            }
            if (existing.status === 'published') {
                throw Object.assign(new Error('Published tests cannot be edited.'), { status: 409 });
            }

            await tx.query(
                `UPDATE academics.tests
                 SET batch_id = $1,
                     title = $2,
                     test_type = $3,
                     test_date = $4::date,
                     start_time = $5::time,
                     end_time = $6::time,
                     status = CASE
                         WHEN status = 'completed'
                              AND $4::date >= CURRENT_DATE
                              AND NOT EXISTS (SELECT 1 FROM academics.test_results WHERE test_id = $7)
                         THEN 'scheduled'
                         ELSE status
                     END
                 WHERE test_id = $7 AND tenant_id = $8`,
                [batchId, title.trim(), testType || null, testDate, startTime, endTime, testId, context.tenantId]
            );

            await tx.query('DELETE FROM academics.test_subjects WHERE test_id = $1', [testId]);
            for (const sub of subjects) {
                if (!sub?.subjectId || !(Number(sub.maxMarks) > 0)) continue;
                await tx.query(
                    'INSERT INTO academics.test_subjects (test_id, subject_id, max_marks) VALUES ($1, $2, $3)',
                    [testId, sub.subjectId, Number(sub.maxMarks)]
                );
            }
        });

        return ok(context, { success: true, testId });
    } catch (err) {
        return fail(err, context, req);
    }
}
