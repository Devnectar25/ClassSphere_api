import { billingError, fromMinor, toMinor, type Queryable } from '@/lib/billing/credit-ledger';

export interface CourseSubjectFee {
    subjectId: string;
    name: string;
    feeAmount: number;
}

export interface ResolvedEnrollmentSubjects {
    courseId: string;
    courseTitle: string;
    courseTuitionAmount: number;
    courseHasSubjectFees: boolean;
    availableSubjects: CourseSubjectFee[];
    selectedSubjects: CourseSubjectFee[];
    authoritativeCourseFee: number;
}

export interface EnrollmentSubjectSnapshot {
    enrollmentSubjectId: string;
    enrollmentId: string;
    subjectId: string;
    subjectName: string;
    subjectFee: number;
    status: 'active' | 'withdrawn' | 'completed';
    enrolledAt: string;
    withdrawnAt: string | null;
    withdrawalReason: string | null;
    withdrawalStatus: string | null;
    refundAmount: number;
}

/**
 * Validates selected subject IDs against the course on the server and computes
 * the authoritative enrollment fee from database subject fees.
 */
export async function resolveCourseSubjects(
    db: Queryable,
    tenantId: string,
    courseId: string,
    requestedSubjectIds?: string[] | null
): Promise<ResolvedEnrollmentSubjects> {
    const [course] = await db.query<{ course_id: string; title: string; tuition_amount: string }>(
        `SELECT course_id, title, tuition_amount::text
         FROM academics.courses
         WHERE tenant_id = $1 AND course_id = $2`,
        [tenantId, courseId]
    );
    if (!course) throw billingError('not_found', 'Course not found.');

    const subjectRows = await db.query<{ subject_id: string; name: string; fee_amount: string }>(
        `SELECT subject_id, name, COALESCE(fee_amount, 0)::text AS fee_amount
         FROM academics.course_subjects
         WHERE tenant_id = $1 AND course_id = $2
         ORDER BY sort_order, name`,
        [tenantId, courseId]
    );
    const availableSubjects: CourseSubjectFee[] = subjectRows.map(r => ({
        subjectId: r.subject_id,
        name: r.name,
        feeAmount: Number(r.fee_amount),
    }));

    let selectedSubjects: CourseSubjectFee[];
    if (Array.isArray(requestedSubjectIds) && requestedSubjectIds.length > 0) {
        const seen = new Set<string>();
        const byId = new Map(availableSubjects.map(s => [s.subjectId, s]));
        selectedSubjects = [];
        for (const rawId of requestedSubjectIds) {
            const id = String(rawId || '').trim();
            if (!id) continue;
            if (seen.has(id)) {
                throw billingError('invalid', 'Duplicate subject selection is not allowed.');
            }
            seen.add(id);
            const found = byId.get(id);
            if (!found) {
                throw billingError('invalid', 'One or more selected subjects do not belong to the chosen course.');
            }
            selectedSubjects.push(found);
        }
        if (selectedSubjects.length === 0) {
            throw billingError('invalid', 'Select at least one valid subject for this course.');
        }
    } else {
        selectedSubjects = availableSubjects;
    }

    const courseTuitionAmount = Number(course.tuition_amount);
    const courseHasSubjectFees = availableSubjects.some(s => s.feeAmount > 0);
    const selectedSum = fromMinor(selectedSubjects.reduce((sum, s) => sum + toMinor(s.feeAmount), 0));
    const authoritativeCourseFee = courseHasSubjectFees
        ? selectedSum
        : (availableSubjects.length > 0 && selectedSubjects.length > 0 && selectedSubjects.length < availableSubjects.length
            ? Math.round((courseTuitionAmount * selectedSubjects.length) / availableSubjects.length)
            : courseTuitionAmount);

    return {
        courseId: course.course_id,
        courseTitle: course.title,
        courseTuitionAmount,
        courseHasSubjectFees,
        availableSubjects,
        selectedSubjects,
        authoritativeCourseFee,
    };
}

/**
 * Persists subject-fee snapshots on the enrollment so future course fee edits
 * never alter historical enrollments, invoices, or balances.
 */
