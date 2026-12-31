import { NextRequest } from 'next/server';
import { callFn, query, withTransaction } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { staffScope } from '@/lib/api/scope';
import { emitNotification } from '@/lib/notifications/service';
import * as v from '@/lib/api/validate';
import { assertProgramStartFitsBatches } from '@/lib/academics/program-dates';

const DUPLICATE_CODE = {
    courses_tenant_id_code_key: 'A course with this code already exists. Choose a different code.',
    course_subjects_course_id_name_key: 'This subject already exists in this course.',
};

/** courses.tuition_amount and course_subjects.fee_amount are NUMERIC(10,2). */
const MAX_FEE = 99_999_999.99;
const SUBJECT_NAME_MAX = 150; // course_subjects.name VARCHAR(150)
const BILLING_PERIODS = ['monthly', 'term', 'annual'];
const hasAtMost2Decimals = (n: number) => Math.abs(Math.round(n * 100) - n * 100) < 1e-6;

function money(value: unknown, label: string): number {
    const n = v.num(value, label, { min: 0, max: MAX_FEE }) as number;
    if (!hasAtMost2Decimals(n)) v.invalid(`${label} can have at most 2 decimal places.`);
    return n;
}

/** Numeric completion-policy keys with the same ranges as the course form. */
const POLICY_NUMBERS: Record<string, { label: string; min: number; max: number; integer?: boolean }> = {
    minAttendancePct: { label: 'Minimum attendance (%)', min: 1, max: 100 },
    requiredAssessments: { label: 'Required assessments', min: 0, max: 50, integer: true },
    minPassingMarks: { label: 'Minimum passing marks (%)', min: 1, max: 100 },
    requiredSessions: { label: 'Required sessions', min: 0, max: 500, integer: true },
};
const POLICY_FLAGS = ['enabled', 'requireApproval', 'checkAttendance', 'checkAssessments', 'checkMarks', 'checkSessions', 'checkDuration'];

/** Validated completion policy (only known keys are kept); undefined when the request does not change it. */
function readCompletionPolicy(raw: unknown): Record<string, number | boolean> | undefined {
    if (raw === undefined) return undefined;
    if (raw === null) return {};
    if (typeof raw !== 'object' || Array.isArray(raw)) v.invalid('Completion policy must be an object.');
    const src = raw as Record<string, unknown>;
    const policy: Record<string, number | boolean> = {};
    for (const [key, opts] of Object.entries(POLICY_NUMBERS)) {
        if (src[key] !== undefined && src[key] !== null) policy[key] = v.num(src[key], opts.label, opts) as number;
    }
    for (const key of POLICY_FLAGS) {
        if (src[key] === undefined || src[key] === null) continue;
        if (typeof src[key] !== 'boolean') v.invalid(`Completion policy setting "${key}" must be true or false.`);
        policy[key] = src[key] as boolean;
    }
    return policy;
}

/** Course fields checked before anything is written, so a bad request never leaves a half-created course. */
async function readCourseExtras(tenantId: string, body: Record<string, unknown>) {
    v.requiredText(body.title, 'Course title', { min: 2, max: 200 });
    v.requiredText(body.category, 'Category', { max: 100 });
    const durationMonths = v.num(body.durationMonths, 'Duration (months)', { min: 1, max: 120, integer: true, optional: true });
    const tuitionAmount = money(body.tuitionAmount ?? 0, 'Total course fee');
    const billingPeriod = v.text(body.billingPeriod, 'Billing period', { max: 30, optional: true })?.toLowerCase() ?? 'monthly';
    if (!BILLING_PERIODS.includes(billingPeriod)) v.invalid('Billing period must be monthly, term or annual.');
    // Refused rather than silently cut to 50 characters
    const ageGroup = v.text(body.ageGroup, 'Age group', { max: 50, optional: true });
    const completionPolicy = readCompletionPolicy(body.completionPolicy);
    const startDate = v.date(body.startDate, 'Start date', { optional: true });
    const branchId = body.branchId && body.branchId !== 'all' ? v.uuid(body.branchId, 'Branch') : null;
    if (branchId) {
        const [b] = await query(`SELECT 1 FROM tenant.branches WHERE branch_id = $1 AND tenant_id = $2`, [branchId, tenantId]);
        if (!b) v.invalid('The selected branch does not exist.');
    }
    return { durationMonths, tuitionAmount, billingPeriod, ageGroup, completionPolicy, startDate, branchId };
}

