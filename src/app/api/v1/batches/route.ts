import { NextRequest } from 'next/server';
import { callFn, query, withTransaction } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { batchInScope, staffScope } from '@/lib/api/scope';
import { billingError as ruleError, writeAudit } from '@/lib/billing/credit-ledger';
import { emitNotification } from '@/lib/notifications/service';
import { batchLabels } from '@/lib/notifications/activity';
import * as v from '@/lib/api/validate';
import { assertInstructorFitsBatch, assertInstructorFree, eligibleInstructors, instructorWord, setBatchInstructor } from '@/lib/academics/instructor-assignment';
import { can } from '@/lib/auth';
import { assertBatchStartsWithProgram } from '@/lib/academics/program-dates';
import { academyToday } from '@/lib/billing/course-period';
import { notifyParentsOfBatchChange, timetableKey, type BatchSchedule } from '@/lib/academics/batch-notices';

const MAX_CAPACITY = 1000;

/** Weekly sessions as the stored functions expect them; times are checked here so bad input gets a clear 400. */
function readSchedules(schedules: unknown[]) {
    const seen = new Map<string, number>();
    const read = schedules.map((raw, i) => {
        const item = (raw ?? {}) as Record<string, unknown>;
        const n = i + 1;
        const weekday = v.num(item.weekday, `Session ${n} day`, { min: 1, max: 7, integer: true }) as number;
        const startTime = v.time(item.startTime, `Session ${n} start time`);
        const endTime = v.time(item.endTime, `Session ${n} end time`);
        if (endTime <= startTime) v.invalid(`Session ${n} must end after it starts.`);
        // Two rows for the same day and start time would be the same session twice
        const slot = `${weekday}-${startTime.slice(0, 5)}`;
        if (seen.has(slot)) v.invalid(`Sessions ${seen.get(slot)} and ${n} are on the same day at the same start time.`);
        seen.set(slot, n);
        const sessionType = v.text(item.sessionType, `Session ${n} type`, { max: 50, optional: true });
        return { ...item, weekday, startTime, endTime, sessionType };
    });
    // Two sessions of one batch on the same day cannot overlap (QA-A-05)
    read.forEach((a, i) => read.forEach((b, j) => {
        if (j > i && a.weekday === b.weekday && a.startTime < b.endTime && b.startTime < a.endTime) {
            v.invalid(`Sessions ${i + 1} and ${j + 1} overlap on the same day.`);
        }
    }));
    return read;
}

/** A batch name is unique within its course and branch. */
async function checkDuplicateName(tenantId: string, courseId: string, branchId: string | null, name: string, batchId: string | null) {
    const [dup] = await query(
        `SELECT 1 FROM academics.batches WHERE tenant_id = $1 AND course_id = $2 AND branch_id IS NOT DISTINCT FROM $3::uuid
           AND LOWER(TRIM(name)) = LOWER($4) AND ($5::uuid IS NULL OR batch_id <> $5::uuid) LIMIT 1`,
        [tenantId, courseId, branchId, name, batchId]);
    if (dup) throw Object.assign(new Error(`A batch named "${name}" already exists for this course and branch.`), { code: '23505' });
}

/**
 * Two open batches of a branch cannot use the same room / ground at overlapping weekly times (QA S-007).
 */
async function checkRoomClash(tenantId: string, branchId: string | null, room: unknown, schedules: Array<{ weekday: number; startTime: string; endTime: string }>, batchId: string | null) {
    const name = typeof room === 'string' ? room.trim() : '';
    if (!name || schedules.length === 0) return;
    for (const s of schedules) {
        const [clash] = await query<{ name: string }>(
            `SELECT b.name FROM academics.batches b JOIN academics.batch_schedules bs ON bs.batch_id = b.batch_id
             WHERE b.tenant_id = $1 AND b.branch_id IS NOT DISTINCT FROM $2::uuid AND lower(trim(b.room)) = lower($3)
               AND b.status NOT IN ('completed', 'cancelled', 'inactive') AND ($4::uuid IS NULL OR b.batch_id <> $4::uuid)
               AND bs.weekday = $5 AND bs.start_time < $7::time AND bs.end_time > $6::time LIMIT 1`,
            [tenantId, branchId, name, batchId, s.weekday, s.startTime, s.endTime]);
        if (clash) throw Object.assign(new Error(`${name} is already used by "${clash.name}" at that time.`), { code: '23505' });
    }
}