export async function snapshotEnrollmentSubjects(
    db: Queryable,
    tenantId: string,
    enrollmentId: string,
    subjects: CourseSubjectFee[],
    actorId: string
): Promise<Array<CourseSubjectFee & { enrollmentSubjectId: string }>> {
    const inserted: Array<CourseSubjectFee & { enrollmentSubjectId: string }> = [];
    for (const sub of subjects) {
        const [row] = await db.query<{ enrollment_subject_id: string }>(
            `INSERT INTO academics.enrollment_subjects (
                tenant_id, enrollment_id, subject_id, subject_name, subject_fee, status, created_by_actor_id
            ) VALUES ($1, $2, $3, $4, $5, 'active', $6)
            ON CONFLICT (enrollment_id, subject_id) WHERE status = 'active'
            DO UPDATE SET subject_name = EXCLUDED.subject_name
            RETURNING enrollment_subject_id`,
            [tenantId, enrollmentId, sub.subjectId, sub.name, sub.feeAmount, actorId]
        );
        inserted.push({ ...sub, enrollmentSubjectId: row.enrollment_subject_id });
    }
    return inserted;
}

export interface PlanAdditionalFeeHead {
    feeHeadId: string;
    code: string;
    name: string;
    feeType: string;
    frequency: string;
    amount: number;
}

/**
 * Records subject-wise tuition and fee-head invoice line items for an invoice.
 * When an invoice covers an installment (a fraction of totalFee), amounts are
 * split proportionally so line items sum exactly to the invoice amount.
 */
export async function recordSubjectInvoiceItems(
    db: Queryable,
    tenantId: string,
    invoiceId: string,
    subjects: Array<CourseSubjectFee & { enrollmentSubjectId?: string | null }>,
    invoiceAmount: number,
    totalEnrollmentFee: number,
    options?: {
        tuitionFeeHeadId?: string | null;
        additionalHeads?: PlanAdditionalFeeHead[];
    }
): Promise<void> {
    if (invoiceAmount <= 0) return;

    const invoiceMinor = toMinor(invoiceAmount);
    const additionalHeads = (options?.additionalHeads ?? []).filter(h => h.amount > 0);
    const tuitionFeeHeadId = options?.tuitionFeeHeadId ?? null;
    const totalSubjectMinor = subjects.reduce((s, sub) => s + toMinor(sub.feeAmount), 0);
    const totalAdditionalMinor = additionalHeads.reduce((s, h) => s + toMinor(h.amount), 0);

    // If there are additional Fee Heads (e.g. Admission Fee, Study Material Fee), split invoiceMinor between tuition and each head
    if (additionalHeads.length > 0) {
        // Each extra head takes its share of the whole enrollment fee, the rest is tuition. Without subjects the subject
        // total is 0, so dividing by subjects + heads gave the extra head the whole installment and no tuition line (QA B-05).
        // A discount therefore comes off the tuition; the heads are capped at the installment.
        const grossMinor = totalSubjectMinor + totalAdditionalMinor;
        const denom = totalEnrollmentFee > 0 ? Math.max(toMinor(totalEnrollmentFee), totalAdditionalMinor) : (grossMinor > 0 ? grossMinor : invoiceMinor);
        let remainingMinor = invoiceMinor;

        const headAmounts: Array<{ head: PlanAdditionalFeeHead; minor: number }> = [];
        for (const h of additionalHeads) {
            const hMinor = denom > 0 ? Math.round((invoiceMinor * toMinor(h.amount)) / denom) : 0;
            const capped = Math.min(remainingMinor, Math.max(0, hMinor));
            remainingMinor -= capped;
            if (capped > 0) headAmounts.push({ head: h, minor: capped });
        }

        // Remaining goes to tuition subjects (or general tuition if no subject fees)
        const tuitionMinor = remainingMinor;
        if (tuitionMinor > 0) {
            if (subjects.length > 0 && totalSubjectMinor > 0) {
                let allocatedSub = 0;
                for (let i = 0; i < subjects.length; i++) {
                    const sub = subjects[i];
                    const itemMinor = i === subjects.length - 1
                        ? tuitionMinor - allocatedSub
                        : Math.round((tuitionMinor * toMinor(sub.feeAmount)) / totalSubjectMinor);
                    allocatedSub += itemMinor;
                    if (itemMinor <= 0) continue;
                    await db.query(
                        `INSERT INTO billing.invoice_items (tenant_id, invoice_id, item_type, description, amount, subject_id, enrollment_subject_id, fee_head_id)
                         VALUES ($1, $2, 'tuition', $3, $4, $5, $6, $7)`,
                        [tenantId, invoiceId, `${sub.name} (Tuition)`.slice(0, 250), fromMinor(itemMinor), sub.subjectId, sub.enrollmentSubjectId ?? null, tuitionFeeHeadId]
                    );
                }
            } else {
                await db.query(
                    `INSERT INTO billing.invoice_items (tenant_id, invoice_id, item_type, description, amount, fee_head_id)
                     VALUES ($1, $2, 'tuition', 'Tuition Fee', $3, $4)`,
                    [tenantId, invoiceId, fromMinor(tuitionMinor), tuitionFeeHeadId]
                );
            }
        }

        for (const { head, minor } of headAmounts) {
            await db.query(
                `INSERT INTO billing.invoice_items (tenant_id, invoice_id, item_type, description, amount, fee_head_id)
                 VALUES ($1, $2, 'fee_head', $3, $4, $5)`,
                [tenantId, invoiceId, head.name.slice(0, 250), fromMinor(minor), head.feeHeadId]
            );
        }
        return;
    }

    if (subjects.length === 0) return;
    const denomMinor = totalEnrollmentFee > 0 ? toMinor(totalEnrollmentFee) : totalSubjectMinor;

    if (totalSubjectMinor <= 0 || denomMinor <= 0) {
        await db.query(
            `INSERT INTO billing.invoice_items (tenant_id, invoice_id, item_type, description, amount, subject_id, enrollment_subject_id, fee_head_id)
             VALUES ($1, $2, 'tuition', $3, $4, $5, $6, $7)`,
            [tenantId, invoiceId, subjects.map(s => s.name).join(', ').slice(0, 250), invoiceAmount, subjects[0].subjectId, subjects[0].enrollmentSubjectId ?? null, tuitionFeeHeadId]
        );
        return;
    }

    let allocatedMinor = 0;
    for (let i = 0; i < subjects.length; i++) {
        const sub = subjects[i];
        const subMinor = toMinor(sub.feeAmount);
        const itemMinor = i === subjects.length - 1
            ? invoiceMinor - allocatedMinor
            : Math.round((invoiceMinor * subMinor) / totalSubjectMinor);
        allocatedMinor += itemMinor;
        if (itemMinor <= 0) continue;

        await db.query(
            `INSERT INTO billing.invoice_items (tenant_id, invoice_id, item_type, description, amount, subject_id, enrollment_subject_id, fee_head_id)
             VALUES ($1, $2, 'tuition', $3, $4, $5, $6, $7)`,
            [tenantId, invoiceId, `${sub.name} (Tuition)`.slice(0, 250), fromMinor(itemMinor), sub.subjectId, sub.enrollmentSubjectId ?? null, tuitionFeeHeadId]
        );
    }
}

