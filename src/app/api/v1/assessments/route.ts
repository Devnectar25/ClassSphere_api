import { refuseHiddenPage } from '@/lib/api/hidden-pages';
import { NextRequest } from 'next/server';
import { notifyGuardians } from '@/lib/notifications/service';
import { notifyAssessment, readAssessment } from '@/lib/notifications/activity';
import { callFn, query } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { requireStudentInScope, studentIdsInScope } from '@/lib/api/scope';
import { readObject, requireRecordInScope } from '@/lib/activities/scope';
import { requireKindInAcademy, requireRecordKindInAcademy } from '@/lib/activities/academy-type';

const KINDS = ['skill', 'belt-grading', 'grade-exam', 'practice', 'video', 'portfolio'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What parents are told when a record of each kind is added (QA BUG-C10: every kind used to say "New skill report"). */
const PARENT_NOTICE: Record<string, { title: string; message: string }> = {
    skill: { title: 'New skill report', message: 'A new skill assessment for your child is available.' },
    'belt-grading': { title: 'Belt grading recorded', message: 'A belt grading for your child has been recorded.' },
    'grade-exam': { title: 'Grade exam recorded', message: 'A grade exam for your child has been recorded.' },
    practice: { title: 'Practice review added', message: "Your child's instructor added a practice review." },
    video: { title: 'Video review added', message: 'A video assignment review for your child is available.' },
    portfolio: { title: 'Portfolio review added', message: "A review of your child's portfolio is available." },
};

/**
 * Assessments API — skill assessments, belt gradings, grade exams, practice logs, video reviews, portfolio.
 * GET    → ?kind=skill&studentId=
 * POST   → { kind, studentId, title, assessedOn?, scores: [{ skill, score 1–10 }], currentLevel?, targetLevel?, result?, remarks? }
 * PUT    → { assessmentId, ...same fields (kind and student stay) }
 * DELETE → ?assessmentId=
 */
export async function GET(req: NextRequest) {
    const context = await authorize(req, 'academics.read');
    if (context instanceof Response) return context;
    const hidden = refuseHiddenPage(context, req, 'assessments');
    if (hidden) return hidden;
    try {
        const kind = req.nextUrl.searchParams.get('kind');
        const studentId = req.nextUrl.searchParams.get('studentId');
        if (kind && !KINDS.includes(kind)) return problem(context, req, 400, 'Validation Error', 'Unknown assessment type.');
        if (studentId && !UUID.test(studentId)) return problem(context, req, 400, 'Validation Error', 'studentId is not a valid id.');
        await requireKindInAcademy(context, 'assessment', kind);
        const rows = await callFn<Array<{ studentId: string }>>('activities.fn_assessment_list', context.tenantId, context.branchId, kind || null, studentId || null);
        const students = await studentIdsInScope(context);
        const visible = students ? rows.filter(r => students.has(r.studentId)) : rows;
        // For the page's branch / batch filters: each student's home branch, current batches and those batches' branches
        const ids = [...new Set(visible.map(r => r.studentId))];
        const places = ids.length === 0 ? [] : await query<{ student_id: string; branch_id: string | null; batch_ids: string[]; batch_branch_ids: string[] }>(
            `SELECT s.student_id, s.branch_id,
                    COALESCE(array_agg(DISTINCT e.batch_id) FILTER (WHERE e.batch_id IS NOT NULL), '{}') AS batch_ids,
                    COALESCE(array_agg(DISTINCT b.branch_id) FILTER (WHERE b.branch_id IS NOT NULL), '{}') AS batch_branch_ids
             FROM academics.students s
             LEFT JOIN academics.enrollments e ON e.student_id = s.student_id AND e.status IN ('enrolled', 'confirmed', 'active', 'approved')
             LEFT JOIN academics.batches b ON b.batch_id = e.batch_id
             WHERE s.tenant_id = $1 AND s.student_id = ANY($2::uuid[])
             GROUP BY s.student_id, s.branch_id`, [context.tenantId, ids]);
        const placeOf = new Map(places.map(p => [p.student_id, p]));
        return ok(context, visible.map(r => {
            const p = placeOf.get(r.studentId);
            return { ...r, branchId: p?.branch_id ?? null, batchIds: p?.batch_ids ?? [], branchIds: [...new Set([p?.branch_id, ...(p?.batch_branch_ids ?? [])].filter(Boolean))] };
        }));
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function POST(req: NextRequest) {
    const context = await authorize(req, 'tests.write');
    if (context instanceof Response) return context;
    try {
        const body = await readObject(req);
        await requireKindInAcademy(context, 'assessment', body.kind);
        if (!body?.studentId) return problem(context, req, 400, 'Validation Error', 'Choose a student.');
        await requireStudentInScope(context, body.studentId);
        const result = await callFn<{ assessmentId: string }>('activities.fn_assessment_save', context.tenantId, context.actorId, { ...body, assessmentId: null });
        await notifyAssessment(context, result.assessmentId, 'completed');
        const notice = PARENT_NOTICE[String(body.kind)] ?? PARENT_NOTICE.skill;
        await notifyGuardians({
            // Skill reports have their own portal page in a sports academy; every other kind is shown under Activities
            tenantId: context.tenantId, studentIds: [String(body.studentId)], page: body.kind === 'skill' ? 'progress' : 'activities', module: 'tests',
            eventType: 'assessment.added.parent', title: notice.title,
            message: notice.message, entityType: 'assessment', entityId: result.assessmentId, createdBy: context.actorId,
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
        const body = await readObject(req);
        await requireRecordInScope(context, 'assessment', body?.assessmentId);
        await requireRecordKindInAcademy(context, 'assessment', body.assessmentId);
        const before = await readAssessment(context.tenantId, body.assessmentId);
        const saved = await callFn('activities.fn_assessment_save', context.tenantId, context.actorId, body);
        const after = await readAssessment(context.tenantId, body.assessmentId);
        // A pass/fail decided now is the result being published; anything else is an edit
        const published = after && after.result !== 'pending' && before?.result !== after.result;
        await notifyAssessment(context, body.assessmentId, published ? 'result' : 'updated', after);
        return ok(context, saved);
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function DELETE(req: NextRequest) {
    const context = await authorize(req, 'tests.write');
    if (context instanceof Response) return context;
    try {
        const id = req.nextUrl.searchParams.get('assessmentId');
        await requireRecordInScope(context, 'assessment', id);
        await requireRecordKindInAcademy(context, 'assessment', id);
        const snapshot = await readAssessment(context.tenantId, id as string);
        const deleted = await callFn('activities.fn_assessment_delete', context.tenantId, context.actorId, id);
        await notifyAssessment(context, id as string, 'deleted', snapshot);
        return ok(context, deleted);
    } catch (err) {
        return fail(err, context, req);
    }
}