/** A course of one branch has its batches in that branch; an academy-wide course may have them anywhere. */
async function checkBranch(tenantId: string, courseId: string, branchId: string) {
    const [course] = await query<{ title: string; branch_id: string | null; branch_name: string | null }>(
        `SELECT c.title, c.branch_id, b.name AS branch_name FROM academics.courses c LEFT JOIN tenant.branches b ON b.branch_id = c.branch_id
         WHERE c.tenant_id = $1 AND c.course_id = $2`, [tenantId, courseId]);
    if (course?.branch_id && course.branch_id !== branchId) throw ruleError('invalid', `${course.title.trim()} is a course of ${course.branch_name}. Its batches must be in that branch.`);
    const [branch] = await query(`SELECT 1 FROM tenant.branches WHERE tenant_id = $1 AND branch_id = $2`, [tenantId, branchId]);
    if (!branch) throw ruleError('invalid', 'Branch not found.');
}

/**
 * Batches and Academic Scheduling API — branch-scoped
 */
export async function GET(req: NextRequest) {
    const context = await authorize(req, 'academics.read');
    if (context instanceof Response) return context;
    try {
        const params = req.nextUrl.searchParams;
        // Instructors who may teach one batch (branch + eligible courses), for the "Assign Instructor" action
        if (params.get('action') === 'eligible-instructors') {
            if (!context.isPlatformAdmin && !can(context.actorRole, 'courses.write')) {
                return problem(context, req, 403, 'Forbidden', 'Your role does not allow assigning instructors.');
            }
            const batchId = v.uuid(params.get('batchId'), 'Batch') as string;
            if (!(await batchInScope(context, batchId))) return problem(context, req, 404, 'Not Found', 'Batch not found.');
            return ok(context, await eligibleInstructors(context.tenantId, batchId));
        }
        const branchParam = params.get('branchId');
        const effectiveBranch = context.restrictedBranchId ?? (branchParam === 'all' ? null : (branchParam || context.branchId));
        const batches = await callFn<Array<{ batchId: string; instructorUserId?: string | null }>>('academics.fn_batch_list', context.tenantId, effectiveBranch);
        const scope = await staffScope(context);
        const filter = params.get('instructor'); // assigned | unassigned
        const visible = (scope ? batches.filter(b => scope.batchIds.includes(b.batchId)) : batches)
            .map(b => ({ ...b, instructorStatus: b.instructorUserId ? 'assigned' : 'unassigned' }))
            .filter(b => !filter || filter === 'all' || b.instructorStatus === filter);
        return ok(context, visible);
    } catch (err) {
        return fail(err, context, req);
    }
}