/**
 * A title is used once where it is offered: two courses of the same name cannot both reach one branch (an academy-wide
 * course reaches every branch). Branch-only courses of different branches may share a title (QA-A-14).
 */
async function checkDuplicateTitle(tenantId: string, title: string, branchId: string | null, courseId: string | null) {
    const [dup] = await query<{ title: string }>(
        `SELECT title FROM academics.courses
         WHERE tenant_id = $1 AND lower(trim(title)) = lower(trim($2))
           AND ($3::uuid IS NULL OR branch_id IS NULL OR branch_id = $3::uuid)
           AND ($4::uuid IS NULL OR course_id <> $4::uuid)
         LIMIT 1`, [tenantId, title, branchId, courseId]);
    if (dup) throw Object.assign(new Error(`A course named "${dup.title.trim()}" already exists. Choose a different title.`), { code: '23505' });
}

// academics.courses.age_group comes from migration 034 (it was added at runtime before)

/**
 * Course Catalogue & Subjects API
 * Traceability: TDD Section 10.4
 */
export async function GET(req: NextRequest) {
    const context = await authorize(req, 'academics.read');
    if (context instanceof Response) return context;
    try {
        const branchParam = req.nextUrl.searchParams.get('branchId');
        const effectiveBranch = context.restrictedBranchId ?? ((branchParam && branchParam !== 'all' && branchParam !== 'academy_wide') ? branchParam : null);

        const courses = await callFn<Array<{ courseId: string; branchId: string | null; batchCount: number; studentCount: number; ageGroup?: string | null }>>('academics.fn_course_list', context.tenantId);
        const ageRows = await query<{ course_id: string; age_group: string | null }>(
            'SELECT course_id, age_group FROM academics.courses WHERE tenant_id = $1 AND age_group IS NOT NULL',
            [context.tenantId]
        );
        const ageMap = new Map(ageRows.map(r => [r.course_id, r.age_group]));
        const coursesWithAge = courses.map(c => ({ ...c, ageGroup: ageMap.get(c.courseId) ?? c.ageGroup ?? null }));

        const scope = await staffScope(context);
        const branch = effectiveBranch;
        if (!scope && !branch && branchParam !== 'academy_wide') return ok(context, coursesWithAge);

        // Counted within the user's own branch and batches
        const counts = new Map((await query<{ course_id: string; batches: number; students: number }>(
            `SELECT b.course_id, COUNT(DISTINCT b.batch_id)::int AS batches, COUNT(DISTINCT e.student_id)::int AS students
             FROM academics.batches b LEFT JOIN academics.enrollments e ON e.batch_id = b.batch_id AND e.status IN ('enrolled', 'confirmed', 'active', 'approved')
             WHERE b.tenant_id = $1 AND ($2::uuid IS NULL OR b.branch_id = $2::uuid) AND ($3::uuid[] IS NULL OR b.batch_id = ANY($3::uuid[]))
             GROUP BY b.course_id`, [context.tenantId, branch, scope?.batchIds ?? null])).map(r => [r.course_id, r]));
        return ok(context, coursesWithAge
            .filter(c => {
                if (branchParam === 'academy_wide') return !c.branchId;
                return (scope ? scope.courseIds.includes(c.courseId) : !c.branchId || c.branchId === branch || counts.has(c.courseId));
            })
            .map(c => ({ ...c, batchCount: counts.get(c.courseId)?.batches ?? 0, studentCount: counts.get(c.courseId)?.students ?? 0 })));
    } catch (err) {
        return fail(err, context, req);
    }
}

interface ParsedSubjectInput {
    name: string;
    feeAmount: number;
    hasExplicitFee: boolean;
}

