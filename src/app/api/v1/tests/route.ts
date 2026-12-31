import { refuseHiddenPage } from '@/lib/api/hidden-pages';
import { NextRequest } from 'next/server';
import { callFn, query, withTransaction } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { batchInScope, staffScope } from '@/lib/api/scope';
import { academyToday } from '@/lib/billing/course-period';
import * as v from '@/lib/api/validate';

// Every test type the Tests page offers (tuition, sports and other academies); an edit may keep a legacy saved type
const TEST_TYPES = new Set(['Unit Test', 'Mid Term', 'Final', 'Practical', 'Assessment', 'Showcase',
    'Skill Trial', 'Fitness Test', 'Practice Match', 'Mid-Term Evaluation', 'Final Assessment']);
const MAX_MARKS = 1000;

type Queryable = { query: typeof query };

/** Same calendar day one year later (29 Feb → 28 Feb), in YYYY-MM-DD. */
function yearsFrom(day: string, years: number) {
    const [y, m, d] = day.split('-');
    return `${Number(y) + years}-${m}-${m === '02' && d === '29' ? '28' : d}`;
}

/** Title, type, date and subject list checks shared by create and edit. `saved` is the test being edited. */
async function checkTest(db: Queryable, tenantId: string, body: Record<string, unknown>, saved?: { testDate: string; testType: string | null }) {
    const title = v.requiredText(body.title, 'Title', { min: 2, max: 200 });
    const rawType = typeof body.testType === 'string' ? body.testType.trim() : body.testType;
    if (rawType !== undefined && rawType !== null && rawType !== '' && (typeof rawType !== 'string' || (!TEST_TYPES.has(rawType) && rawType !== saved?.testType))) {
        v.invalid(`Test type must be one of: ${[...TEST_TYPES].join(', ')}.`);
    }
    const testType = (rawType as string) || null;

    const testDate = v.date(body.testDate, 'Test date') as string;
    // The academy's local date, not the server's; an edit may keep the date it already has
    if (testDate !== saved?.testDate) {
        const today = await academyToday(db, tenantId);
        // Past dates are allowed: a test is often entered after it was held, to record its marks
        if (testDate < yearsFrom(today, -1)) v.invalid('Test date can be at most one year in the past.');
        if (testDate > yearsFrom(today, 1)) v.invalid('Test date can be at most one year ahead.');
    }

    if (!Array.isArray(body.subjects) || body.subjects.length === 0) v.invalid('Select at least one subject for the test.');
    const seen = new Set<string>();
    const subjects = (body.subjects as Array<{ subjectId?: unknown; maxMarks?: unknown }>).map(sub => {
        const subjectId = v.uuid(sub?.subjectId, 'Subject') as string;
        if (seen.has(subjectId)) v.invalid('Each subject can be added only once.');
        seen.add(subjectId);
        const maxMarks = v.num(sub?.maxMarks, 'Max marks', { min: 1, max: MAX_MARKS }) as number;
        if (Math.round(maxMarks * 100) !== maxMarks * 100) v.invalid('Max marks can have at most 2 decimal places.');
        return { subjectId, maxMarks };
    });
    return { title, testType, testDate, subjects };
}

/**
 * Tests: schedule tests for a batch across course subjects — branch-scoped
 */
export async function GET(req: NextRequest) {
    const context = await authorize(req, 'academics.read');
    if (context instanceof Response) return context;
    const hidden = refuseHiddenPage(context, req, 'tests');
    if (hidden) return hidden;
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
        const body = await req.json();
        const { title, testDate, subjects, startTime, endTime } = body;
        if (!body.batchId || !title || !testDate || !Array.isArray(subjects)) {
            return problem(context, req, 400, 'Validation Error', 'batchId, title, testDate and subjects are required.');
        }
        const batchId = v.uuid(body.batchId, 'Batch') as string;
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
        const test = await checkTest({ query }, context.tenantId, body);
        const result = await withTransaction(async tx => {
            const [{ result: created }] = await tx.query<{ result: { success: boolean; testId: string } }>(
                'SELECT academics.fn_test_schedule($1, $2, $3, $4, $5, $6, $7) AS result',
                [context.tenantId, batchId, test.title, test.testType, test.testDate, JSON.stringify(test.subjects), context.actorId]);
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
        const body = await req.json();
        const { title, testDate, subjects, startTime, endTime } = body;
        if (!body.testId || !body.batchId || !title || !testDate || !Array.isArray(subjects) || subjects.length === 0) {
            return problem(context, req, 400, 'Validation Error', 'testId, batchId, title, testDate and at least one subject are required.');
        }
        const testId = v.uuid(body.testId, 'Test') as string;
        const batchId = v.uuid(body.batchId, 'Batch') as string;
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
        const [current] = await query<{ batch_id: string; test_date: string; test_type: string | null }>(
            'SELECT batch_id, test_date::text, test_type FROM academics.tests WHERE test_id = $1 AND tenant_id = $2', [testId, context.tenantId]);
        if (current && !(await batchInScope(context, current.batch_id))) {
            return problem(context, req, 403, 'Forbidden', 'This test belongs to a batch that is not available to you.');
        }
        const test = await checkTest({ query }, context.tenantId, body, current ? { testDate: current.test_date, testType: current.test_type } : undefined);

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

            // Same rule as fn_test_schedule: every subject must belong to the (new) batch's course
            const courseSubjects = await tx.query<{ subject_id: string }>(
                `SELECT cs.subject_id FROM academics.batches b
                 JOIN academics.course_subjects cs ON cs.course_id = b.course_id
                 WHERE b.batch_id = $1 AND b.tenant_id = $2`, [batchId, context.tenantId]);
            const allowed = new Set(courseSubjects.map(s => s.subject_id));
            if (test.subjects.some(s => !allowed.has(s.subjectId))) v.invalid('Subject is not part of this batch\'s course.');

            // Marks already entered must still fit under the new maximum
            const entered = await tx.query<{ subject_id: string; name: string | null; top: string }>(
                `SELECT r.subject_id, cs.name, MAX(r.marks_obtained)::text AS top
                 FROM academics.test_results r LEFT JOIN academics.course_subjects cs ON cs.subject_id = r.subject_id
                 WHERE r.test_id = $1 AND r.tenant_id = $2 AND r.marks_obtained IS NOT NULL
                 GROUP BY r.subject_id, cs.name`, [testId, context.tenantId]);
            for (const s of test.subjects) {
                const top = entered.find(e => e.subject_id === s.subjectId);
                if (top && s.maxMarks < Number(top.top)) {
                    v.invalid(`Max marks${top.name ? ` for ${top.name}` : ''} cannot be lower than marks already entered (${Number(top.top)}).`);
                }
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
                // test_type is NOT NULL: an empty type keeps the saved one
                [batchId, test.title, test.testType ?? current?.test_type ?? 'Unit Test', test.testDate, startTime, endTime, testId, context.tenantId]
            );

            await tx.query('DELETE FROM academics.test_subjects WHERE test_id = $1', [testId]);
            for (const sub of test.subjects) {
                await tx.query(
                    'INSERT INTO academics.test_subjects (test_id, subject_id, max_marks) VALUES ($1, $2, $3)',
                    [testId, sub.subjectId, sub.maxMarks]
                );
            }
        });

        return ok(context, { success: true, testId });
    } catch (err) {
        return fail(err, context, req);
    }
}