/** Creates a new batch with its weekly schedule. */
export async function POST(req: NextRequest) {
    const context = await authorize(req, 'courses.write');
    if (context instanceof Response) return context;
    try {
        const { name, courseId: rawCourseId, branchId, instructorUserId, room, capacity, status, startDate, endDate, schedules } = await req.json();
        if (typeof name !== 'string' || !name.trim() || !rawCourseId) {
            return problem(context, req, 400, 'Validation Error', 'Batch name and course are required.');
        }
        // A malformed id would otherwise reach PostgreSQL as an invalid uuid
        const courseId = v.uuid(rawCourseId, 'Course') as string;
        const cleanName = v.requiredText(name, 'Batch name', { min: 2, max: 150 });
        const cleanCapacity = v.num(capacity, 'Capacity', { min: 1, max: MAX_CAPACITY, integer: true, optional: true }) ?? 25;
        const cleanStart = v.date(startDate, 'Start date', { optional: true });
        const cleanEnd = v.date(endDate, 'End date', { optional: true });
        if (cleanStart && cleanEnd && cleanEnd < cleanStart) v.invalid('End date cannot be before the start date.');
        v.text(room, 'Classroom', { max: 100, optional: true });
        if (schedules !== undefined && !Array.isArray(schedules)) {
            return problem(context, req, 400, 'Validation Error', 'schedules must be an array.');
        }
        // Only an account of one branch is limited to it; a selected branch view is just the default
        if (context.restrictedBranchId && branchId && context.restrictedBranchId !== branchId) {
            return problem(context, req, 403, 'Forbidden', 'Cannot create a batch for another branch.');
        }
        const [course] = await query<{ branch_id: string | null }>(`SELECT branch_id FROM academics.courses WHERE tenant_id = $1 AND course_id = $2`, [context.tenantId, courseId]);
        // A batch cannot start before its program has started (owner request 2026-12-28)
        await assertBatchStartsWithProgram(context.tenantId, courseId, cleanStart, await academyToday({ query }, context.tenantId));
        const effectiveBranchId = context.restrictedBranchId || branchId || course?.branch_id || context.branchId || null;
        if (effectiveBranchId) await checkBranch(context.tenantId, courseId, effectiveBranchId);
        // The instructor is optional: a batch without one is saved as "Unassigned" and can get one later
        const instructorId = instructorUserId ? String(instructorUserId) : null;
        if (instructorId) await assertInstructorFitsBatch({ query }, context.tenantId, instructorId, { name: cleanName, course_id: courseId, branch_id: effectiveBranchId });
        await checkDuplicateName(context.tenantId, courseId, effectiveBranchId, cleanName, null);
        await checkRoomClash(context.tenantId, effectiveBranchId, room, Array.isArray(schedules) ? readSchedules(schedules) : [], null);
        if (instructorId) {
            await assertInstructorFree({ query }, context.tenantId, instructorId, Array.isArray(schedules) ? readSchedules(schedules) : [], null,
                { startDate: cleanStart || null, endDate: cleanEnd || null });
        }
        const result = await callFn<{ batchId?: string }>('academics.fn_batch_create',
            context.tenantId,
            name.trim(),
            courseId,
            effectiveBranchId,
            null,
            room || null,
            cleanCapacity,
            status || 'active',
            cleanStart || new Date().toISOString().split('T')[0],
            cleanEnd,
            JSON.stringify(Array.isArray(schedules) ? readSchedules(schedules) : []),
            context.actorId
        );
        // Linked through the shared helper, so the instructor's access and the batch always agree
        if (instructorId && result?.batchId) await setBatchInstructor(context.tenantId, result.batchId, instructorId, context.actorId);
        const created = await batchLabels(context.tenantId, result?.batchId);
        await emitNotification({
            tenantId: context.tenantId,
            branchId: effectiveBranchId,
            courseId,
            batchId: result?.batchId ?? null,
            instructorUserId: instructorUserId || null,
            module: 'batches',
            eventType: 'batch.created',
            title: 'New batch added',
            message: created?.programName
                ? `A new batch "${name.trim()}" has been added to the program "${created.programName}".${created.coachName ? ` ${await instructorWord(context.tenantId)}: ${created.coachName}.` : ''}`
                : `A new batch "${name.trim()}" has been added.`,
            priority: 'normal',
            entityType: 'batch',
            entityId: result?.batchId ?? null,
            link: result?.batchId ? `/dashboard/batches?focus=${result.batchId}` : '/dashboard/batches',
            createdBy: context.actorId,
        });
        return ok(context, result, 201);
    } catch (err) {
        return fail(err, context, req);
    }
}