export async function getEnrollmentSubjectsMap(
    db: Queryable,
    tenantId: string,
    enrollmentIds: string[]
): Promise<Map<string, EnrollmentSubjectSnapshot[]>> {
    const map = new Map<string, EnrollmentSubjectSnapshot[]>();
    if (enrollmentIds.length === 0) return map;

    const rows = await db.query<{
        enrollment_subject_id: string;
        enrollment_id: string;
        subject_id: string;
        subject_name: string;
        subject_fee: string;
        status: 'active' | 'withdrawn' | 'completed';
        enrolled_at: string;
        withdrawn_at: string | null;
        withdrawal_reason: string | null;
        withdrawal_status: string | null;
        refund_amount: string;
    }>(
        `SELECT enrollment_subject_id, enrollment_id, subject_id, subject_name, subject_fee::text,
                status, enrolled_at, withdrawn_at, withdrawal_reason, withdrawal_status, COALESCE(refund_amount, 0)::text AS refund_amount
         FROM academics.enrollment_subjects
         WHERE tenant_id = $1 AND enrollment_id = ANY($2::uuid[])
         ORDER BY enrolled_at ASC, subject_name ASC`,
        [tenantId, enrollmentIds]
    );

    for (const r of rows) {
        const list = map.get(r.enrollment_id) ?? [];
        list.push({
            enrollmentSubjectId: r.enrollment_subject_id,
            enrollmentId: r.enrollment_id,
            subjectId: r.subject_id,
            subjectName: r.subject_name,
            subjectFee: Number(r.subject_fee),
            status: r.status,
            enrolledAt: r.enrolled_at,
            withdrawnAt: r.withdrawn_at,
            withdrawalReason: r.withdrawal_reason,
            withdrawalStatus: r.withdrawal_status,
            refundAmount: Number(r.refund_amount),
        });
        map.set(r.enrollment_id, list);
    }
    return map;
}
