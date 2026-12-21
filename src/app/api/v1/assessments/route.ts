import { NextRequest } from 'next/server';
import { notifyGuardians } from '@/lib/notifications/service';
import { callFn } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { requireStudentInScope, studentIdsInScope } from '@/lib/api/scope';
import { requireRecordInScope } from '@/lib/activities/scope';

const KINDS = ['skill', 'belt-grading', 'grade-exam', 'practice', 'video', 'portfolio'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
    try {
        const kind = req.nextUrl.searchParams.get('kind');
        const studentId = req.nextUrl.searchParams.get('studentId');
        if (kind && !KINDS.includes(kind)) return problem(context, req, 400, 'Validation Error', 'Unknown assessment type.');
        if (studentId && !UUID.test(studentId)) return problem(context, req, 400, 'Validation Error', 'studentId is not a valid id.');
        const rows = await callFn<Array<{ studentId: string }>>('activities.fn_assessment_list', context.tenantId, context.branchId, kind || null, studentId || null);
        const students = await studentIdsInScope(context);
        return ok(context, students ? rows.filter(r => students.has(r.studentId)) : rows);
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function POST(req: NextRequest) {
    const context = await authorize(req, 'tests.write');
    if (context instanceof Response) return context;
    try {
        const body = await req.json();
        if (!body?.studentId) return problem(context, req, 400, 'Validation Error', 'Choose a student.');
        await requireStudentInScope(context, body.studentId);
        const result = await callFn('activities.fn_assessment_save', context.tenantId, context.actorId, { ...body, assessmentId: null });
        await notifyGuardians({
            tenantId: context.tenantId, studentIds: [String(body.studentId)], page: 'activities', module: 'tests',
            eventType: 'assessment.added.parent', title: 'New skill report',
            message: 'A new skill assessment for your child is available.', entityType: 'assessment', createdBy: context.actorId,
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
        await requireRecordInScope(context, 'assessment', body?.assessmentId);
        return ok(context, await callFn('activities.fn_assessment_save', context.tenantId, context.actorId, body));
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
        return ok(context, await callFn('activities.fn_assessment_delete', context.tenantId, context.actorId, id));
    } catch (err) {
        return fail(err, context, req);
    }
}