/** Updates a batch's details and (when an array is sent) replaces its weekly schedule. */
export async function PUT(req: NextRequest) {
    const context = await authorize(req, 'courses.write');
    if (context instanceof Response) return context;
    try {
        const body = await req.json();
        const { batchId, branchId, name, instructorUserId, room, capacity, status, startDate, endDate, schedules } = body;
        if (!batchId || !name?.trim()) {
            return problem(context, req, 400, 'Validation Error', 'Batch ID and Batch name are required.');
        }
        if (schedules !== undefined && schedules !== null && !Array.isArray(schedules)) {
            return problem(context, req, 400, 'Validation Error', 'schedules must be an array.');
        }
        // Branch-scoped users may only edit batches of their own branch (from main)
        if (!(await batchInScope(context, batchId))) {
            return problem(context, req, 403, 'Forbidden', 'This batch belongs to another branch.');
        }

        const [current] = await query<{ branch_id: string | null; course_id: string; capacity: number; start_date: string | null; end_date: string | null; status: string; instructor_user_id: string | null; room: string | null }>(
            `SELECT branch_id, course_id, capacity, start_date::text, end_date::text, status, instructor_user_id, room FROM academics.batches WHERE tenant_id = $1 AND batch_id = $2`, [context.tenantId, batchId]);
        if (!current) return problem(context, req, 404, 'Not Found', 'Batch not found.');
        // The timetable before this edit, so parents are told only about a real change (QA DQ-2)
        const timetableBefore = timetableKey(await query<BatchSchedule>(
            `SELECT weekday, to_char(start_time, 'HH24:MI') AS "startTime", to_char(end_time, 'HH24:MI') AS "endTime" FROM academics.batch_schedules WHERE tenant_id = $1 AND batch_id = $2`,
            [context.tenantId, batchId]), current.room);
        // Fields left out of the request keep their saved values (a partial update must not reset capacity or wipe the timetable)
        const courseId = body.courseId ? v.uuid(body.courseId, 'Course') as string : current.course_id;
        const cleanName = v.requiredText(name, 'Batch name', { min: 2, max: 150 });
        const cleanCapacity = v.num(capacity, 'Capacity', { min: 1, max: MAX_CAPACITY, integer: true, optional: true }) ?? current.capacity;
        const cleanStart = startDate === undefined ? current.start_date : v.date(startDate, 'Start date', { optional: true });
        const cleanEnd = endDate === undefined ? current.end_date : v.date(endDate, 'End date', { optional: true });
        if (cleanStart && cleanEnd && cleanEnd < cleanStart) v.invalid('End date cannot be before the start date.');
        // Checked when the start date or the program changes, so older batches stay editable (owner request 2026-12-28)
        if ((startDate !== undefined && cleanStart !== current.start_date) || courseId !== current.course_id) {
            await assertBatchStartsWithProgram(context.tenantId, courseId, cleanStart, await academyToday({ query }, context.tenantId));
        }
        v.text(room, 'Classroom', { max: 100, optional: true });
        const keptSchedules = Array.isArray(schedules) ? readSchedules(schedules) : await query(
            `SELECT weekday, to_char(start_time, 'HH24:MI') AS "startTime", to_char(end_time, 'HH24:MI') AS "endTime", session_type AS "sessionType"
             FROM academics.batch_schedules WHERE tenant_id = $1 AND batch_id = $2 ORDER BY weekday, start_time`, [context.tenantId, batchId]);
        const newBranchId = branchId ? String(branchId) : current.branch_id;
        const branchChanged = newBranchId !== current.branch_id;
        if (branchChanged && context.restrictedBranchId && newBranchId !== context.restrictedBranchId) {
            return problem(context, req, 403, 'Forbidden', 'You cannot move a batch to another branch.');
        }
        // An older batch may keep its branch until it or its course is changed
        if (newBranchId && (branchChanged || courseId !== current.course_id)) await checkBranch(context.tenantId, courseId, newBranchId);
        // Instructor left out = keep; empty = remove; otherwise it must fit the (possibly new) branch and course
        const wantedInstructor = instructorUserId === undefined ? current.instructor_user_id : (instructorUserId ? String(instructorUserId) : null);
        if (wantedInstructor) await assertInstructorFitsBatch({ query }, context.tenantId, wantedInstructor, { name: cleanName, course_id: courseId, branch_id: newBranchId });
        // Who taught a closed batch stays on record; checked before anything is saved (QA-A-20)
        const newStatus = String(status || current.status || 'active');
        if (wantedInstructor !== current.instructor_user_id && ['completed', 'cancelled'].some(s => s === current.status || s === newStatus)) {
            return problem(context, req, 400, 'Validation Error', current.status === 'completed' || current.status === 'cancelled'
                ? `"${cleanName}" is ${current.status}; its instructor can no longer be changed.`
                : 'Change the instructor before closing the batch, then close it.');
        }
        await checkDuplicateName(context.tenantId, courseId, newBranchId, cleanName, batchId);
        await checkRoomClash(context.tenantId, newBranchId, room === undefined ? null : room, keptSchedules as Array<{ weekday: number; startTime: string; endTime: string }>, batchId);
        if (wantedInstructor && !['completed', 'cancelled', 'inactive'].includes(newStatus)) {
            await assertInstructorFree({ query }, context.tenantId, wantedInstructor, keptSchedules as Array<{ weekday: number; startTime: string; endTime: string }>, batchId,
                { startDate: cleanStart ?? null, endDate: cleanEnd ?? null });
        }

        const result = await callFn('academics.fn_batch_update',
            context.tenantId,
            batchId,
            name.trim(),
            courseId,
            current.instructor_user_id,
            room || null,
            cleanCapacity,
            status || current.status || 'active',
            cleanStart,
            cleanEnd,
            JSON.stringify(keptSchedules),
            context.actorId
        );
        if (wantedInstructor !== current.instructor_user_id) {
            await setBatchInstructor(context.tenantId, batchId, wantedInstructor, context.actorId);
            await notifyFormerInstructor(context.tenantId, context.actorId, current.instructor_user_id, wantedInstructor, batchId, name.trim());
            await notifyParentsOfBatchChange({ tenantId: context.tenantId, batchId, actorId: context.actorId, change: 'instructor' });
        }
        if (timetableKey(keptSchedules as BatchSchedule[], room || null) !== timetableBefore) {
            await notifyParentsOfBatchChange({ tenantId: context.tenantId, batchId, actorId: context.actorId, change: 'timetable' });
        }
        if (branchChanged) {
            await withTransaction(async tx => {
                await tx.query(`UPDATE academics.batches SET branch_id = $3 WHERE tenant_id = $1 AND batch_id = $2`, [context.tenantId, batchId, newBranchId]);
                await writeAudit(tx, {
                    tenantId: context.tenantId, actorId: context.actorId, action: 'batch.branch_changed', entityType: 'batch', entityId: batchId,
                    details: { name: name.trim(), from: current.branch_id, to: newBranchId },
                });
            });
        }
        const updated = await batchLabels(context.tenantId, batchId);
        await emitNotification({
            tenantId: context.tenantId,
            branchId: newBranchId,
            courseId,
            batchId,
            instructorUserId: instructorUserId || null,
            module: 'batches',
            eventType: 'batch.updated',
            title: 'Batch Updated',
            message: `Batch "${name.trim()}"${updated?.programName ? ` (${updated.programName})` : ''} details or schedule were updated.`,
            priority: 'low',
            entityType: 'batch',
            entityId: batchId,
            link: `/dashboard/batches?focus=${batchId}`,
            createdBy: context.actorId,
        });
        return ok(context, result);
    } catch (err) {
        return fail(err, context, req);
    }
}

