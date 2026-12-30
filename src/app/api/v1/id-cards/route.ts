import { refuseHiddenPage } from '@/lib/api/hidden-pages';
import { NextRequest } from 'next/server';
import { query } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { requireStudentInScope, staffScope, studentIdsInScope } from '@/lib/api/scope';
import {
    ensureStudentIdCard,
    listStudentIdCards,
    parseAcademicSession,
    updateIdCardStatus,
    type StudentIdCardRecord,
} from '@/lib/academics/id-cards';
import { emitNotification } from '@/lib/notifications/service';
import * as v from '@/lib/api/validate';

// status_reason is TEXT; a note longer than this is not a reason
const REASON_MAX = 250;

/**
 * Digital Student ID Card Management API
 * Supports Academy Admin/Staff/Instructor management and Guardian/Student scoped access.
 */
export async function GET(req: NextRequest) {
    const context = await authorize(req, null);
    if (context instanceof Response) return context;

    try {
        const sp = req.nextUrl.searchParams;
        const studentId = sp.get('studentId') || undefined;
        const includeHistory = sp.get('history') === 'true';

        // Guardian can only view cards of their linked children
        if (context.actorRole === 'Guardian') {
            const linked = await query<{ student_id: string }>(
                `SELECT l.student_id
                 FROM academics.student_guardian_links l
                 JOIN academics.guardians g ON g.guardian_id = l.guardian_id
                 WHERE g.tenant_id = $1 AND g.user_id = $2`,
                [context.tenantId, context.actorId]
            );
            const allowedIds = linked.map(r => r.student_id);
            if (studentId && !allowedIds.includes(studentId)) {
                return problem(context, req, 403, 'Forbidden', 'You can only access ID cards for your linked students.');
            }
            const cards = await listStudentIdCards(context.tenantId, {
                studentId,
                studentIds: allowedIds,
                includeHistory,
            });
            return ok(context, { cards });
        }

        const hidden = refuseHiddenPage(context, req, 'id-cards');
        if (hidden) return hidden;
        // Staff / Instructor / Branch-scoped / Admin access
        const allowedSet = await studentIdsInScope(context);
        if (studentId) {
            await requireStudentInScope(context, studentId);
        }

        const branchParam = sp.get('branchId');
        const effectiveBranch = context.restrictedBranchId
            ?? (branchParam && branchParam !== 'all' ? branchParam : undefined);

        const cards = await listStudentIdCards(context.tenantId, {
            studentId,
            studentIds: allowedSet ? [...allowedSet] : undefined,
            branchId: effectiveBranch,
            courseId: sp.get('courseId') || undefined,
            batchId: sp.get('batchId') || undefined,
            academicSession: sp.get('academicSession') || undefined,
            status: sp.get('status') || undefined,
            q: sp.get('q') || undefined,
            includeHistory,
        });

        return ok(context, { cards });
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function POST(req: NextRequest) {
    const context = await authorize(req, 'students.write');
    if (context instanceof Response) return context;

    try {
        const body = await req.json();
        const action = String(body.action || 'generate');

        if (action === 'bulk') {
            const branchId = context.restrictedBranchId ?? (body.branchId && body.branchId !== 'all' ? String(body.branchId) : null);
            const courseId = body.courseId && body.courseId !== 'all' ? String(body.courseId) : null;
            const batchId = body.batchId && body.batchId !== 'all' ? String(body.batchId) : null;
            const academicSession = parseAcademicSession(body.academicSession);

            const scope = await staffScope(context);
            const allowedSet = await studentIdsInScope(context);

            const params: unknown[] = [context.tenantId];
            const where: string[] = [
                's.tenant_id = $1',
                `e.status IN ('enrolled', 'confirmed', 'active', 'approved')`,
                `s.status NOT IN ('withdrawn', 'inactive')`,
            ];
            if (branchId) {
                params.push(branchId);
                where.push(`COALESCE(b.branch_id, s.branch_id) = $${params.length}`);
            }
            if (courseId) {
                params.push(courseId);
                where.push(`b.course_id = $${params.length}`);
            }
            if (batchId) {
                params.push(batchId);
                where.push(`b.batch_id = $${params.length}`);
            }
            if (scope) {
                if (scope.batchIds.length === 0) {
                    return ok(context, { generatedCount: 0, skippedCount: 0, skippedStudents: [], cards: [] });
                }
                params.push(scope.batchIds);
                where.push(`b.batch_id = ANY($${params.length}::uuid[])`);
            }

            const candidates = await query<{
                student_id: string;
                first_name: string;
                last_name: string;
                enrollment_number: string;
                photo: string | null;
            }>(
                `SELECT DISTINCT ON (s.student_id)
                        s.student_id, s.first_name, s.last_name, s.enrollment_number,
                        s.profile->>'photo' AS photo
                 FROM academics.students s
                 JOIN academics.enrollments e ON e.student_id = s.student_id AND e.tenant_id = s.tenant_id
                 JOIN academics.batches b ON b.batch_id = e.batch_id
                 WHERE ${where.join(' AND ')}
                 ORDER BY s.student_id, e.enrolled_at DESC`,
                params
            );

            const existingActive = new Set(
                (await query<{ student_id: string }>(
                    `SELECT student_id FROM academics.student_id_cards
                     WHERE tenant_id = $1 AND status = 'active'`,
                    [context.tenantId]
                )).map(r => r.student_id)
            );

            const generatedCards: StudentIdCardRecord[] = [];
            const skippedStudents: Array<{ studentId: string; fullName: string; enrollmentNumber: string; reason: string }> = [];

            for (const cand of candidates) {
                if (allowedSet && !allowedSet.has(cand.student_id)) continue;
                const fullName = `${cand.first_name} ${cand.last_name}`.trim();

                if (existingActive.has(cand.student_id)) {
                    skippedStudents.push({
                        studentId: cand.student_id,
                        fullName,
                        enrollmentNumber: cand.enrollment_number,
                        reason: 'Active ID card already exists',
                    });
                    continue;
                }
                if (!cand.photo || !cand.photo.trim()) {
                    skippedStudents.push({
                        studentId: cand.student_id,
                        fullName,
                        enrollmentNumber: cand.enrollment_number,
                        reason: 'Missing student photograph',
                    });
                    continue;
                }

                const res = await ensureStudentIdCard(context.tenantId, cand.student_id, context.actorId, {
                    mode: 'manual',
                    academicSession,
                });
                if (res.card && res.card.effectiveStatus === 'active') {
                    generatedCards.push(res.card);
                } else {
                    skippedStudents.push({
                        studentId: cand.student_id,
                        fullName,
                        enrollmentNumber: cand.enrollment_number,
                        reason: res.skippedReason || res.card?.missingFields.join(', ') || 'Incomplete student details',
                    });
                }
            }

            if (generatedCards.length > 0) {
                await emitNotification({
                    tenantId: context.tenantId,
                    branchId: branchId ?? context.branchId,
                    module: 'id_cards',
                    eventType: 'id_card.bulk_generated',
                    title: 'Student ID Cards Generated',
                    message: `${generatedCards.length} student ID card${generatedCards.length === 1 ? '' : 's'} generated.`,
                    priority: 'normal',
                    entityType: 'id_card',
                    link: '/dashboard/id-cards',
                    createdBy: context.actorId,
                });
            }

            return ok(context, {
                generatedCount: generatedCards.length,
                skippedCount: skippedStudents.length,
                skippedStudents,
                cards: generatedCards,
            }, 201);
        }

        const studentId = v.uuid(body.studentId, 'Student') as string;
        await requireStudentInScope(context, studentId);

        const mode = action === 'replace' ? 'replace' : 'manual';
        const reason = v.text(body.reason, 'Reason', { max: REASON_MAX, optional: true }) ?? undefined;
        const customExpiryDate = v.date(body.expiryDate, 'Expiry date', { optional: true }) ?? undefined;
        // A card that expires today or earlier would be issued already expired
        if (customExpiryDate && customExpiryDate <= v.todayIn()) {
            return problem(context, req, 400, 'Validation Error', 'Expiry date must be after today.');
        }
        const res = await ensureStudentIdCard(context.tenantId, studentId, context.actorId, {
            mode,
            reason,
            customExpiryDate,
            academicSession: parseAcademicSession(body.academicSession),
        });

        if (!res.card) {
            return problem(context, req, 400, 'Cannot Generate ID Card', res.skippedReason || 'Student is not eligible for an ID card.');
        }

        if (res.created) {
            await emitNotification({
                tenantId: context.tenantId,
                branchId: context.restrictedBranchId ?? context.branchId,
                module: 'id_cards',
                eventType: 'id_card.generated',
                title: 'Student ID Card Generated',
                message: `ID card ${res.card.cardNumber} was generated.`,
                priority: 'normal',
                entityType: 'id_card',
                entityId: res.card.cardId,
                link: '/dashboard/id-cards',
                createdBy: context.actorId,
            });
        }

        return ok(context, { card: res.card, created: res.created }, res.created ? 201 : 200);
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function PATCH(req: NextRequest) {
    const context = await authorize(req, 'students.write');
    if (context instanceof Response) return context;

    try {
        const body = await req.json();
        const status = String(body.status ?? '').trim() as 'active' | 'suspended' | 'revoked' | 'expired';
        if (!String(body.cardId ?? '').trim() || !['active', 'suspended', 'revoked', 'expired'].includes(status)) {
            return problem(context, req, 400, 'Validation Error', 'cardId and a valid status (active, suspended, revoked, expired) are required.');
        }
        const cardId = v.uuid(body.cardId, 'ID card') as string;
        const reason = v.text(body.reason, 'Reason', { max: REASON_MAX, optional: true }) ?? undefined;

        const existing = await listStudentIdCards(context.tenantId, { cardId });
        if (existing.length === 0) {
            return problem(context, req, 404, 'Not Found', 'ID card not found.');
        }
        await requireStudentInScope(context, existing[0].studentId);

        const updated = await updateIdCardStatus(context.tenantId, cardId, status, context.actorId, reason);
        return ok(context, { card: updated });
    } catch (err) {
        return fail(err, context, req);
    }
}