function parseAndValidateSubjects(
    rawSubjects: unknown,
    totalCourseFee: number,
    requireAllocationMatch: boolean
): { subjects: ParsedSubjectInput[] } | { error: string } {
    if (!Array.isArray(rawSubjects)) return { subjects: [] };
    const seen = new Set<string>();
    const subjects: ParsedSubjectInput[] = [];

    for (const item of rawSubjects) {
        let name = '';
        let feeAmount = 0;
        let hasExplicitFee = false;

        if (typeof item === 'string') {
            name = item.trim();
        } else if (item && typeof item === 'object' && !Array.isArray(item)) {
            const obj = item as Record<string, unknown>;
            if (obj.name !== undefined && obj.name !== null && typeof obj.name !== 'string') {
                return { error: 'Each subject name must be text.' };
            }
            name = String(obj.name ?? '').trim();
            if (obj.feeAmount !== undefined || obj.fee_amount !== undefined) {
                hasExplicitFee = true;
                const rawFee = obj.feeAmount ?? obj.fee_amount ?? 0;
                // Number(true) or Number([5]) would pass as a fee
                feeAmount = typeof rawFee === 'number' || typeof rawFee === 'string' ? Number(rawFee === '' ? 0 : rawFee) : NaN;
            }
        } else {
            return { error: 'Each subject must be a name or an object with a name and fee.' };
        }
        if (!name) continue; // blank rows are skipped, never saved as an empty subject
        if (name.length > SUBJECT_NAME_MAX) {
            return { error: `Subject name '${name.slice(0, 30)}…' must be ${SUBJECT_NAME_MAX} characters or fewer.` };
        }
        const key = name.toLowerCase();
        if (seen.has(key)) {
            return { error: `Duplicate subject '${name}' is not allowed within the same course.` };
        }
        seen.add(key);

        if (!Number.isFinite(feeAmount)) {
            return { error: `Subject fee for '${name}' must be a number.` };
        }
        if (feeAmount < 0) {
            return { error: `Subject fee for '${name}' cannot be negative.` };
        }
        if (feeAmount > MAX_FEE || !hasAtMost2Decimals(feeAmount)) {
            return { error: `Subject fee for '${name}' must be at most 99,999,999.99 with no more than 2 decimal places.` };
        }
        subjects.push({ name, feeAmount: Math.round(feeAmount * 100) / 100, hasExplicitFee });
    }

    const anyExplicit = subjects.some(s => s.hasExplicitFee);
    if (subjects.length > 0 && requireAllocationMatch && (anyExplicit || subjects.some(s => s.feeAmount > 0))) {
        const allocated = Math.round(subjects.reduce((acc, s) => acc + s.feeAmount, 0) * 100) / 100;
        const total = Math.round(totalCourseFee * 100) / 100;
        if (allocated !== total) {
            return { error: `Sum of subject fees (${allocated}) must equal total course fee (${total}).` };
        }
    }
    return { subjects };
}