/** Tells an instructor taken off a batch (changed or removed) that it is no longer theirs (QA E2E-8). */
async function notifyFormerInstructor(tenantId: string, actorId: string, previous: string | null | undefined, next: string | null, batchId: string, name: string) {
    if (!previous || previous === next) return;
    const labels = await batchLabels(tenantId, batchId);
    const where = `${name}${labels?.programName ? ` (${labels.programName})` : ''}`;
    await emitNotification({
        tenantId, module: 'batches', eventType: 'batch.instructor_unassigned', title: 'Batch no longer assigned to you',
        message: `You are no longer the ${(await instructorWord(tenantId)).toLowerCase()} of ${where}. Its students and attendance are no longer in your lists.`,
        priority: 'normal', entityType: 'batch', entityId: batchId, createdBy: actorId, recipientUserIds: [previous],
    });
}

/**
 * Assign, reassign or remove the instructor of a batch (PATCH /batches { batchId, instructorUserId | null }).
 * Independent of creating either side; validated for branch and course eligibility; keeps the instructor's access in step.
 */
export async function PATCH(req: NextRequest) {
    const context = await authorize(req, 'courses.write');
    if (context instanceof Response) return context;
    try {
        const body = await req.json();
        const batchId = v.uuid(body.batchId, 'Batch') as string;
        const instructorId = body.instructorUserId ? (v.uuid(body.instructorUserId, 'Instructor') as string) : null;
        if (!(await batchInScope(context, batchId))) return problem(context, req, 404, 'Not Found', 'Batch not found.');
        const result = await setBatchInstructor(context.tenantId, batchId, instructorId, context.actorId);
        if (result.changed) {
            const labels = await batchLabels(context.tenantId, batchId);
            const where = `${result.batch.name}${labels?.programName ? ` (${labels.programName})` : ''}`;
            const word = await instructorWord(context.tenantId); // the academy's own word, not always "Coach" (QA-A-18)
            await emitNotification({
                tenantId: context.tenantId, branchId: result.batch.branch_id, courseId: result.batch.course_id, batchId,
                instructorUserId: instructorId, module: 'batches',
                eventType: instructorId ? 'batch.instructor_assigned' : 'batch.instructor_removed',
                title: instructorId ? (result.previous ? `${word} changed` : `${word} assigned`) : `${word} removed`,
                message: instructorId
                    ? `${word} ${labels?.coachName ?? `a ${word.toLowerCase()}`} has been assigned to ${where}.`
                    : `${where} has no ${word.toLowerCase()} now. Assign one from Batches.`,
                priority: instructorId ? 'normal' : 'high', entityType: 'batch', entityId: batchId,
                link: `/dashboard/batches?focus=${batchId}`, createdBy: context.actorId,
            });
            await notifyFormerInstructor(context.tenantId, context.actorId, result.previous, instructorId, batchId, result.batch.name);
            await notifyParentsOfBatchChange({ tenantId: context.tenantId, batchId, actorId: context.actorId, change: 'instructor' });
        }
        return ok(context, { batchId, instructorUserId: instructorId, previousInstructorId: result.previous, changed: result.changed });
    } catch (err) {
        return fail(err, context, req);
    }
}