/** Creates a course with its subjects. */
export async function POST(req: NextRequest) {
    const context = await authorize(req, 'courses.write');
    if (context instanceof Response) return context;
    try {
        const body = await req.json();
        const { title, code, category, level, description, subjects, isActive } = body;
        // typeof checks first: a number or object here would otherwise throw on .trim() (500)
        if (typeof title !== 'string' || typeof code !== 'string' || typeof category !== 'string' || !title.trim() || !code.trim() || !category.trim()) {
            return problem(context, req, 400, 'Validation Error', 'Course title, code and category are required.');
        }
        const { durationMonths, tuitionAmount, billingPeriod, ageGroup: safeAgeGroup, completionPolicy, startDate: safeStartDate, branchId } = await readCourseExtras(context.tenantId, body);

        const cleanCode = String(code).trim().toUpperCase();
        if (cleanCode.length < 1 || cleanCode.length > 30) {
            return problem(context, req, 400, 'Validation Error', 'Course code must be between 1 and 30 characters.');
        }
        if (!/^[A-Z0-9_\-\.\/]+$/.test(cleanCode)) {
            return problem(context, req, 400, 'Validation Error', 'Course code can only contain letters, numbers, hyphens, underscores, dots, and slashes.');
        }

        const cleanLevel = level !== undefined && level !== null && String(level).trim() ? String(level).trim() : null;
        if (cleanLevel && cleanLevel.length > 50) {
            return problem(context, req, 400, 'Validation Error', 'Course level cannot exceed 50 characters.');
        }
        if (cleanLevel && !/^[a-zA-Z0-9\s\-–—\(\)\.\/\&,]+$/.test(cleanLevel)) {
            return problem(context, req, 400, 'Validation Error', 'Course level contains invalid characters.');
        }

        const numericTuition = tuitionAmount;

        const parsed = parseAndValidateSubjects(subjects, numericTuition, isActive !== false);
        if ('error' in parsed) {
            return problem(context, req, 400, 'Validation Error', parsed.error);
        }
        const subjectList = parsed.subjects.map(s => s.name);
        if (subjectList.length === 0) {
            return problem(context, req, 400, 'Validation Error', 'Add at least one subject to the course.');
        }
        const safeBranchId = context.restrictedBranchId || branchId;
        await checkDuplicateTitle(context.tenantId, title, safeBranchId, null);
        // One transaction: the course, its branch/dates and subject fees are saved together or not at all
        const result = await withTransaction(async tx => {
            const [row] = await tx.query<{ result: { courseId?: string; course_id?: string } }>(
                'SELECT academics.fn_course_create($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) AS result',
                [context.tenantId, title.trim(), cleanCode, category.trim(), cleanLevel, durationMonths,
                    numericTuition, billingPeriod, description || null, subjectList, context.actorId]);
            const courseId = row?.result?.courseId ?? row?.result?.course_id;
            if (courseId) {
                await tx.query(
                    'UPDATE academics.courses SET is_active = COALESCE($1, is_active), branch_id = $2, start_date = $3, age_group = $4, completion_policy = CASE WHEN $5::boolean THEN $6::jsonb ELSE completion_policy END WHERE course_id = $7 AND tenant_id = $8',
                    [typeof isActive === 'boolean' ? isActive : null, safeBranchId, safeStartDate, safeAgeGroup, completionPolicy !== undefined, JSON.stringify(completionPolicy ?? {}), courseId, context.tenantId]
                );
                for (const sub of parsed.subjects) {
                    await tx.query(
                        `UPDATE academics.course_subjects SET fee_amount = $1 WHERE course_id = $2 AND tenant_id = $3 AND lower(name) = lower($4)`,
                        [sub.feeAmount, courseId, context.tenantId, sub.name]
                    );
                }
            }
            return { courseId: courseId as string };
        });

        await emitNotification({
            tenantId: context.tenantId,
            branchId: safeBranchId,
            courseId: result?.courseId,
            module: 'courses',
            eventType: 'course.created',
            title: 'New Course Created',
            message: `Course "${title.trim()}" (${cleanCode}) has been added.`,
            priority: 'normal',
            entityType: 'course',
            entityId: result?.courseId,
            link: '/dashboard/courses',
            createdBy: context.actorId,
        });

        return ok(context, result, 201);
    } catch (err) {
        const dup = v.conflictMessage(err, DUPLICATE_CODE);
        if (dup) return problem(context, req, 409, 'Conflict', dup);
        return fail(err, context, req);
    }
}

/** Updates course or adds a subject to an existing course. */
export async function PUT(req: NextRequest) {
    const context = await authorize(req, 'courses.write');
    if (context instanceof Response) return context;
    try {
        const body = await req.json();
        const courseId = v.uuid(body.courseId, 'Course ID') as string;

        // Backward compatibility: subject-only addition (a blank or non-text subject is refused, never inserted)
        if ('subject' in body && !body.title) {
            const subjectName = v.requiredText(body.subject, 'Subject name', { min: 1, max: SUBJECT_NAME_MAX });
            const [course] = await query(`SELECT 1 FROM academics.courses WHERE course_id = $1 AND tenant_id = $2`, [courseId, context.tenantId]);
            if (!course) return problem(context, req, 404, 'Not Found', 'Course not found.');
            // The table's UNIQUE (course_id, name) is case-sensitive: "Maths" and "maths" would both be stored
            const [dup] = await query(
                `SELECT 1 FROM academics.course_subjects WHERE course_id = $1 AND tenant_id = $2 AND LOWER(TRIM(name)) = LOWER($3) LIMIT 1`,
                [courseId, context.tenantId, subjectName]);
            if (dup) return problem(context, req, 409, 'Conflict', `Subject "${subjectName}" already exists in this course.`);
            return ok(context, await callFn('academics.fn_course_subject_add', context.tenantId, courseId, subjectName, context.actorId), 200);
        }

        // Full course update
        const { title, code, category, level, ageGroup, description, isActive, subjects, branchId, startDate } = body;
        // typeof checks first: a number or object here would otherwise throw on .trim() (500)
        if (typeof title !== 'string' || typeof code !== 'string' || typeof category !== 'string' || !title.trim() || !code.trim() || !category.trim()) {
            return problem(context, req, 400, 'Validation Error', 'Course title, code and category are required.');
        }
        const { durationMonths, tuitionAmount, billingPeriod, ageGroup: cleanAgeGroup, completionPolicy, startDate: checkedStart } = await readCourseExtras(context.tenantId, body);
        // Its batches cannot start before the program: a later program start date is refused while one does (owner request 2026-12-28)
        if (startDate !== undefined) await assertProgramStartFitsBatches(context.tenantId, courseId, (checkedStart as string | null) ?? null);

        const cleanCode = String(code).trim().toUpperCase();
        if (cleanCode.length < 1 || cleanCode.length > 30) {
            return problem(context, req, 400, 'Validation Error', 'Course code must be between 1 and 30 characters.');
        }
        if (!/^[A-Z0-9_\-\.\/]+$/.test(cleanCode)) {
            return problem(context, req, 400, 'Validation Error', 'Course code can only contain letters, numbers, hyphens, underscores, dots, and slashes.');
        }

        const cleanLevel = level !== undefined && level !== null && String(level).trim() ? String(level).trim() : null;
        if (cleanLevel && cleanLevel.length > 50) {
            return problem(context, req, 400, 'Validation Error', 'Course level cannot exceed 50 characters.');
        }
        if (cleanLevel && !/^[a-zA-Z0-9\s\-–—\(\)\.\/\&,]+$/.test(cleanLevel)) {
            return problem(context, req, 400, 'Validation Error', 'Course level contains invalid characters.');
        }

        const numericTuition = tuitionAmount;

        let subjectList: string[] | null = null;
        let parsedSubjects: ParsedSubjectInput[] = [];
        if (Array.isArray(subjects)) {
            const parsed = parseAndValidateSubjects(subjects, numericTuition, isActive !== false);
            if ('error' in parsed) {
                return problem(context, req, 400, 'Validation Error', parsed.error);
            }
            parsedSubjects = parsed.subjects;
            subjectList = parsedSubjects.map(s => s.name);

            // Prevent removing a subject that already has student enrollments
            const lockedRows = await query<{ name: string }>(
                `SELECT DISTINCT cs.name
                 FROM academics.course_subjects cs
                 JOIN academics.enrollment_subjects es ON es.subject_id = cs.subject_id
                 WHERE cs.course_id = $1 AND cs.tenant_id = $2
                   AND lower(cs.name) <> ALL($3::text[])`,
                [courseId, context.tenantId, subjectList.map(s => s.toLowerCase())]
            );
            if (lockedRows.length > 0) {
                return problem(context, req, 400, 'Validation Error', `Cannot remove subject '${lockedRows[0].name}' because students have already enrolled in it.`);
            }
        }

        // A new title (or a new branch) must not repeat another course's title there; an old duplicate may stay (QA-A-14)
        {
            const [saved] = await query<{ title: string; branch_id: string | null }>(`SELECT title, branch_id FROM academics.courses WHERE course_id = $1 AND tenant_id = $2`, [courseId, context.tenantId]);
            const nextBranch = branchId === undefined ? (saved?.branch_id ?? null)
                : (context.restrictedBranchId || (branchId && branchId !== 'all' ? v.uuid(branchId, 'Branch') as string : null));
            if (saved && (saved.title.trim().toLowerCase() !== title.trim().toLowerCase() || nextBranch !== saved.branch_id)) {
                await checkDuplicateTitle(context.tenantId, title, nextBranch, courseId);
            }
        }

        const previousSubjects = await query<{ subject_id: string; name: string; fee_amount: string }>(
            `SELECT subject_id, name, fee_amount::text FROM academics.course_subjects WHERE course_id = $1 AND tenant_id = $2`,
            [courseId, context.tenantId]
        );

        // Left out of the request, the status stays as saved (QA BUG-A-13: a draft course became active)
        const [savedStatus] = typeof isActive === 'boolean' ? [] : await query<{ is_active: boolean }>(`SELECT is_active FROM academics.courses WHERE course_id = $1 AND tenant_id = $2`, [courseId, context.tenantId]);
        const result = await callFn('academics.fn_course_update',
            context.tenantId, courseId, title.trim(), cleanCode, category.trim(), cleanLevel,
            durationMonths ? Number(durationMonths) : null,
            numericTuition, billingPeriod, description || null,
            typeof isActive === 'boolean' ? isActive : (savedStatus?.is_active ?? true), subjectList, context.actorId
        );

        if (parsedSubjects.length > 0) {
            for (let idx = 0; idx < parsedSubjects.length; idx++) {
                const sub = parsedSubjects[idx];
                await query(
                    `UPDATE academics.course_subjects SET fee_amount = $1, sort_order = $2 WHERE course_id = $3 AND tenant_id = $4 AND lower(name) = lower($5)`,
                    [sub.feeAmount, idx + 1, courseId, context.tenantId, sub.name]
                );
            }
            const prevMap = new Map(previousSubjects.map(p => [p.name.toLowerCase(), Number(p.fee_amount)]));
            const feeChanged = parsedSubjects.some(s => prevMap.get(s.name.toLowerCase()) !== s.feeAmount);
            if (feeChanged) {
                await query(
                    `INSERT INTO audit.compliance_logs (tenant_id, actor_id, action, entity_type, entity_id, correlation_id, details)
                     VALUES ($1, $2, 'course.subject_fees_updated', 'course', $3, $4, $5::jsonb)`,
                    [
                        context.tenantId,
                        context.actorId,
                        courseId,
                        context.correlationId,
                        JSON.stringify({
                            previous: previousSubjects.map(p => ({ name: p.name, feeAmount: Number(p.fee_amount) })),
                            updated: parsedSubjects.map(s => ({ name: s.name, feeAmount: s.feeAmount })),
                        }),
                    ]
                );
            }
        }

        if (branchId !== undefined || startDate !== undefined || completionPolicy !== undefined || ageGroup !== undefined) {
            if (context.restrictedBranchId && branchId && branchId !== 'all' && branchId !== context.restrictedBranchId) {
                return problem(context, req, 403, 'Forbidden', 'Cannot move course to another branch.');
            }
            const safeBranchId = context.restrictedBranchId || (branchId && branchId !== 'all' ? String(branchId).trim() : null);
            const safeStartDate = startDate && String(startDate).trim() ? String(startDate).trim() : null;
            const safeAgeGroup = cleanAgeGroup;
            await query(
                `UPDATE academics.courses 
                 SET branch_id = CASE WHEN $1::boolean THEN $2::uuid ELSE branch_id END,
                     start_date = CASE WHEN $3::boolean THEN $4::date ELSE start_date END,
                     age_group = CASE WHEN $5::boolean THEN $6::varchar ELSE age_group END,
                     completion_policy = CASE WHEN $7::boolean THEN $8::jsonb ELSE completion_policy END
                 WHERE course_id = $9 AND tenant_id = $10`,
                [
                    branchId !== undefined, safeBranchId,
                    startDate !== undefined, safeStartDate,
                    ageGroup !== undefined, safeAgeGroup,
                    completionPolicy !== undefined, JSON.stringify(completionPolicy ?? {}),
                    courseId, context.tenantId
                ]
            );
        }

        await emitNotification({
            tenantId: context.tenantId,
            branchId: context.restrictedBranchId || (branchId && branchId !== 'all' ? String(branchId).trim() : null),
            courseId,
            module: 'courses',
            eventType: 'course.updated',
            title: 'Course Updated',
            message: `Course "${title.trim()}" (${cleanCode}) has been updated.`,
            priority: 'low',
            entityType: 'course',
            entityId: courseId,
            link: '/dashboard/courses',
            createdBy: context.actorId,
        });

        return ok(context, result, 200);
    } catch (err) {
        const dup = v.conflictMessage(err, DUPLICATE_CODE);
        if (dup) return problem(context, req, 409, 'Conflict', dup);
        return fail(err, context, req);
    }
}

export const PATCH = PUT;

/** Deletes a course (active or draft) if it has no assigned batches. */
export async function DELETE(req: NextRequest) {
    const context = await authorize(req, 'courses.write');
    if (context instanceof Response) return context;
    try {
        const searchParams = req.nextUrl.searchParams;
        let courseId = searchParams.get('courseId');
        if (!courseId) {
            const body = await req.json().catch(() => ({}));
            courseId = body?.courseId;
        }

        if (!courseId) {
            return problem(context, req, 400, 'Validation Error', 'courseId is required.');
        }

        // Check if course exists in tenant
        const courses = await query<{ course_id: string; title: string; code: string; branch_id: string | null }>(
            'SELECT course_id, title, code, branch_id FROM academics.courses WHERE course_id = $1 AND tenant_id = $2',
            [courseId, context.tenantId]
        );
        if (courses.length === 0) {
            return problem(context, req, 404, 'Not Found', 'Course not found.');
        }

        // Check if any batches reference this course
        const batchCheck = await query<{ count: string }>(
            'SELECT count(*)::text as count FROM academics.batches WHERE course_id = $1 AND tenant_id = $2',
            [courseId, context.tenantId]
        );
        const batchCount = parseInt(batchCheck[0]?.count || '0', 10);
        if (batchCount > 0) {
            return problem(
                context,
                req,
                400,
                'Course Has Associated Batches',
                `Cannot delete course '${courses[0].title}' because it has ${batchCount} active batch(es) assigned. Please delete or reassign the batches first, or set this course status to Draft.`
            );
        }

        // Unlink any fee plans
        await query(
            'UPDATE billing.fee_plans SET course_id = NULL WHERE course_id = $1 AND tenant_id = $2',
            [courseId, context.tenantId]
        );

        // Delete course subjects
        await query(
            'DELETE FROM academics.course_subjects WHERE course_id = $1 AND tenant_id = $2',
            [courseId, context.tenantId]
        );

        // Delete course
        await query(
            'DELETE FROM academics.courses WHERE course_id = $1 AND tenant_id = $2',
            [courseId, context.tenantId]
        );

        // Audit log
        await query(
            `INSERT INTO audit.compliance_logs (tenant_id, actor_id, action, entity_type, entity_id, correlation_id, details)
             VALUES ($1, $2, 'course.deleted', 'course', $3, gen_random_uuid()::text, $4::jsonb)`,
            [
                context.tenantId,
                context.actorId,
                courseId,
                JSON.stringify({ courseId, title: courses[0].title, code: courses[0].code })
            ]
        );
        await emitNotification({
            tenantId: context.tenantId, branchId: courses[0].branch_id, module: 'courses', eventType: 'course.deleted',
            title: 'Program deleted', message: `"${courses[0].title}" (${courses[0].code}) has been deleted.`,
            priority: 'normal', entityType: 'course', link: '/dashboard/courses', createdBy: context.actorId,
        });

        return ok(context, { success: true, courseId, deletedTitle: courses[0].title }, 200);
    } catch (err) {
        return fail(err, context, req);
    }
}
