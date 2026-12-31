import { NextRequest, NextResponse } from 'next/server';
import { callFn, query, withTransaction } from '@/lib/db/db';
import { hashPassword } from '@/lib/auth';
import { enableGuardianLogin } from '@/lib/guardian-login';
import { authorize } from '@/lib/api/context';
import { can } from '@/lib/auth';
import { ok, fail, problem } from '@/lib/api/respond';
import { requireAssignedBatch, requireGuardianInScope, requireStudentInScope, staffScope, studentIdsInScope, invoiceIdsInScope } from '@/lib/api/scope';
import { billingError, getCreditBalance, getEnrollment, getEnrollmentFinancials, parseAmount } from '@/lib/billing/credit-ledger';
import { carryForwardShortfall } from '@/lib/billing/installment-carry';
import { academyToday, assertInstallmentsWithinCourse, getBatchPeriod, getCoursePeriod } from '@/lib/billing/course-period';
import { assessConsumption, transferDay } from '@/lib/billing/fee-consumption';
import { parseDate, resolveFeePlanForCourse } from '@/lib/billing/fee-plans';
import { parseFeePlanInput } from '@/lib/billing/fee-plans';
import { executeCourseTransfer, listTransfers, type TransferResult, type TransferSummary } from '@/lib/billing/course-transfer';
import { ensureStudentIdCard, syncIdCardOnStudentChange } from '@/lib/academics/id-cards';
import { emitNotification } from '@/lib/notifications/service';
import { batchLabels } from '@/lib/notifications/activity';
import * as v from '@/lib/api/validate';
import { generateReceiptNumber } from '@/lib/billing/fee-installments';
import { calculateStudentCourseProgress } from '@/lib/academics/course-completion';
import {
    getEnrollmentSubjectsMap,
    recordSubjectInvoiceItems,
    resolveCourseSubjects,
    snapshotEnrollmentSubjects,
    type ResolvedEnrollmentSubjects,
} from '@/lib/billing/subject-fees';

/**
 * Students Directory & Enrollment API — branch-scoped
 * Traceability: TDD Section 10.4, PLT-003, PLT-006
 */

// Rules shared by registration (POST) and Edit student (PUT), so both refuse the same input
const STUDENT_STATUSES = ['active', 'on-hold', 'inquiry', 'completed', 'withdrawn'];
const PAYMENT_METHODS = ['Cash', 'UPI', 'Bank Transfer', 'Cheque', 'Razorpay'];
const GUARDIAN_RELATIONSHIPS = ['Parent', 'Mother', 'Father', 'Guardian', 'Grandparent', 'Other'];
const ACTIVE_ENROLLMENT = ['enrolled', 'confirmed', 'active', 'approved'];
// A completed, cancelled or inactive batch takes no new learners (QA-A-04)
const CLOSED_BATCH = ['completed', 'cancelled', 'inactive'];
const MAX_PHOTO_BYTES = 2 * 1024 * 1024; // the UI's 2 MB limit, measured on the decoded image
const GUARDIAN_EMAIL_TAKEN = 'A parent with this email already exists. Link the student to them instead.';
const DUPLICATE_STUDENT_CODE = { students_tenant_id_enrollment_number_key: 'This Student ID is already in use in your academy. Please choose a unique Student ID.' };

/** Recording a payment, setting a fee amount or discount, or voiding an invoice is Finance work (QA-A-01 / B-03). */
function mayBill(context: { isPlatformAdmin: boolean; actorRole: Parameters<typeof can>[0] }): boolean {
    return context.isPlatformAdmin || can(context.actorRole, 'billing.write');
}
const BILLING_ONLY = 'Your role can raise the course fee, but recording a payment, changing the fee amount, giving a discount or voiding an invoice is done by Finance or an administrator.';

/** 2–100 letters (spaces, apostrophes and hyphens allowed), trimmed. */
function personName(value: unknown, label: string): string {
    const name = v.requiredText(value, label, { max: 100 });
    if (name.length < 2 || !/^[a-zA-Z\s'-]+$/.test(name)) v.invalid(`${label} must be at least 2 characters and contain only letters.`);
    return name;
}

/** "+91 9876543210": India needs 10 digits starting 6–9, other countries 7–15 digits. */
function formatMobile(rawPhone: string, rawCountryCode: unknown, forGuardian = false): string {
    const countryCode = String(rawCountryCode ?? '').trim() || '+91';
    if (!/^\+\d{1,4}$/.test(countryCode)) v.invalid('Choose a valid country code.');
    let localDigits = rawPhone;
    if (localDigits.startsWith(countryCode)) {
        localDigits = localDigits.slice(countryCode.length).trim();
    } else if (localDigits.startsWith('+')) {
        const parts = localDigits.split(/\s+/);
        if (parts.length > 1) localDigits = parts.slice(1).join('');
    }
    const digits = localDigits.replace(/\D/g, '');
    if (countryCode === '+91' || rawPhone.startsWith('+91')) {
        if (!/^[6-9]\d{9}$/.test(digits)) {
            v.invalid(`Enter a valid 10-digit mobile number${forGuardian ? ' for the guardian' : ''} starting with 6, 7, 8, or 9.`);
        }
    } else if (digits.length < 7 || digits.length > 15) {
        v.invalid(forGuardian ? 'Enter a valid mobile number for the guardian.' : 'Enter a valid mobile number for the selected country.');
    }
    const formatted = `${countryCode} ${digits}`;
    // The shared rule also refuses numbers such as 9999999999
    v.phone(formatted, forGuardian ? 'Guardian mobile number' : 'Mobile number');
    return formatted;
}

/** A PNG, JPEG or WebP data URL of at most 2 MB; on edit also an https:// link. Returns the problem, or null. */
function photoProblem(photo: string, allowLink: boolean): string | null {
    const dataUrl = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]*)$/.exec(photo);
    if (dataUrl) {
        const b64 = dataUrl[2];
        const bytes = Math.floor(b64.length * 3 / 4) - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0);
        return bytes > MAX_PHOTO_BYTES ? 'Student photo must be 2 MB or smaller.' : null;
    }
    if (allowLink && /^https:\/\/\S+$/i.test(photo) && photo.length <= 2048) return null;
    return allowLink
        ? 'Student photo must be a PNG, JPG, or WebP image, or an https:// image link.'
        : 'Student photo must be a valid PNG, JPG, or WebP image data URL.';
}

/** Money with at most 2 decimals, 0 to 10,00,000. */
function kitFeeOf(value: unknown): number {
    const fee = v.num(value, 'Welcome kit fee', { min: 0, max: 1000000, optional: true }) ?? 0;
    if (Math.abs(fee * 100 - Math.round(fee * 100)) > 1e-6) v.invalid('Welcome kit fee can have at most 2 decimal places.');
    return Math.round(fee * 100) / 100;
}
interface InstallmentSummary { total: number; paid: number; remaining: number; overdue: number; nextDueDate: string | null; nextAmount: number | null; balance: number }

/** Installments of each student from the invoice records: how many are paid, still open and overdue, and the next one due. */
async function installmentSummaries(tenantId: string, studentIds: string[], invoiceIds: Set<string> | null): Promise<Map<string, InstallmentSummary>> {
    if (studentIds.length === 0) return new Map();
    const rows = await query<{ student_id: string; total: number; remaining: number; overdue: number; next_due: string | null; next_amount: string | null; balance: string }>(
        `SELECT student_id, COUNT(*)::int AS total, COUNT(*) FILTER (WHERE balance_amount > 0)::int AS remaining,
                COUNT(*) FILTER (WHERE balance_amount > 0 AND due_date < $4::date)::int AS overdue,
                (MIN(due_date) FILTER (WHERE balance_amount > 0))::text AS next_due,
                ((array_agg(balance_amount ORDER BY due_date, installment_number NULLS LAST) FILTER (WHERE balance_amount > 0))[1])::text AS next_amount,
                COALESCE(SUM(balance_amount) FILTER (WHERE balance_amount > 0), 0)::text AS balance
         FROM billing.invoices
         WHERE tenant_id = $1 AND student_id = ANY($2::uuid[]) AND status NOT IN ('void', 'cancelled', 'waived') AND waived_at IS NULL
           AND ($3::uuid[] IS NULL OR invoice_id = ANY($3::uuid[]))
         GROUP BY student_id`,
        [tenantId, studentIds, invoiceIds ? [...invoiceIds] : null, await academyToday({ query }, tenantId)]);
    return new Map(rows.map(r => [r.student_id, {
        total: r.total, paid: r.total - r.remaining, remaining: r.remaining, overdue: r.overdue, nextDueDate: r.next_due,
        nextAmount: r.next_amount === null ? null : Number(r.next_amount), balance: Number(r.balance),
    }]));
}

/** ?installments=paid | 1 | 2 | 3plus */
function matchesInstallments(filter: string, summary: InstallmentSummary | undefined) {
    const remaining = summary?.remaining ?? 0;
    if (filter === 'paid') return Boolean(summary && summary.total > 0 && remaining === 0);
    if (filter === '3plus') return remaining >= 3;
    return remaining === Number(filter);
}

// welcome_kit_* columns come from migration 034 (they were added at runtime before)

export async function GET(req: NextRequest) {
    const context = await authorize(req, 'students.read');
    if (context instanceof Response) return context;
    const searchParams = req.nextUrl.searchParams;

    // Fast next student ID suggestion endpoint
    if (searchParams.get('action') === 'next-id') {
        try {
            const rawPrefix = (searchParams.get('prefix') || 'STUD')
                .trim()
                .toUpperCase()
                .replace(/[^A-Z0-9_-]/g, '') || 'STUD';
            const pattern = `^${rawPrefix}-([0-9]+)$`;
            const rows = await query<{ max_seq: number }>(
                `SELECT COALESCE(MAX(
                    CASE
                        WHEN enrollment_number ~* $2 THEN
                            SUBSTRING(enrollment_number FROM $2)::INT
                        ELSE 0
                    END
                ), 0) + 1 AS max_seq
                FROM academics.students
                WHERE tenant_id = $1`,
                [context.tenantId, pattern]
            );
            let nextSeq = rows[0]?.max_seq || 1;
            let candidate = `${rawPrefix}-${String(nextSeq).padStart(2, '0')}`;
            while (true) {
                const dupCheck = await query<{ student_id: string }>(
                    `SELECT student_id FROM academics.students WHERE tenant_id = $1 AND enrollment_number = $2`,
                    [context.tenantId, candidate]
                );
                if (dupCheck.length === 0) break;
                nextSeq++;
                candidate = `${rawPrefix}-${String(nextSeq).padStart(2, '0')}`;
            }
            return ok(context, { nextId: candidate });
        } catch (err) {
            return fail(err, context, req);
        }
    }

    // Single student profile & complete course enrollments endpoint
    const studentIdParam = searchParams.get('studentId');
    if (studentIdParam) {
        try {
            await requireStudentInScope(context, studentIdParam);
            const scope = await staffScope(context);
            const studentRows = await query<{
                student_id: string;
                enrollment_number: string;
                first_name: string;
                last_name: string;
                email: string;
                phone: string | null;
                date_of_birth: string | null;
                status: string;
                academic_standing: string | null;
                matriculation_year: number | null;
                branch_id: string | null;
                branch_name: string | null;
                photo: string | null;
                created_at: string;
            }>(
                `SELECT s.student_id, s.enrollment_number, s.first_name, s.last_name, s.email, s.phone,
                        s.date_of_birth, s.status, s.academic_standing, s.matriculation_year, s.branch_id,
                        br.name AS branch_name, s.profile->>'photo' AS photo, s.created_at
                 FROM academics.students s
                 LEFT JOIN tenant.branches br ON br.branch_id = s.branch_id
                 WHERE s.student_id = $1 AND s.tenant_id = $2`,
                [studentIdParam, context.tenantId]
            );

            if (studentRows.length === 0) {
                return problem(context, req, 404, 'Not Found', 'Student not found.');
            }

            const allEnrollments = await query<{
                enrollment_id: string;
                student_id: string;
                batch_id: string;
                batch_name: string;
                capacity: number;
                enrolled_count: number;
                course_id: string;
                course_title: string;
                course_code: string;
                tuition_amount: string;
                billing_period: string;
                branch_id: string;
                branch_name: string;
                status: string;
                enrolled_at: string;
                transfer_reason: string | null;
                remarks: string | null;
                transferred_at: string | null;
            }>(
                `SELECT e.enrollment_id, e.student_id, e.batch_id, b.name AS batch_name, b.capacity,
                        (SELECT COUNT(*) FROM academics.enrollments sub_e WHERE sub_e.batch_id = b.batch_id AND sub_e.status IN ('enrolled', 'confirmed', 'active', 'approved'))::int AS enrolled_count,
                        b.course_id, c.title AS course_title, c.code AS course_code, c.tuition_amount, c.billing_period,
                        b.branch_id, COALESCE(br.name, 'Main Campus') AS branch_name,
                        e.status, e.enrolled_at, e.transfer_reason, e.remarks, e.transferred_at
                 FROM academics.enrollments e
                 JOIN academics.batches b ON b.batch_id = e.batch_id
                 JOIN academics.courses c ON c.course_id = b.course_id
                 LEFT JOIN tenant.branches br ON br.branch_id = b.branch_id
                 WHERE e.student_id = $1 AND e.tenant_id = $2
                 ORDER BY e.enrolled_at DESC`,
                [studentIdParam, context.tenantId]
            );
            const enrollments = scope ? allEnrollments.filter(e => scope.batchIds.includes(e.batch_id)) : allEnrollments;

            // Fetch student invoices to calculate fee summary per enrollment
            const [studentInvoices, transferLogs, branchRows] = await Promise.all([
                query<{
                    invoice_id: string;
                    invoice_number: string | null;
                    designation: string;
                    total_amount: string;
                    paid_amount: string;
                    balance_amount: string;
                    due_date: string | null;
                    status: string;
                }>(
                    `SELECT invoice_id, invoice_number, designation, total_amount, paid_amount, balance_amount, due_date, status
                     FROM billing.invoices
                     WHERE student_id = $1 AND tenant_id = $2 AND status <> 'void'
                       AND ($3::uuid[] IS NULL OR enrollment_id IS NULL OR enrollment_id = ANY($3::uuid[]))
                     ORDER BY due_date ASC NULLS LAST, created_at ASC`,
                    [studentIdParam, context.tenantId, scope ? enrollments.map(e => e.enrollment_id) : null]
                ),
                query<{
                    log_id: string;
                    details: any;
                    created_at: string;
                }>(
                    `SELECT log_id, details, created_at
                     FROM audit.compliance_logs
                     WHERE action = 'student.course_transferred' AND entity_id = $1 AND tenant_id = $2
                     ORDER BY created_at DESC`,
                    [studentIdParam, context.tenantId]
                ),
                query<{ branch_id: string; name: string }>(
                    `SELECT branch_id, name FROM tenant.branches WHERE tenant_id = $1`,
                    [context.tenantId]
                )
            ]);

            const branchMap: Record<string, string> = {};
            for (const b of branchRows) {
                branchMap[b.branch_id] = b.name;
            }

            const student = studentRows[0];
            const [financialsList, academicProgressList, enrollmentSubjectsMap] = await Promise.all([
                Promise.all(enrollments.map(async e => {
                    const info = await getEnrollment({ query }, context.tenantId, e.enrollment_id);
                    return [e.enrollment_id, await getEnrollmentFinancials({ query }, context.tenantId, info)] as const;
                })),
                Promise.all(enrollments.map(async e => {
                    return [e.enrollment_id, await calculateStudentCourseProgress(context.tenantId, e.enrollment_id)] as const;
                })),
                getEnrollmentSubjectsMap({ query }, context.tenantId, enrollments.map(e => e.enrollment_id)),
            ]);
            const financials = new Map(financialsList);
            const academicProgressMap = new Map(academicProgressList);
            const creditBalance = await getCreditBalance({ query }, context.tenantId, studentIdParam);
            const recordedTransfers = new Map((await listTransfers({ query }, context.tenantId,
                { branchId: null, studentId: studentIdParam, transferId: null })).map(t => [t.transferId, t]));

            const transferList = transferLogs.map(l => {
                const d = l.details || {};
                const record = recordedTransfers.get(d.transferId);
                // Finance decides credit and fee plan after the transfer: show the current state, not the snapshot
                const f = !record ? (d.feeDetails || {}) : {
                    ...(d.feeDetails || {}),
                    oldCourseTotalFee: record.oldCourseFee, oldPaidAmount: record.oldPaid, oldOutstandingAmount: record.oldOutstanding,
                    consumedAmount: record.consumedAmount, availableCredit: record.eligibleCredit, newCourseBaseFee: record.plan?.netFee ?? record.newCourseFee,
                    approvedCreditAdjustment: record.plan?.creditApplied ?? 0, finalPayableAmount: record.plan?.payable ?? record.newCourseFee,
                    unusedRetainedCredit: Math.max(0, record.approvedCredit - (record.plan?.creditApplied ?? 0)),
                    newFeeStatus: record.feePlanStatus, creditStatus: record.creditStatus, feePlanStatus: record.feePlanStatus,
                };
                const fromEnr = enrollments.find(e => (e.course_title || '').toLowerCase() === (d.fromCourseTitle || '').toLowerCase());
                const toEnr = enrollments.find(e => (e.course_title || '').toLowerCase() === (d.toCourseTitle || '').toLowerCase());
                const toBranchName = d.toBranchName || (toEnr ? toEnr.branch_name : null) || branchMap[d.toBranchId] || 'Main Campus';
                const fromBranchName = d.fromBranchName || (fromEnr ? fromEnr.branch_name : null) || branchMap[d.fromBatchId] || student.branch_name || 'Main Campus';

                const oldTotalFee = Number(f.oldCourseTotalFee ?? (fromEnr ? fromEnr.tuition_amount : 0));
                const newCourseFee = Number(f.newCourseBaseFee ?? (toEnr ? toEnr.tuition_amount : 0));
                const creditAdj = Number(f.approvedCreditAdjustment ?? 0);
                const finalPayable = Number(f.finalPayableAmount ?? Math.max(0, newCourseFee - creditAdj));
                const selectedCreditOption = d.creditAdjustmentOption || f.creditAdjustmentOption || (creditAdj > 0 ? 'allowed' : 'not_allowed');
                const availableCredit = Number(f.availableCredit ?? f.verifiedUnusedCredit ?? 0);
                const consumedAmount = Number(f.consumedAmount ?? 0);
                const unusedRetainedCredit = Number(f.unusedRetainedCredit ?? Math.max(0, availableCredit - creditAdj));

                return {
                    transferId: l.log_id,
                    fromCourseTitle: d.fromCourseTitle || (fromEnr ? fromEnr.course_title : 'Previous Course'),
                    fromBatchName: d.fromBatchName || (fromEnr ? fromEnr.batch_name : 'Previous Batch'),
                    fromBranchName,
                    toCourseTitle: d.toCourseTitle || (toEnr ? toEnr.course_title : 'Destination Course'),
                    toBatchName: d.toBatchName || (toEnr ? toEnr.batch_name : 'Destination Batch'),
                    toBranchName,
                    transferDate: d.transferDate || l.created_at,
                    transferReason: d.transferReason || 'Course Transfer',
                    transferStatus: 'Transferred',
                    creditStatus: (record?.creditStatus ?? null) as string | null,
                    feePlanStatus: (record?.feePlanStatus ?? null) as string | null,
                    remarks: d.remarks || null,
                    selectedCreditOption,
                    availableCredit,
                    consumedAmount,
                    approvedCreditAdjustment: creditAdj,
                    unusedRetainedCredit,
                    finalPayableAmount: finalPayable,
                    previousFeeDetails: {
                        totalFee: oldTotalFee,
                        paidAmount: Number(f.oldPaidAmount ?? 0),
                        outstandingAmount: Number(f.oldOutstandingAmount ?? 0),
                        consumedAmount,
                        availableCredit,
                        waiveOldOutstanding: Boolean(f.waiveOldOutstanding),
                        waiverReason: f.waiverReason || null,
                    },
                    newFeeDetails: {
                        newCourseFee,
                        approvedCreditAdjustment: creditAdj,
                        finalPayableAmount: finalPayable,
                        feeStatus: f.newFeeStatus || 'pending'
                    }
                };
            });

            // Ensure any enrollment marked transferred has a record in transferList
            for (const e of enrollments.filter(enr => enr.status?.toLowerCase() === 'transferred')) {
                const alreadyIncluded = transferList.some(
                    t => (t.fromCourseTitle || '').toLowerCase() === (e.course_title || '').toLowerCase()
                );
                if (!alreadyIncluded) {
                    const activeOther = enrollments.find(o => o.status?.toLowerCase() !== 'transferred');
                    transferList.push({
                        transferId: `enr-${e.enrollment_id}`,
                        fromCourseTitle: e.course_title,
                        fromBatchName: e.batch_name,
                        fromBranchName: e.branch_name || 'Main Campus',
                        toCourseTitle: activeOther ? activeOther.course_title : 'Destination Course',
                        toBatchName: activeOther ? activeOther.batch_name : 'Destination Batch',
                        toBranchName: activeOther ? activeOther.branch_name : (e.branch_name || 'Main Campus'),
                        transferDate: e.transferred_at || e.enrolled_at,
                        transferReason: e.transfer_reason || 'Course Transfer',
                        transferStatus: 'Transferred',
                        creditStatus: null,
                        feePlanStatus: null,
                        remarks: e.remarks || null,
                        selectedCreditOption: 'not_allowed',
                        availableCredit: 0,
                        consumedAmount: 0,
                        approvedCreditAdjustment: 0,
                        unusedRetainedCredit: 0,
                        finalPayableAmount: activeOther ? Number(activeOther.tuition_amount) || 0 : 0,
                        previousFeeDetails: {
                            totalFee: Number(e.tuition_amount) || 0,
                            paidAmount: 0,
                            outstandingAmount: 0,
                            consumedAmount: 0,
                            availableCredit: 0,
                            waiveOldOutstanding: false,
                            waiverReason: null,
                        },
                        newFeeDetails: {
                            newCourseFee: activeOther ? Number(activeOther.tuition_amount) || 0 : 0,
                            approvedCreditAdjustment: 0,
                            finalPayableAmount: activeOther ? Number(activeOther.tuition_amount) || 0 : 0,
                            feeStatus: 'active'
                        }
                    });
                }
            }
            const wkRows = await query<{
                welcome_kit_selected: boolean;
                welcome_kit_template_id: string | null;
                welcome_kit_template_name: string | null;
                welcome_kit_fee_mode: string | null;
                welcome_kit_fee: string;
                welcome_kit_fee_status: string;
                welcome_kit_issue_status: string;
            }>(
                `SELECT welcome_kit_selected, welcome_kit_template_id, welcome_kit_template_name,
                        welcome_kit_fee_mode, welcome_kit_fee::text, welcome_kit_fee_status, welcome_kit_issue_status
                 FROM academics.students WHERE student_id = $1 AND tenant_id = $2`,
                [studentIdParam, context.tenantId]
            );
            const wk = wkRows[0];

            return ok(context, {
                student: {
                    studentId: student.student_id,
                    enrollmentNumber: student.enrollment_number,
                    firstName: student.first_name,
                    lastName: student.last_name,
                    email: student.email,
                    phone: student.phone,
                    dateOfBirth: student.date_of_birth,
                    status: student.status,
                    academicStanding: student.academic_standing,
                    matriculationYear: student.matriculation_year,
                    branchId: student.branch_id,
                    branchName: student.branch_name,
                    photo: student.photo,
                    createdAt: student.created_at
                },
                welcomeKit: wk ? {
                    selected: Boolean(wk.welcome_kit_selected),
                    templateId: wk.welcome_kit_template_id,
                    templateName: wk.welcome_kit_template_name,
                    feeMode: wk.welcome_kit_fee_mode,
                    fee: Number(wk.welcome_kit_fee) || 0,
                    feeStatus: wk.welcome_kit_fee_status || 'none',
                    issueStatus: wk.welcome_kit_issue_status || 'not_applicable',
                } : null,
                enrollments: enrollments.map(e => {
                    const fin = financials.get(e.enrollment_id)!;
                    const totalFee = fin.courseFee;
                    const paidAmount = fin.verifiedPaid;
                    const outstandingAmount = fin.outstanding;
                    const consumedAmount = fin.previouslyConsumed;
                    // Upper limit only: the consumed fee is confirmed by Finance at transfer
                    const availableCredit = fin.unusedCeiling;
                    const unusedCredit = fin.unusedCeiling;

                    return {
                        enrollmentId: e.enrollment_id,
                        studentId: e.student_id,
                        batchId: e.batch_id,
                        batchName: e.batch_name,
                        capacity: e.capacity,
                        enrolledCount: e.enrolled_count,
                        courseId: e.course_id,
                        courseTitle: e.course_title,
                        courseCode: e.course_code,
                        tuitionAmount: Number(e.tuition_amount) || 0,
                        oldCourseTotalFee: totalFee,
                        paidAmount,
                        outstandingAmount,
                        consumedAmount,
                        availableCredit,
                        unusedCredit,
                        creditReceived: fin.creditReceived,
                        pendingVerification: fin.pendingVerification,
                        hasDues: outstandingAmount > 0,
                        billingPeriod: e.billing_period,
                        branchId: e.branch_id,
                        branchName: e.branch_name,
                        status: e.status,
                        subjects: enrollmentSubjectsMap.get(e.enrollment_id) ?? [],
                        enrolledAt: e.enrolled_at,
                        transferReason: e.transfer_reason,
                        remarks: e.remarks,
                        transferredAt: e.transferred_at,
                        academicProgress: academicProgressMap.get(e.enrollment_id) || null
                    };
                }),
                invoices: studentInvoices.map(i => ({
                    invoiceId: i.invoice_id,
                    invoiceNumber: i.invoice_number || `INV-${i.invoice_id.slice(0, 8)}`,
                    designation: i.designation,
                    totalAmount: Number(i.total_amount) || 0,
                    paidAmount: Number(i.paid_amount) || 0,
                    balanceAmount: Number(i.balance_amount) || 0,
                    status: i.status,
                    dueDate: i.due_date || null
                })),
                feeSummary: {
                    totalFee: studentInvoices.reduce((sum, i) => sum + (Number(i.total_amount) || 0), 0),
                    paidAmount: studentInvoices.reduce((sum, i) => sum + (Number(i.paid_amount) || 0), 0),
                    balanceAmount: studentInvoices.reduce((sum, i) => sum + (Number(i.balance_amount) || 0), 0),
                },
                creditBalance,
                // Transfers name the student's other courses
                transfers: scope ? transferList.filter(t => enrollments.some(e => e.batch_name === t.toBatchName && e.course_title === t.toCourseTitle)) : transferList
            });
        } catch (err) {
            return fail(err, context, req);
        }
    }

    // Bad or negative paging values fall back to the defaults instead of a database error (QA BUG-A-10/R-17)
    const rawLimit = parseInt(searchParams.get('limit') || '50', 10);
    const rawOffset = parseInt(searchParams.get('offset') || '0', 10);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 200) : 50;
    const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.min(rawOffset, 1_000_000) : 0;

    const branchParam = searchParams.get('branchId');
    const effectiveBranch = context.restrictedBranchId ?? ((branchParam && branchParam !== 'all') ? branchParam : (context.branchId || null));

    const courseParam = searchParams.get('courseId');
    const effectiveCourse = (courseParam && courseParam !== 'all') ? courseParam : null;

    const batchParam = searchParams.get('batchId');
    const effectiveBatch = (batchParam && batchParam !== 'all') ? batchParam : null;

    // Fee status and installments are billing data: roles without billing.read (instructors) do not get them (QA E2E-13)
    const seesFees = context.isPlatformAdmin || can(context.actorRole, 'billing.read');
    const installmentFilter = seesFees && ['paid', '1', '2', '3plus'].includes(searchParams.get('installments') ?? '') ? searchParams.get('installments')! : null;

    try {
        const allowed = await studentIdsInScope(context);
        const scope = await staffScope(context);
        const ownInvoices = await invoiceIdsInScope(context);
        if (allowed && scope) {
            // Staff: the same search, limited to the students of their batches
            const found = await callFn<{ students: Array<{ studentId: string; status: string }> }>('academics.fn_student_search',
                context.tenantId, effectiveBranch, searchParams.get('q') || null, null, 100000, 0,
                effectiveCourse && scope.courseIds.includes(effectiveCourse) ? effectiveCourse : effectiveCourse ? '00000000-0000-0000-0000-000000000000' : null,
                effectiveBatch && scope.batchIds.includes(effectiveBatch) ? effectiveBatch : effectiveBatch ? '00000000-0000-0000-0000-000000000000' : null);
            const mine = found.students.filter(s => allowed.has(s.studentId));
            const status = searchParams.get('status');
            const byStatus = status ? mine.filter(s => s.status === status) : mine;
            const all = installmentFilter ? await installmentSummaries(context.tenantId, byStatus.map(s => s.studentId), ownInvoices) : null;
            const listed = all ? byStatus.filter(s => matchesInstallments(installmentFilter!, all.get(s.studentId))) : byStatus;
            const statusCounts: Record<string, number> = {};
            for (const s of mine) statusCounts[s.status] = (statusCounts[s.status] ?? 0) + 1;
            const page = listed.slice(offset, offset + limit);
            const names = new Map((await query<{ student_id: string; names: string }>(
                `SELECT e.student_id, string_agg(DISTINCT b.name, ', ' ORDER BY b.name) AS names FROM academics.enrollments e JOIN academics.batches b ON b.batch_id = e.batch_id
                 WHERE e.tenant_id = $1 AND e.student_id = ANY($2::uuid[]) AND e.batch_id = ANY($3::uuid[]) AND e.status IN ('enrolled', 'confirmed', 'active', 'approved') GROUP BY e.student_id`,
                [context.tenantId, page.map(s => s.studentId), scope.batchIds])).map(r => [r.student_id, r.names]));
            const summaries = all ?? (seesFees ? await installmentSummaries(context.tenantId, page.map(s => s.studentId), ownInvoices) : new Map());
            const rows = page.map(s => {
                const row: Record<string, unknown> = { ...s, batches: names.get(s.studentId) ?? null, installments: summaries.get(s.studentId) ?? null };
                if (!seesFees) { delete row.feeStatus; delete row.feeAmount; delete row.installments; }
                return row;
            });
            const res = ok(context, { total: listed.length, limit, offset, statusCounts, students: rows }) as NextResponse;
            res.headers.set('X-Total-Count', String(listed.length));
            return res;
        }
        type Found = { total: number; students: Array<{ studentId: string }> };
        const search = (lim: number, off: number) => callFn<Found>('academics.fn_student_search',
            context.tenantId, effectiveBranch, searchParams.get('q') || null, searchParams.get('status') || null, lim, off, effectiveCourse, effectiveBatch);
        let result: Found;
        if (installmentFilter) {
            // Filtered on the invoice records, so the whole result is read and paged here
            const found = await search(100000, 0);
            const summaries = await installmentSummaries(context.tenantId, found.students.map(s => s.studentId), null);
            const matching = found.students.filter(s => matchesInstallments(installmentFilter, summaries.get(s.studentId)));
            result = { ...found, total: matching.length, students: matching.slice(offset, offset + limit).map(s => ({ ...s, installments: summaries.get(s.studentId) ?? null })) };
        } else {
            const found = await search(limit, offset);
            const summaries = await installmentSummaries(context.tenantId, found.students.map(s => s.studentId), null);
            result = { ...found, students: found.students.map(s => ({ ...s, installments: summaries.get(s.studentId) ?? null })) };
        }
        const res = ok(context, { ...result, limit, offset }) as NextResponse;
        res.headers.set('X-Total-Count', String(result.total));
        return res;
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function POST(req: NextRequest) {
    const context = await authorize(req, 'students.write');
    if (context instanceof Response) return context;

    try {
        const body = await req.json();

        // Staff work only with their own students and batches; others are limited to their branch
        if (body.studentId) await requireStudentInScope(context, String(body.studentId));
        if (body.action === 'transfer-course') {
            await requireAssignedBatch(context, body.destinationBatchId, 'The destination batch is not assigned to you.');
            if (await staffScope(context)) {
                const [from] = await query<{ batch_id: string }>(`SELECT batch_id FROM academics.enrollments WHERE enrollment_id = $1 AND tenant_id = $2`, [String(body.currentEnrollmentId), context.tenantId]);
                await requireAssignedBatch(context, from?.batch_id);
            }
        } else {
            await requireAssignedBatch(context, body.batchId, 'Choose a batch that is assigned to you.');
        }

        // -------------------------------------------------------------
        // ACTION: Add Course / Multiple Course Enrollment
        // -------------------------------------------------------------
        if (body.action === 'add-course') {
            const studentId = String(body.studentId ?? '').trim();
            const branchId = String(body.branchId ?? '').trim();
            const courseId = String(body.courseId ?? '').trim();
            const batchId = String(body.batchId ?? '').trim();
            const enrollmentDateRaw = String(body.enrollmentDate ?? '').trim();
            const feePlanId = body.feePlanId ? String(body.feePlanId).trim() : null;
            const feeStatus = body.feeStatus ? String(body.feeStatus).trim().toLowerCase() : 'none';
            // Without billing.write the course's own fee is invoiced and no payment is recorded (QA-A-01 / B-03)
            if (feeStatus === 'paid' && !mayBill(context)) return problem(context, req, 403, 'Forbidden', BILLING_ONLY);
            const rawFeeAmount = mayBill(context) && body.feeAmount !== undefined && body.feeAmount !== null && body.feeAmount !== '' ? Number(body.feeAmount) : null;

            // 1. Validate required fields
            if (!studentId || !branchId || !courseId || !batchId || !enrollmentDateRaw) {
                return problem(context, req, 400, 'Validation Error', 'Student, Branch, Course, Batch, and Enrollment Date are all required fields.');
            }

            v.uuid(courseId, 'Course');
            v.uuid(batchId, 'Batch');
            const enrollmentDay = v.date(enrollmentDateRaw, 'Enrollment date') as string;
            const today = await academyToday({ query }, context.tenantId);
            if (enrollmentDay > today) {
                return problem(context, req, 400, 'Validation Error', 'Enrollment date cannot be in the future.');
            }
            const enrollmentDate = new Date(`${enrollmentDay}T00:00:00Z`);

            // 2. Validate student exists and is active
            const studentRows = await query<{
                student_id: string;
                first_name: string;
                last_name: string;
                status: string;
                enrollment_number: string;
            }>(
                `SELECT student_id, first_name, last_name, status, enrollment_number
                 FROM academics.students
                 WHERE student_id = $1 AND tenant_id = $2`,
                [studentId, context.tenantId]
            );

            if (studentRows.length === 0) {
                return problem(context, req, 404, 'Not Found', 'Student not found.');
            }

            const student = studentRows[0];
            const inactiveStatuses = ['inactive', 'suspended', 'withdrawn', 'cancelled'];
            if (inactiveStatuses.includes(student.status.toLowerCase())) {
                return problem(context, req, 403, 'Forbidden', `Cannot enroll student with status '${student.status}'. Inactive or suspended students cannot be enrolled without reactivation.`);
            }

            // 3. Verify batch belongs to selected course and branch
            const batchRows = await query<{
                batch_id: string;
                name: string;
                course_id: string;
                branch_id: string | null;
                capacity: number;
                course_title: string;
                tuition_amount: string;
                start_date: string | null;
                end_date: string | null;
                status: string | null;
            }>(
                `SELECT b.batch_id, b.name, b.course_id, b.branch_id, b.capacity, b.status,
                        c.title AS course_title, c.tuition_amount, b.start_date::text AS start_date, b.end_date::text AS end_date
                 FROM academics.batches b
                 JOIN academics.courses c ON c.course_id = b.course_id
                 WHERE b.batch_id = $1 AND b.tenant_id = $2`,
                [batchId, context.tenantId]
            );

            if (batchRows.length === 0) {
                return problem(context, req, 404, 'Not Found', 'Selected batch does not exist.');
            }

            const batch = batchRows[0];
            if (batch.course_id !== courseId) {
                return problem(context, req, 400, 'Validation Error', `Batch '${batch.name}' belongs to a different course.`);
            }

            if (batch.branch_id && batch.branch_id !== branchId) {
                return problem(context, req, 400, 'Validation Error', `Batch '${batch.name}' does not belong to the selected branch.`);
            }
            if (CLOSED_BATCH.includes(String(batch.status ?? '').toLowerCase())) {
                return problem(context, req, 400, 'Validation Error', `Batch '${batch.name}' is ${batch.status}; it no longer takes new students.`);
            }

            // A batch that has already started cannot be joined before its start (an upcoming batch may be joined ahead)
            if (batch.start_date && batch.start_date <= today && enrollmentDay < batch.start_date) {
                return problem(context, req, 400, 'Validation Error', `Enrollment date cannot be before the batch start date (${batch.start_date}).`);
            }
            if (batch.end_date && enrollmentDay > batch.end_date) {
                return problem(context, req, 400, 'Validation Error', `Enrollment date cannot be after the batch end date (${batch.end_date}).`);
            }

            // Also check branch scope if context is branch-scoped
            if (context.restrictedBranchId && branchId !== context.restrictedBranchId) { // the user's own branch limit, not the branch picked in the header (QA BUG-A-12)
                return problem(context, req, 403, 'Forbidden', 'Cannot enroll student into another branch batch.');
            }

            // 4. Check batch capacity
            const countRows = await query<{ enrolled_count: string }>(
                `SELECT COUNT(*)::text AS enrolled_count
                 FROM academics.enrollments
                 WHERE batch_id = $1 AND tenant_id = $2 AND status IN ('enrolled', 'confirmed', 'active', 'approved')`,
                [batchId, context.tenantId]
            );
            const currentEnrolled = parseInt(countRows[0]?.enrolled_count || '0', 10);
            const capacity = Number(batch.capacity) || 25;
            if (capacity > 0 && currentEnrolled >= capacity) {
                return problem(context, req, 400, 'Batch Full', `Selected batch '${batch.name}' has reached its maximum capacity (${currentEnrolled}/${capacity} seats).`);
            }

            // 5. Prevent duplicate active enrollment in the same course
            const dupCheck = await query<{ enrollment_id: string; batch_name: string }>(
                `SELECT e.enrollment_id, b.name AS batch_name
                 FROM academics.enrollments e
                 JOIN academics.batches b ON b.batch_id = e.batch_id
                 WHERE e.student_id = $1
                   AND b.course_id = $2
                   AND e.tenant_id = $3
                   AND e.status IN ('enrolled', 'confirmed', 'active', 'approved')`,
                [studentId, courseId, context.tenantId]
            );

            if (dupCheck.length > 0) {
                return problem(context, req, 409, 'Conflict', `Student is already actively enrolled in this course ("${batch.course_title}") in batch "${dupCheck[0].batch_name}". Duplicate active enrollments in the same course are not allowed.`);
            }

            // 6-7. Transactional enrollment, subject snapshot, fee plan, invoice, and payment
            const requestedSubjectIds: string[] | undefined = Array.isArray(body.subjectIds)
                ? body.subjectIds.map(String).filter(Boolean)
                : undefined;

            const enrollOutcome = await withTransaction(async (tx) => {
                const resolved = await resolveCourseSubjects(tx, context.tenantId, courseId, requestedSubjectIds);

                const enrollmentRes = await tx.query<{ enrollment_id: string }>(
                    `INSERT INTO academics.enrollments (tenant_id, student_id, batch_id, status, enrolled_at)
                     VALUES ($1, $2, $3, 'enrolled', $4)
                     ON CONFLICT (student_id, batch_id)
                     DO UPDATE SET status = 'enrolled', enrolled_at = EXCLUDED.enrolled_at
                     RETURNING enrollment_id`,
                    [context.tenantId, studentId, batchId, enrollmentDate.toISOString()]
                );
                const enrollmentId = enrollmentRes[0]?.enrollment_id;

                const snapshotted = await snapshotEnrollmentSubjects(
                    tx, context.tenantId, enrollmentId, resolved.selectedSubjects, context.actorId
                );

                let invoiceId: string | null = null;
                if (feeStatus === 'pending' || feeStatus === 'paid') {
                    const baseTuition = resolved.courseHasSubjectFees
                        ? resolved.authoritativeCourseFee
                        : (rawFeeAmount !== null && !isNaN(rawFeeAmount) && rawFeeAmount > 0 ? rawFeeAmount : Number(batch.tuition_amount) || 0);

                    const resolvedPlan = await resolveFeePlanForCourse(tx, context.tenantId, {
                        courseId,
                        batchId,
                        branchId: batch.branch_id ?? context.branchId ?? null,
                        tuitionAmount: baseTuition,
                        templatePlanId: feePlanId || null,
                    });

                    const baseCourseFee = resolvedPlan.grossTotal;
                    const discountAmount = resolvedPlan.discount;
                    const amount = resolvedPlan.netFee;

                    if (amount > 0) {
                        const [planRow] = await tx.query<{ enrollment_plan_id: string }>(
                            `INSERT INTO billing.enrollment_fee_plans (
                                tenant_id, student_id, enrollment_id, template_plan_id, payment_mode, frequency,
                                installment_count, credit_allocation, course_fee, discount_amount, net_fee, credit_applied, payable_amount,
                                additional_heads_amount, fee_head_snapshot, created_by_actor_id
                            ) VALUES ($1, $2, $3, $4, 'one_time', NULL, 1, 'spread', $5, $6, $7, 0, $7, $8, $9::jsonb, $10)
                            RETURNING enrollment_plan_id`,
                            [
                                context.tenantId, studentId, enrollmentId, resolvedPlan.planId,
                                baseCourseFee, discountAmount, amount,
                                resolvedPlan.additionalHeadsTotal,
                                JSON.stringify({
                                    planId: resolvedPlan.planId,
                                    planName: resolvedPlan.planName,
                                    tuitionAmount: resolvedPlan.tuitionAmount,
                                    tuitionFeeHeadId: resolvedPlan.tuitionFeeHeadId,
                                    additionalHeads: resolvedPlan.additionalHeads,
                                    discountPercent: resolvedPlan.discountPercent,
                                }),
                                context.actorId,
                            ]
                        );

                        const now = new Date();
                        const yyyymm = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`;
                        const period = now.toLocaleString('en-US', { month: 'short', year: 'numeric' });
                        const invCountRows = await tx.query<{ count: string }>(
                            `SELECT COUNT(*) as count FROM billing.invoices WHERE tenant_id = $1 AND invoice_number LIKE $2`,
                            [context.tenantId, `INV-${yyyymm}-%`]
                        );
                        const seq = parseInt(invCountRows[0]?.count || '0', 10) + 1;
                        const invNo = `INV-${yyyymm}-${String(seq).padStart(4, '0')}`;
                        const designation = `${batch.course_title ? batch.course_title.trim() + ' ' : ''}Tuition (${batch.name}) — ${period}`;
                        const isPaid = feeStatus === 'paid';
                        const dueDate = isPaid ? now : new Date(Date.now() + 15 * 86400000);

                        const invRows = await tx.query<{ invoice_id: string }>(
                            `INSERT INTO billing.invoices (
                                tenant_id, invoice_number, student_id, billing_period,
                                subtotal_amount, discount_amount, total_amount, paid_amount, balance_amount,
                                due_date, status, designation, idempotency_key, enrollment_id, enrollment_plan_id, installment_number
                            ) VALUES (
                                $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, 1
                            ) RETURNING invoice_id`,
                            [
                                context.tenantId,
                                invNo,
                                studentId,
                                period,
                                baseCourseFee,
                                discountAmount,
                                amount,
                                isPaid ? amount : 0,
                                isPaid ? 0 : amount,
                                dueDate,
                                isPaid ? 'paid' : 'pending',
                                designation,
                                `ac-${studentId.slice(0, 12)}-${batchId.slice(0, 12)}-${Date.now()}`,
                                enrollmentId,
                                planRow.enrollment_plan_id,
                            ]
                        );

                        invoiceId = invRows[0]?.invoice_id;
                        if (invoiceId) {
                            await recordSubjectInvoiceItems(tx, context.tenantId, invoiceId, snapshotted, amount, amount, {
                                tuitionFeeHeadId: resolvedPlan.tuitionFeeHeadId,
                                additionalHeads: resolvedPlan.additionalHeads,
                            });
                        }

                        if (isPaid && invoiceId) {
                            const rcpNo = generateReceiptNumber();
                            await tx.query(
                                `INSERT INTO billing.payments (
                                    tenant_id, invoice_id, student_id, payment_reference, amount,
                                    payment_method, status, receipt_number, recorded_by_actor_id
                                ) VALUES (
                                    $1, $2, $3, $4, $5, 'Cash', 'posted', $6, $7
                                )`,
                                [
                                    context.tenantId,
                                    invoiceId,
                                    studentId,
                                    `ENR-${student.enrollment_number || studentId.slice(0, 8)}`,
                                    amount,
                                    rcpNo,
                                    context.actorId
                                ]
                            );
                        }
                    }
                }

                return { enrollmentId, invoiceId, selectedSubjects: snapshotted };
            });
            const enrollmentId = enrollOutcome.enrollmentId;
            const invoiceId = enrollOutcome.invoiceId;

            // 8. Audit log
            await query(
                `INSERT INTO audit.compliance_logs (tenant_id, actor_id, action, entity_type, entity_id, correlation_id, details)
                 VALUES ($1, $2, 'student.course_enrolled', 'student', $3, gen_random_uuid(), $4::jsonb)`,
                [
                    context.tenantId,
                    context.actorId,
                    studentId,
                    JSON.stringify({
                        courseId,
                        courseTitle: batch.course_title,
                        batchId,
                        batchName: batch.name,
                        branchId,
                        enrollmentId,
                        invoiceId,
                        enrolledAt: enrollmentDate.toISOString()
                    })
                ]
            );

            await ensureStudentIdCard(context.tenantId, studentId, context.actorId, { mode: 'auto' }).catch(err => {
                console.error('Auto ID card generation after enrollment failed:', err);
            });

            return ok(context, {
                success: true,
                message: `Successfully enrolled ${student.first_name} ${student.last_name} in ${batch.course_title} (${batch.name}).`,
                enrollmentId,
                courseTitle: batch.course_title,
                batchName: batch.name,
                studentId
            }, 201);
        }

        // -------------------------------------------------------------
        // ACTION: Course Transfer
        // -------------------------------------------------------------
        if (body.action === 'transfer-course') {
            const studentId = String(body.studentId ?? '').trim();
            const currentEnrollmentId = String(body.currentEnrollmentId ?? '').trim();
            const destinationBranchId = String(body.destinationBranchId ?? '').trim();
            const destinationCourseId = String(body.destinationCourseId ?? '').trim();
            const destinationBatchId = String(body.destinationBatchId ?? '').trim();
            const transferDateRaw = String(body.transferDate ?? '').trim();
            const transferReason = String(body.transferReason ?? '').trim();
            const remarks = body.remarks ? String(body.remarks).trim() : null;

            // Finance steps: credit review, waiver and new fee plan need billing.write; without it Finance completes them later
            const wantsFinance = Boolean(body.review || body.feePlan || body.waiveOldOutstanding);
            if (wantsFinance && !context.isPlatformAdmin && !can(context.actorRole, 'billing.write')) {
                return problem(context, req, 403, 'Forbidden', 'Credit approval, waivers and fee plans require Finance permission.');
            }
            const optionalAmount = (value: unknown, label: string) => (value === undefined || value === null || value === '' ? null : parseAmount(value, label));
            const review = body.review ? {
                decision: body.review.decision === 'reject' ? 'reject' as const : 'approve' as const,
                consumedAmount: optionalAmount(body.review.consumedAmount, 'Consumed fee'),
                approvedCredit: optionalAmount(body.review.approvedCredit, 'Approved credit'),
                notes: body.review.notes ? String(body.review.notes).trim().slice(0, 1000) || null : null,
            } : null;
            const feePlan = body.feePlan ? parseFeePlanInput(body.feePlan) : null;
            const waiverReason = body.waiverReason ? String(body.waiverReason).trim() : '';
            if (body.waiveOldOutstanding && !waiverReason) {
                return problem(context, req, 400, 'Validation Error', 'An authorization reason is required to waive old outstanding dues.');
            }

            // 1. Validate required fields
            if (!studentId || !currentEnrollmentId || !destinationBranchId || !destinationCourseId || !destinationBatchId || !transferDateRaw || !transferReason) {
                return problem(context, req, 400, 'Validation Error', 'Student, current enrollment, destination branch, destination course, destination batch, transfer date, and transfer reason are all required.');
            }

            const transferDate = new Date(transferDateRaw);
            if (isNaN(transferDate.getTime())) {
                return problem(context, req, 400, 'Validation Error', 'Invalid transfer date provided.');
            }
            // The transfer takes effect at once, so it cannot be dated ahead
            if (transferDay(transferDate) > await academyToday({ query }, context.tenantId)) {
                return problem(context, req, 400, 'Validation Error', 'The transfer date cannot be in the future.');
            }

            // 2. Validate student exists and is active
            const studentRows = await query<{
                student_id: string;
                first_name: string;
                last_name: string;
                status: string;
                enrollment_number: string;
            }>(
                `SELECT student_id, first_name, last_name, status, enrollment_number
                 FROM academics.students
                 WHERE student_id = $1 AND tenant_id = $2`,
                [studentId, context.tenantId]
            );

            if (studentRows.length === 0) {
                return problem(context, req, 404, 'Not Found', 'Student not found.');
            }

            const student = studentRows[0];
            const inactiveStatuses = ['inactive', 'suspended', 'withdrawn', 'cancelled'];
            if (inactiveStatuses.includes(student.status.toLowerCase())) {
                return problem(context, req, 403, 'Forbidden', `Cannot transfer course for student with status '${student.status}'. Inactive or suspended students must be reactivated first.`);
            }

            // 3. Validate current enrollment
            const currentEnrRows = await query<{
                enrollment_id: string;
                batch_id: string;
                status: string;
                course_id: string;
                course_title: string;
                batch_name: string;
                branch_id: string | null;
                branch_name: string;
                tuition_amount: string;
            }>(
                `SELECT e.enrollment_id, e.batch_id, e.status, e.enrolled_at, b.course_id, c.title AS course_title, b.name AS batch_name,
                        b.branch_id, COALESCE(br.name, 'Main Campus') AS branch_name, c.tuition_amount
                 FROM academics.enrollments e
                 JOIN academics.batches b ON b.batch_id = e.batch_id
                 JOIN academics.courses c ON c.course_id = b.course_id
                 LEFT JOIN tenant.branches br ON br.branch_id = b.branch_id
                 WHERE e.enrollment_id = $1 AND e.student_id = $2 AND e.tenant_id = $3`,
                [currentEnrollmentId, studentId, context.tenantId]
            );

            if (currentEnrRows.length === 0) {
                return problem(context, req, 404, 'Not Found', 'Current enrollment record not found.');
            }

            const currentEnr = currentEnrRows[0];
            const { enrollmentDate } = await assessConsumption({ query }, context.tenantId, await getEnrollment({ query }, context.tenantId, currentEnrollmentId), null);
            if (transferDay(transferDate) < enrollmentDate) {
                return problem(context, req, 400, 'Validation Error', `The transfer date cannot be before the enrollment date (${enrollmentDate}).`);
            }
            const activeEnrStatuses = ['enrolled', 'confirmed', 'active', 'approved'];
            if (!activeEnrStatuses.includes(currentEnr.status.toLowerCase())) {
                return problem(context, req, 400, 'Validation Error', `Cannot transfer enrollment with status '${currentEnr.status}'. Only active enrollments can be transferred.`);
            }

            // 4. Same batch check
            if (currentEnr.batch_id === destinationBatchId) {
                return problem(context, req, 400, 'Validation Error', 'Destination batch cannot be the same as the student\'s current batch.');
            }

            // 5. Destination course and batch verification
            const destBatchRows = await query<{
                batch_id: string;
                name: string;
                course_id: string;
                branch_id: string | null;
                branch_name: string;
                capacity: number;
                course_title: string;
                course_code: string;
                tuition_amount: string;
                enrolled_count: number;
                batch_status: string;
                is_active: boolean;
            }>(
                `SELECT b.batch_id, b.name, b.course_id, b.branch_id, COALESCE(br.name, 'Main Campus') AS branch_name, b.capacity, b.status AS batch_status, c.is_active,
                        c.title AS course_title, c.code AS course_code, c.tuition_amount,
                        (SELECT COUNT(*) FROM academics.enrollments sub_e 
                         WHERE sub_e.batch_id = b.batch_id 
                           AND sub_e.status IN ('enrolled', 'confirmed', 'active', 'approved'))::int AS enrolled_count
                 FROM academics.batches b
                 JOIN academics.courses c ON c.course_id = b.course_id
                 LEFT JOIN tenant.branches br ON br.branch_id = b.branch_id
                 WHERE b.batch_id = $1 AND b.tenant_id = $2`,
                [destinationBatchId, context.tenantId]
            );

            if (destBatchRows.length === 0) {
                return problem(context, req, 404, 'Not Found', 'Destination batch not found.');
            }

            const destBatch = destBatchRows[0];
            if (destBatch.course_id !== destinationCourseId) {
                return problem(context, req, 400, 'Validation Error', `Destination batch '${destBatch.name}' belongs to a different course.`);
            }

            if (destBatch.branch_id && destBatch.branch_id !== destinationBranchId) {
                return problem(context, req, 400, 'Validation Error', `Destination batch '${destBatch.name}' does not belong to the selected destination branch.`);
            }
            if (destBatch.is_active === false && destinationCourseId !== currentEnr.course_id) {
                return problem(context, req, 400, 'Validation Error', `Course '${destBatch.course_title}' is not active.`);
            }
            if (['completed', 'inactive', 'cancelled'].includes(String(destBatch.batch_status).toLowerCase())) {
                return problem(context, req, 400, 'Validation Error', `Batch '${destBatch.name}' is ${destBatch.batch_status}.`);
            }

            // Also check branch scope if context is branch-scoped
            if (context.restrictedBranchId && destinationBranchId !== context.restrictedBranchId) { // QA BUG-A-12
                return problem(context, req, 403, 'Forbidden', 'Cannot transfer student into another branch batch.');
            }

            // 6. Check destination batch capacity
            const destCapacity = Number(destBatch.capacity) || 25;
            if (destCapacity > 0 && destBatch.enrolled_count >= destCapacity) {
                return problem(context, req, 409, 'Batch Full', `Destination batch '${destBatch.name}' has reached maximum capacity (${destBatch.enrolled_count}/${destCapacity} seats).`);
            }

            // 7. Prevent duplicate active enrollment in destination course (if transferring to a different course)
            if (destinationCourseId !== currentEnr.course_id) {
                const dupCheck = await query<{ enrollment_id: string; batch_name: string }>(
                    `SELECT e.enrollment_id, b.name AS batch_name
                     FROM academics.enrollments e
                     JOIN academics.batches b ON b.batch_id = e.batch_id
                     WHERE e.student_id = $1
                       AND b.course_id = $2
                       AND e.tenant_id = $3
                       AND e.enrollment_id <> $4
                       AND e.status IN ('enrolled', 'confirmed', 'active', 'approved')`,
                    [studentId, destinationCourseId, context.tenantId, currentEnrollmentId]
                );

                if (dupCheck.length > 0) {
                    return problem(context, req, 409, 'Duplicate Active Enrollment',
                        `Student already has an active enrollment in course '${destBatch.course_title}' (Batch: ${dupCheck[0].batch_name}). Transferring to this course would result in a duplicate active enrollment.`);
                }
            }

            // 8. Timetable conflict check:
            // Check if destination batch schedule overlaps with any OTHER active batch of the student (excluding current batch being transferred from)
            const conflictRows = await query<{
                weekday: number;
                dest_start: string;
                dest_end: string;
                conflicting_batch_name: string;
                conflicting_course_title: string;
                other_start: string;
                other_end: string;
            }>(
                `SELECT 
                    s_dest.weekday,
                    s_dest.start_time AS dest_start,
                    s_dest.end_time AS dest_end,
                    b_other.name AS conflicting_batch_name,
                    c_other.title AS conflicting_course_title,
                    s_other.start_time AS other_start,
                    s_other.end_time AS other_end
                 FROM academics.batch_schedules s_dest
                 JOIN academics.batch_schedules s_other 
                     ON s_dest.weekday = s_other.weekday
                     AND s_dest.start_time < s_other.end_time
                     AND s_dest.end_time > s_other.start_time
                 JOIN academics.enrollments e_other 
                     ON e_other.batch_id = s_other.batch_id
                     AND e_other.student_id = $1
                     AND e_other.status IN ('enrolled', 'confirmed', 'active', 'approved')
                     AND e_other.enrollment_id <> $2
                     AND e_other.tenant_id = $3
                 JOIN academics.batches b_other ON b_other.batch_id = s_other.batch_id
                 JOIN academics.courses c_other ON c_other.course_id = b_other.course_id
                 WHERE s_dest.batch_id = $4
                   AND s_dest.tenant_id = $3
                 LIMIT 1`,
                [studentId, currentEnrollmentId, context.tenantId, destinationBatchId]
            );

            if (conflictRows.length > 0) {
                const conf = conflictRows[0];
                const weekdayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
                const dayName = weekdayNames[conf.weekday] || `Day ${conf.weekday}`;
                return problem(context, req, 409, 'Timetable Conflict',
                    `Timetable conflict detected: Destination batch schedule on ${dayName} (${conf.dest_start.slice(0, 5)} - ${conf.dest_end.slice(0, 5)}) overlaps with student's active enrollment in ${conf.conflicting_course_title} (${conf.conflicting_batch_name}: ${conf.other_start.slice(0, 5)} - ${conf.other_end.slice(0, 5)}).`);
            }

            // 9. Transfer, credit review and fee plan succeed or fail together
            const perform = (tx: Parameters<Parameters<typeof withTransaction>[0]>[0]): Promise<TransferResult> => executeCourseTransfer(tx, {
                tenantId: context.tenantId, actorId: context.actorId, studentId, fromEnrollmentId: currentEnrollmentId, toBatchId: destinationBatchId,
                transferDate, reason: transferReason, remarks, review, feePlan,
                waiver: body.waiveOldOutstanding ? { reason: waiverReason } : null,
            });
            // The review shows exactly what the transfer would do: it is carried out and rolled back
            if (body.dryRun === true) {
                let preview: TransferResult | null = null;
                const rollback = new Error('transfer preview');
                await withTransaction(async tx => {
                    preview = await perform(tx);
                    throw rollback;
                }).catch(err => {
                    if (err !== rollback) throw err;
                });
                const { summary, feePlan: plan, creditStatus, feePlanStatus, from, to } = preview!;
                return ok(context, {
                    dryRun: true, summary, creditStatus, feePlanStatus, from, to,
                    installments: plan?.installments.map(i => ({ installmentNumber: i.installmentNumber, dueDate: i.dueDate, gross: i.gross, credit: i.credit, payable: i.payable })) ?? null,
                });
            }
            const result: TransferResult = await withTransaction<TransferResult>(async tx => {
                const done: TransferResult = await perform(tx);
                // What was reviewed is what is saved: a payment or attendance change in between asks for another review
                const reviewed = body.reviewed as Record<string, unknown> | undefined;
                const changed = reviewed ? (['verifiedPaid', 'consumedAmount', 'eligibleCredit', 'approvedCredit', 'creditApplied', 'remainingCredit', 'payable', 'remainingOutstanding'] as const)
                    .filter(k => k in reviewed && (reviewed[k] ?? null) !== (done.summary[k] ?? null)) : [];
                if (changed.length > 0) throw billingError('conflict', 'The fee position has changed since it was reviewed. Review the transfer again.');
                return done;
            });

            await syncIdCardOnStudentChange(context.tenantId, studentId, context.actorId).catch(err => {
                console.error('ID card sync after course transfer failed:', err);
            });

            const next = result.feePlanStatus === 'pending' ? ' Finance can now review the credit and create the new fee plan.' : '';
            return ok(context, {
                success: true,
                message: `Course successfully transferred from ${currentEnr.course_title} (${currentEnr.batch_name}) to ${destBatch.course_title} (${destBatch.name}).${next}`,
                fromCourseTitle: currentEnr.course_title,
                fromBatchName: currentEnr.batch_name,
                toCourseTitle: destBatch.course_title,
                toBatchName: destBatch.name,
                transferId: result.transferId,
                newEnrollmentId: result.newEnrollmentId,
                creditStatus: result.creditStatus,
                feePlanStatus: result.feePlanStatus,
                approvedCredit: result.approvedCredit,
                creditBalance: result.creditBalance,
                oldOutstanding: result.oldOutstanding,
                summary: result.summary,
                feePlan: result.feePlan,
                studentId
            }, 200);
        }

        if (!String(body.firstName ?? '').trim() || !String(body.lastName ?? '').trim() || !String(body.email ?? '').trim()) {
            return problem(context, req, 400, 'Validation Error', 'First name, last name, and email are required fields.');
        }
        const firstName = personName(body.firstName, 'First name');
        const lastName = personName(body.lastName, 'Last name');
        const email = v.email(body.email, 'Email address') as string;
        const rawPhone = String(body.phone ?? '').trim();
        const photo = typeof body.photo === 'string' && body.photo ? body.photo.trim() : null;
        const { dateOfBirth, matriculationYear, academicStanding, batchId, branchId } = body;

        const photoError = photo ? photoProblem(photo, false) : null;
        if (photoError) return problem(context, req, 400, 'Validation Error', photoError);
        const formattedPhone: string | null = rawPhone ? formatMobile(rawPhone, body.countryCode) : null;

        // Validate guardian information if provided: everything is checked before the student is created
        const guardian = body.guardian;
        let formattedGuardianPhone: string | null = null;
        let existingGuardianId: string | null = null;
        let newGuardian: { firstName: string; lastName: string; email: string; relationship: string; photo?: string | null } | null = null;
        if (guardian) {
            if (guardian.mode === 'existing') {
                if (!guardian.guardianId) {
                    return problem(context, req, 400, 'Validation Error', 'Please select an existing guardian to link.');
                }
                existingGuardianId = v.uuid(guardian.guardianId, 'Guardian') as string;
                const [found] = await query(`SELECT 1 FROM academics.guardians WHERE guardian_id = $1 AND tenant_id = $2`, [existingGuardianId, context.tenantId]);
                if (!found) return problem(context, req, 404, 'Not Found', 'The selected guardian was not found in this academy.');
                // A branch user links only parents of their own branch's students (QA F7-15)
                await requireGuardianInScope(context, existingGuardianId);
            } else {
                if (!String(guardian.firstName ?? '').trim() || !String(guardian.lastName ?? '').trim()) {
                    return problem(context, req, 400, 'Validation Error', 'Guardian first and last name are required.');
                }
                const relationship = v.text(guardian.relationship, 'Relationship', { max: 50, optional: true }) ?? 'Parent';
                if (!GUARDIAN_RELATIONSHIPS.includes(relationship)) v.invalid('Choose the guardian\'s relationship from the list.');
                const rawGuardianPhoto = typeof guardian.photo === 'string' ? guardian.photo.trim() : '';
                let validatedGuardianPhoto: string | null = null;
                if (rawGuardianPhoto) {
                    const photoMatch = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(rawGuardianPhoto);
                    if (!photoMatch) return problem(context, req, 400, 'Validation Error', 'Guardian photo must be a PNG, JPG or WebP image.');
                    if (Math.floor((photoMatch[2].length * 3) / 4) > 2 * 1024 * 1024) {
                        return problem(context, req, 400, 'Validation Error', 'Guardian photo must be 2 MB or smaller.');
                    }
                    validatedGuardianPhoto = rawGuardianPhoto;
                }
                newGuardian = {
                    firstName: personName(guardian.firstName, 'Guardian first name'),
                    lastName: personName(guardian.lastName, 'Guardian last name'),
                    email: v.email(guardian.email, 'Guardian email address') as string,
                    relationship,
                    photo: validatedGuardianPhoto,
                };
                const gRawPhone = String(guardian.phone ?? '').trim();
                if (!gRawPhone) {
                    return problem(context, req, 400, 'Validation Error', 'Guardian phone number is required.');
                }
                formattedGuardianPhone = formatMobile(gRawPhone, guardian.countryCode, true);
                // One parent record per email: a known parent is linked, not created twice
                const [taken] = await query<{ first_name: string; last_name: string }>(
                    `SELECT first_name, last_name FROM academics.guardians WHERE tenant_id = $1 AND lower(email) = $2 LIMIT 1`,
                    [context.tenantId, newGuardian.email]
                );
                if (taken) {
                    const existingName = `${taken.first_name ?? ''} ${taken.last_name ?? ''}`.trim();
                    const who = existingName ? ` (${existingName})` : '';
                    return problem(
                        context,
                        req,
                        409,
                        'Conflict',
                        `A parent${who} with email "${newGuardian.email}" already exists. Use "Link Existing Guardian" in Step 2 to link this student to them.`
                    );
                }
            }
        }

        // Process & validate Student ID (enrollment_number)
        const rawStudentCode = body.enrollmentNumber || body.studentCode || body.studentIdCode;
        let studentCode: string | null = null;
        if (typeof rawStudentCode === 'string' && rawStudentCode.trim()) {
            studentCode = rawStudentCode.trim().toUpperCase();
            if (!/^[A-Z0-9_-]{2,30}$/.test(studentCode)) {
                return problem(context, req, 400, 'Validation Error', 'Student ID must be 2 to 30 characters containing only letters, numbers, hyphens, and underscores (e.g. STUD-01).');
            }
            const existingCode = await query<{ student_id: string }>(
                `SELECT student_id FROM academics.students WHERE tenant_id = $1 AND enrollment_number = $2`,
                [context.tenantId, studentCode]
            );
            if (existingCode.length > 0) {
                return problem(context, req, 409, 'Conflict', `Student ID '${studentCode}' is already in use in your academy. Please choose a unique Student ID.`);
            }
        } else {
            // Auto-generate the next ID with the academy type's prefix (ATHLETE-01 for sports, …), like the UI (QA S-023)
            const [org] = await query<{ academy_type: string | null }>(`SELECT academy_type FROM tenant.organizations WHERE tenant_id = $1`, [context.tenantId]);
            const type = (org?.academy_type ?? '').toLowerCase();
            const idPrefix = type.includes('sport') ? 'ATHLETE' : type.includes('karate') || type.includes('martial') ? 'KARATE'
                : type.includes('dance') ? 'DANCE' : type.includes('music') ? 'MUSIC' : type.includes('art') ? 'ART' : 'STUD';
            const idPattern = `^${idPrefix}-([0-9]+)$`;
            const rows = await query<{ max_seq: number }>(
                `SELECT COALESCE(MAX(
                    CASE 
                        WHEN enrollment_number ~* $2 THEN
                            SUBSTRING(enrollment_number FROM $2)::INT
                        ELSE 0
                    END
                ), 0) + 1 AS max_seq
                FROM academics.students
                WHERE tenant_id = $1`,
                [context.tenantId, idPattern]
            );
            let nextSeq = rows[0]?.max_seq || 1;
            let candidate = `${idPrefix}-${String(nextSeq).padStart(2, '0')}`;
            while (true) {
                const dupCheck = await query<{ student_id: string }>(
                    `SELECT student_id FROM academics.students WHERE tenant_id = $1 AND enrollment_number = $2`,
                    [context.tenantId, candidate]
                );
                if (dupCheck.length === 0) break;
                nextSeq++;
                candidate = `${idPrefix}-${String(nextSeq).padStart(2, '0')}`;
            }
            studentCode = candidate;
        }

        // Installments chosen at registration must be paid within the course
        const planned: Array<{ dueDate?: string }> = Array.isArray(body.feeStructure?.installments) ? body.feeStructure.installments : [];
        if (planned.length > 1 || (planned.length === 1 && body.feeStructure.paymentType === 'installment')) {
            const dates = planned.map((i, n) => parseDate(i.dueDate, `Due date of installment ${n + 1}`));
            if (dates.some((d, n) => n > 0 && d <= dates[n - 1])) {
                return problem(context, req, 400, 'Validation Error', 'Due dates must be in order, each later than the one before.');
            }
            const courseId = body.courseId || body.feeStructure.courseId;
            const period = batchId ? await getBatchPeriod({ query }, context.tenantId, batchId)
                : courseId ? await getCoursePeriod({ query }, context.tenantId, courseId) : null;
            if (period) assertInstallmentsWithinCourse(period, dates);
        }

        // The same child twice: same name and the same email or mobile (siblings may share contact details) (QA S-019)
        {
            const phoneDigits10 = (formattedPhone ?? '').replace(/\D/g, '').slice(-10);
            const [dup] = await query<{ enrollment_number: string | null }>(
                `SELECT enrollment_number FROM academics.students
                 WHERE tenant_id = $1 AND lower(trim(first_name)) = lower($2) AND lower(trim(last_name)) = lower($3)
                   AND (lower(email) = $4 OR ($5 <> '' AND right(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), 10) = $5))
                 LIMIT 1`,
                [context.tenantId, firstName, lastName, email, phoneDigits10]);
            if (dup) {
                return problem(context, req, 409, 'Conflict', `${firstName} ${lastName} is already registered${dup.enrollment_number ? ` (${dup.enrollment_number})` : ''} with this email or mobile number.`);
            }
        }

        // Date of birth: a real date, not in the future and not more than 120 years ago
        const dob = v.date(dateOfBirth, 'Date of birth', { optional: true });
        if (dob) {
            const today = v.todayIn();
            if (dob > today) return problem(context, req, 400, 'Validation Error', 'Date of birth cannot be in the future.');
            if (Number(today.slice(0, 4)) - Number(dob.slice(0, 4)) > 120) {
                return problem(context, req, 400, 'Validation Error', 'Enter a realistic date of birth.');
            }
        }

        // The branch must be one of this academy's branches, not only a well-formed id (QA-A-03)
        if (context.branchId ?? branchId) {
            const [own] = await query(`SELECT 1 FROM tenant.branches WHERE tenant_id = $1 AND branch_id = $2`, [context.tenantId, v.uuid(context.branchId ?? branchId, 'Branch')]);
            if (!own) return problem(context, req, 404, 'Not Found', 'Branch not found.');
        }
        // The batch must belong to the chosen course and to the student's branch (same rule as action=add-course)
        if (batchId) {
            const [batch] = await query<{ name: string; course_id: string; branch_id: string | null; status: string | null; capacity: number; enrolled: number }>(
                `SELECT b.name, b.course_id, b.branch_id, b.status, b.capacity,
                        (SELECT COUNT(*) FROM academics.enrollments e WHERE e.batch_id = b.batch_id AND e.tenant_id = b.tenant_id AND e.status = ANY($3::text[]))::int AS enrolled
                 FROM academics.batches b WHERE b.batch_id = $1 AND b.tenant_id = $2`,
                [v.uuid(batchId, 'Batch'), context.tenantId, ACTIVE_ENROLLMENT]);
            if (!batch) return problem(context, req, 404, 'Not Found', 'Selected batch does not exist.');
            // Same seat and status rules as action=add-course (QA-A-04)
            if (CLOSED_BATCH.includes(String(batch.status ?? '').toLowerCase())) {
                return problem(context, req, 400, 'Validation Error', `Batch '${batch.name}' is ${batch.status}; it no longer takes new students.`);
            }
            const capacity = Number(batch.capacity) || 25;
            if (capacity > 0 && batch.enrolled >= capacity) {
                return problem(context, req, 400, 'Batch Full', `Selected batch '${batch.name}' has reached its maximum capacity (${batch.enrolled}/${capacity} seats).`);
            }
            const chosenCourse = body.courseId || body.feeStructure?.courseId;
            if (chosenCourse && chosenCourse !== batch.course_id) {
                return problem(context, req, 400, 'Validation Error', `Batch '${batch.name}' belongs to a different course.`);
            }
            const studentBranch = context.branchId ?? branchId ?? null;
            if (studentBranch && batch.branch_id && batch.branch_id !== studentBranch) {
                return problem(context, req, 400, 'Validation Error', `Batch '${batch.name}' does not belong to the student's branch.`);
            }
        }

        // Validate selected subjects (if enrolling in a course/batch) before creating student
        const initialRequestedSubjectIds: string[] | undefined = Array.isArray(body.subjectIds)
            ? body.subjectIds.map(String).filter(Boolean)
            : undefined;
        let resolvedCourseId: string | null = body.courseId || body.feeStructure?.courseId || null;
        if (!resolvedCourseId && batchId) {
            const [bCourse] = await query<{ course_id: string }>(
                `SELECT course_id FROM academics.batches WHERE batch_id = $1 AND tenant_id = $2`,
                [batchId, context.tenantId]
            );
            resolvedCourseId = bCourse?.course_id ?? null;
        }
        let resolvedSubjects: ResolvedEnrollmentSubjects | null = null;
        if (resolvedCourseId) {
            resolvedSubjects = await resolveCourseSubjects({ query }, context.tenantId, resolvedCourseId, initialRequestedSubjectIds);
        }

        // Fee structure (One-time or Installments): worked out and checked before the student is created, so a refused
        // discount or payment leaves nothing half saved
        const feeStructure = body.feeStructure;
        const rawWk = body.welcomeKit && typeof body.welcomeKit === 'object' ? body.welcomeKit : null;
        const wkSelected = Boolean(rawWk?.selected);
        const wkTemplateId = wkSelected && rawWk?.templateId ? String(rawWk.templateId).trim().slice(0, 120) : null;
        const wkTemplateName = wkSelected && rawWk?.templateName ? String(rawWk.templateName).trim().slice(0, 200) : null;
        const wkFeeMode = wkSelected ? (rawWk?.kitFeeMode === 'Charged separately' ? 'Charged separately' : 'Included in fee') : null;
        const authoritativeKitFee = (wkSelected && wkFeeMode === 'Charged separately') ? kitFeeOf(rawWk?.kitFee) : 0;

        const hasSubjectAdjustedFee = Boolean(
            resolvedSubjects && (
                resolvedSubjects.courseHasSubjectFees ||
                (resolvedSubjects.availableSubjects.length > 0 && resolvedSubjects.selectedSubjects.length < resolvedSubjects.availableSubjects.length)
            )
        );
        const baseTuitionAmount = hasSubjectAdjustedFee && resolvedSubjects
            ? resolvedSubjects.authoritativeCourseFee
            // The course's fee from the database, never the amount the form sends (QA BUG-A-03: a 24,000 course was invoiced at 1)
            : resolvedSubjects ? Number(resolvedSubjects.courseTuitionAmount || 0) : Number(feeStructure?.courseFee || 0);
        const resolvedPlan = resolvedCourseId && feeStructure
            ? await resolveFeePlanForCourse({ query }, context.tenantId, {
                courseId: resolvedCourseId,
                batchId: batchId || null,
                branchId: context.branchId ?? branchId ?? null,
                tuitionAmount: baseTuitionAmount,
                templatePlanId: feeStructure?.feePlanId || body.feePlanId || null,
            })
            : null;
        const authoritativeCourseFee = resolvedPlan ? resolvedPlan.grossTotal : baseTuitionAmount;
        const manualDiscount = v.num(feeStructure?.discountAmount, 'Discount', { min: 0, optional: true }) ?? 0;
        if (manualDiscount > authoritativeCourseFee + 0.005) {
            return problem(context, req, 400, 'Validation Error', 'Discount cannot exceed the course fee.');
        }
        const authoritativeDiscount = manualDiscount > 0 ? manualDiscount : (resolvedPlan?.discount ?? 0);
        // Server-calculated whenever the course is known: its fee less the recorded discount
        const baseCourseFinalFee = (hasSubjectAdjustedFee || resolvedSubjects || (resolvedPlan && resolvedPlan.additionalHeadsTotal > 0))
            ? Math.max(0, Math.round((authoritativeCourseFee - authoritativeDiscount) * 100) / 100)
            : Math.max(0, Math.round((Number(feeStructure?.finalFee || 0) - authoritativeKitFee) * 100) / 100);

        const authoritativeFinalFee = Math.round((baseCourseFinalFee + authoritativeKitFee) * 100) / 100;
        let wkFeeStatus: string = !wkSelected ? 'none' : (authoritativeKitFee > 0 ? 'pending' : 'included');
        const wkIssueStatus: string = wkSelected ? 'pending' : 'not_applicable';

        // Money received at registration: never more than the fee it pays, by a listed method
        const rawInitialPayment = feeStructure?.initialPayment;
        const initialPaymentAmount = v.num(rawInitialPayment?.amount, 'Initial payment', { min: 0, optional: true }) ?? 0;
        const initialPaymentMethod = v.text(rawInitialPayment?.paymentMethod, 'Payment method', { max: 50, optional: true }) ?? 'Cash';
        if (!PAYMENT_METHODS.includes(initialPaymentMethod)) v.invalid(`Payment method must be one of: ${PAYMENT_METHODS.join(', ')}.`);
        const initialPaymentReference = v.text(rawInitialPayment?.paymentReference, 'Payment reference', { max: 100, optional: true });
        const createsFeeInvoices = Boolean(feeStructure && (authoritativeFinalFee > 0 || (Array.isArray(feeStructure.installments) && feeStructure.installments.length > 0 && Number(feeStructure.finalFee) > 0)));
        const invoicedTotal = !createsFeeInvoices ? 0 : authoritativeFinalFee > 0 ? authoritativeFinalFee
            : (feeStructure.installments as Array<{ amount?: unknown }>).reduce((sum, i) => sum + (Number(i.amount) || 0), 0);
        if (initialPaymentAmount > invoicedTotal + 0.005) {
            return problem(context, req, 400, 'Validation Error', 'Initial payment cannot exceed the final fee.');
        }

        // Without billing.write the registration raises the course's own fee only: no payment, no discount, no fee typed in
        // the form (QA-A-01 / B-03). Checked before the student is created, so nothing is half saved.
        if (!mayBill(context)) {
            const legacyPaid = !createsFeeInvoices && String(body.feeStatus ?? '').trim().toLowerCase() === 'paid';
            if (initialPaymentAmount > 0 || legacyPaid || manualDiscount > 0) return problem(context, req, 403, 'Forbidden', BILLING_ONLY);
            // Without a course the amount could only come from the form
            if (createsFeeInvoices && !resolvedCourseId) return problem(context, req, 403, 'Forbidden', BILLING_ONLY);
        }

        // Branch-scoped users always enroll into their own branch
        const result = await callFn<{ studentId: string; enrollmentNumber: string }>('academics.fn_student_create',
            context.tenantId, firstName, lastName, email, formattedPhone, dob, studentCode,
            matriculationYear || null, academicStanding || null, batchId || null,
            context.branchId ?? branchId ?? null, context.actorId);

        if (photo && result?.studentId) {
            await query(
                `UPDATE academics.students SET profile = jsonb_set(COALESCE(profile, '{}'::jsonb), '{photo}', $1::jsonb) WHERE student_id = $2 AND tenant_id = $3`,
                [JSON.stringify(photo), result.studentId, context.tenantId]
            );
        }

        let createdEnrollmentId: string | null = null;
        let snapshottedSubjects: Array<{ subjectId: string; name: string; feeAmount: number; enrollmentSubjectId: string }> = [];

        if (result?.studentId && batchId) {
            const [enrRow] = await query<{ enrollment_id: string }>(
                `SELECT enrollment_id FROM academics.enrollments WHERE tenant_id = $1 AND student_id = $2 AND batch_id = $3 ORDER BY enrolled_at DESC LIMIT 1`,
                [context.tenantId, result.studentId, batchId]
            );
            createdEnrollmentId = enrRow?.enrollment_id ?? null;
            if (createdEnrollmentId && resolvedSubjects && resolvedSubjects.selectedSubjects.length > 0) {
                snapshottedSubjects = await snapshotEnrollmentSubjects(
                    { query }, context.tenantId, createdEnrollmentId, resolvedSubjects.selectedSubjects, context.actorId
                );
            }
        }

        if (result?.studentId && createsFeeInvoices) {
            let courseTitle = feeStructure.courseTitle || resolvedSubjects?.courseTitle || '';
            if (!courseTitle && (body.courseId || batchId)) {
                if (batchId) {
                    const bRows = await query<{ course_title: string }>(
                        `SELECT c.title as course_title FROM academics.batches b JOIN academics.courses c ON c.course_id = b.course_id WHERE b.batch_id = $1 AND b.tenant_id = $2`,
                        [batchId, context.tenantId]
                    );
                    courseTitle = bRows[0]?.course_title || '';
                } else if (body.courseId) {
                    const cRows = await query<{ title: string }>(
                        `SELECT title FROM academics.courses WHERE course_id = $1 AND tenant_id = $2`,
                        [body.courseId, context.tenantId]
                    );
                    courseTitle = cRows[0]?.title || '';
                }
            }

            const now = new Date();
            const yyyymm = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`;
            const period = now.toLocaleString('en-US', { month: 'short', year: 'numeric' });

            const maxInvRows = await query<{ max_inv: string | null }>(
                `SELECT MAX(invoice_number) as max_inv FROM billing.invoices WHERE tenant_id = $1 AND invoice_number LIKE $2`,
                [context.tenantId, `INV-${yyyymm}-%`]
            );
            let seq = 0;
            if (maxInvRows[0]?.max_inv) {
                const match = maxInvRows[0].max_inv.match(/INV-\d{6}-(\d+)/);
                if (match) seq = parseInt(match[1], 10);
            }
            const countRows = await query<{ count: string }>(
                `SELECT COUNT(*) as count FROM billing.invoices WHERE tenant_id = $1 AND invoice_number LIKE $2`,
                [context.tenantId, `INV-${yyyymm}-%`]
            );
            const initialCount = parseInt(countRows[0]?.count || '0', 10);
            if (initialCount > seq) seq = initialCount;

            let remainingInitialPay = initialPaymentAmount;
            const payMethod = initialPaymentMethod;
            const payRef = initialPaymentReference || `ADM-${result.enrollmentNumber || result.studentId.slice(0, 8)}`;

            const rawInstallments: Array<{ installmentNumber: number; dueDate: string; amount: number; designation?: string }> =
                Array.isArray(feeStructure.installments) && feeStructure.installments.length > 0
                    ? feeStructure.installments
                    : [{
                        installmentNumber: 1,
                        dueDate: new Date().toISOString().split('T')[0],
                        amount: authoritativeFinalFee,
                        designation: `${courseTitle ? courseTitle.trim() + ' ' : ''}Tuition — ${period}`
                    }];

            // Ensure installment amounts match authoritative backend payable fee
            const rawInstSum = Math.round(rawInstallments.reduce((s, i) => s + (Number(i.amount) || 0), 0) * 100) / 100;
            const installments = (authoritativeFinalFee > 0 && Math.abs(rawInstSum - authoritativeFinalFee) > 0.01)
                ? rawInstallments.map((inst, idx) => {
                    const cents = Math.round(authoritativeFinalFee * 100);
                    const base = Math.floor(cents / rawInstallments.length);
                    const extra = idx === rawInstallments.length - 1 ? cents - base * rawInstallments.length : 0;
                    return { ...inst, amount: (base + extra) / 100 };
                })
                : rawInstallments;

            let enrollmentPlanId: string | null = null;
            if (createdEnrollmentId && authoritativeFinalFee > 0) {
                const paymentMode = feeStructure.paymentType === 'installment' && installments.length > 1 ? 'installment' : 'one_time';
                const planCourseFee = Math.round((authoritativeFinalFee + authoritativeDiscount) * 100) / 100;
                const planNetFee = Math.max(0, Math.round((planCourseFee - authoritativeDiscount) * 100) / 100);
                const [planRow] = await query<{ enrollment_plan_id: string }>(
                    `INSERT INTO billing.enrollment_fee_plans (
                        tenant_id, student_id, enrollment_id, template_plan_id, payment_mode, frequency,
                        installment_count, credit_allocation, course_fee, discount_amount, net_fee, credit_applied, payable_amount,
                        additional_heads_amount, fee_head_snapshot, created_by_actor_id
                    ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'spread', $8, $9, $10, 0, $10, $11, $12::jsonb, $13)
                    ON CONFLICT (enrollment_id) WHERE status = 'active' DO UPDATE SET
                        course_fee = EXCLUDED.course_fee, discount_amount = EXCLUDED.discount_amount,
                        net_fee = EXCLUDED.net_fee, payable_amount = EXCLUDED.payable_amount,
                        additional_heads_amount = EXCLUDED.additional_heads_amount,
                        fee_head_snapshot = EXCLUDED.fee_head_snapshot
                    RETURNING enrollment_plan_id`,
                    [
                        context.tenantId,
                        result.studentId,
                        createdEnrollmentId,
                        resolvedPlan?.planId ?? null,
                        paymentMode,
                        paymentMode === 'installment' ? 'custom' : null,
                        installments.length,
                        planCourseFee,
                        authoritativeDiscount,
                        planNetFee,
                        (resolvedPlan?.additionalHeadsTotal ?? 0) + authoritativeKitFee,
                        resolvedPlan ? JSON.stringify({
                            planId: resolvedPlan.planId,
                            planName: resolvedPlan.planName,
                            tuitionAmount: resolvedPlan.tuitionAmount,
                            tuitionFeeHeadId: resolvedPlan.tuitionFeeHeadId,
                            additionalHeads: resolvedPlan.additionalHeads,
                            discountPercent: resolvedPlan.discountPercent,
                        }) : null,
                        context.actorId,
                    ]
                );
                enrollmentPlanId = planRow?.enrollment_plan_id ?? null;
            }

            let underpaidInvoiceId: string | null = null;
            for (let idx = 0; idx < installments.length; idx++) {
                const inst = installments[idx];
                seq++;
                let invNo = `INV-${yyyymm}-${String(seq).padStart(4, '0')}`;
                while (true) {
                    const existing = await query<{ invoice_id: string }>(
                        `SELECT invoice_id FROM billing.invoices WHERE tenant_id = $1 AND invoice_number = $2 LIMIT 1`,
                        [context.tenantId, invNo]
                    );
                    if (existing.length === 0) break;
                    seq++;
                    invNo = `INV-${yyyymm}-${String(seq).padStart(4, '0')}`;
                }
                const instAmount = Number(inst.amount) || 0;
                const dueDate = inst.dueDate ? new Date(inst.dueDate) : new Date(Date.now() + 15 * 86400000);
                const given = inst.designation?.trim();
                const named = given && courseTitle && !given.toLowerCase().includes(courseTitle.trim().toLowerCase())
                    ? `${given}: ${courseTitle.trim()} Tuition` : given;
                const designation = named || (installments.length > 1
                    ? `Installment ${inst.installmentNumber || (idx + 1)} of ${installments.length}: ${courseTitle ? courseTitle.trim() + ' ' : ''}Tuition`
                    : `${courseTitle ? courseTitle.trim() + ' ' : ''}Tuition — ${period}`);

                let paidAmount = 0;
                if (remainingInitialPay > 0) {
                    paidAmount = Math.min(instAmount, remainingInitialPay);
                    remainingInitialPay -= paidAmount;
                }
                const balanceAmount = Math.max(0, instAmount - paidAmount);
                const invStatus = balanceAmount <= 0 ? 'paid' : (paidAmount > 0 ? 'partially_paid' : 'pending');

                const invRows = await query<{ invoice_id: string }>(
                    `INSERT INTO billing.invoices (
                        tenant_id, invoice_number, student_id, billing_period,
                        subtotal_amount, total_amount, paid_amount, balance_amount,
                        due_date, status, designation, idempotency_key, enrollment_id, enrollment_plan_id, installment_number
                    ) VALUES (
                        $1, $2, $3, $4, $5, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14
                    ) RETURNING invoice_id`,
                    [
                        context.tenantId,
                        invNo,
                        result.studentId,
                        period,
                        instAmount,
                        paidAmount,
                        balanceAmount,
                        dueDate,
                        invStatus,
                        designation,
                        `student-create-inst-${result.studentId}-${idx}-${Date.now()}`,
                        createdEnrollmentId,
                        enrollmentPlanId,
                        inst.installmentNumber || (idx + 1),
                    ]
                );

                if (invRows[0]?.invoice_id) {
                    const invId = invRows[0].invoice_id;
                    let kitAllocatedOnInv = 0;
                    if (idx === 0 && authoritativeKitFee > 0) {
                        const existingKitItem = await query<{ item_id: string }>(
                            `SELECT item_id FROM billing.invoice_items WHERE invoice_id = $1 AND description LIKE 'Welcome Kit:%' LIMIT 1`,
                            [invId]
                        );
                        if (existingKitItem.length === 0) {
                            kitAllocatedOnInv = Math.min(instAmount, authoritativeKitFee);
                            if (kitAllocatedOnInv > 0) {
                                await query(
                                    `INSERT INTO billing.invoice_items (tenant_id, invoice_id, item_type, description, amount)
                                     VALUES ($1, $2, 'fee_head', $3, $4)`,
                                    [context.tenantId, invId, `Welcome Kit: ${wkTemplateName || 'Starter Kit'}`.slice(0, 250), kitAllocatedOnInv]
                                );
                                if (paidAmount >= kitAllocatedOnInv) {
                                    wkFeeStatus = 'paid';
                                }
                            }
                        }
                    }
                    const tuitionPortion = Math.max(0, Math.round((instAmount - kitAllocatedOnInv) * 100) / 100);
                    if (tuitionPortion > 0 && (snapshottedSubjects.length > 0 || (resolvedPlan?.additionalHeads.length ?? 0) > 0)) {
                        await recordSubjectInvoiceItems(
                            { query }, context.tenantId, invId, snapshottedSubjects, tuitionPortion, baseCourseFinalFee,
                            resolvedPlan ? { tuitionFeeHeadId: resolvedPlan.tuitionFeeHeadId, additionalHeads: resolvedPlan.additionalHeads } : undefined
                        );
                    }
                }

                // Less than the first installment was collected: the rest joins the remaining installments
                if (idx === 0 && paidAmount > 0 && balanceAmount > 0) underpaidInvoiceId = invRows[0]?.invoice_id ?? null;

                if (paidAmount > 0 && invRows.length > 0) {
                    const rcpNo = generateReceiptNumber();

                    await query(
                        `INSERT INTO billing.payments (
                            tenant_id, invoice_id, student_id, payment_reference, amount,
                            payment_method, status, receipt_number, recorded_by_actor_id
                        ) VALUES (
                            $1, $2, $3, $4, $5, $6, 'posted', $7, $8
                        )`,
                        [
                            context.tenantId,
                            invRows[0].invoice_id,
                            result.studentId,
                            payRef,
                            paidAmount,
                            payMethod,
                            rcpNo,
                            context.actorId
                        ]
                    );
                }
            }
            if (underpaidInvoiceId) {
                const invoiceId = underpaidInvoiceId;
                await withTransaction(tx => carryForwardShortfall(tx, { tenantId: context.tenantId, invoiceId, actorId: context.actorId }));
            }
        } else if (result?.studentId && (body.feeStatus === 'pending' || body.feeStatus === 'paid')) {
            const feeStatus = String(body.feeStatus).trim().toLowerCase();
            // Without billing.write the course's fee is invoiced, not the amount in the form (QA-A-01 / B-03)
            const rawFeeAmount = mayBill(context) && body.feeAmount !== undefined && body.feeAmount !== null && body.feeAmount !== '' ? Number(body.feeAmount) : null;
            let courseTitle = '';
            let amount = rawFeeAmount !== null && !isNaN(rawFeeAmount) && rawFeeAmount > 0 ? rawFeeAmount : 0;

            if (batchId) {
                const batchRows = await query<{ course_title: string; tuition_amount: string }>(
                    `SELECT c.title as course_title, c.tuition_amount FROM academics.batches b JOIN academics.courses c ON c.course_id = b.course_id WHERE b.batch_id = $1 AND b.tenant_id = $2`,
                    [batchId, context.tenantId]
                );
                if (batchRows.length > 0) {
                    courseTitle = batchRows[0].course_title || '';
                    if (amount === 0 && Number(batchRows[0].tuition_amount) > 0) {
                        amount = Number(batchRows[0].tuition_amount);
                    }
                }
            }

            if (amount > 0) {
                const now = new Date();
                const yyyymm = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`;
                const period = now.toLocaleString('en-US', { month: 'short', year: 'numeric' });
                const countRows = await query<{ count: string }>(
                    `SELECT COUNT(*) as count FROM billing.invoices WHERE tenant_id = $1 AND invoice_number LIKE $2`,
                    [context.tenantId, `INV-${yyyymm}-%`]
                );
                const seq = parseInt(countRows[0]?.count || '0', 10) + 1;
                const invNo = `INV-${yyyymm}-${String(seq).padStart(4, '0')}`;
                const designation = `${courseTitle ? courseTitle.trim() + ' ' : ''}Tuition — ${period}`;
                const isPaid = feeStatus === 'paid';
                const dueDate = isPaid ? now : new Date(Date.now() + 15 * 86400000);

                const invRows = await query<{ invoice_id: string }>(
                    `INSERT INTO billing.invoices (
                        tenant_id, invoice_number, student_id, billing_period,
                        subtotal_amount, total_amount, paid_amount, balance_amount,
                        due_date, status, designation, idempotency_key
                    ) VALUES (
                        $1, $2, $3, $4, $5, $5, $6, $7, $8, $9, $10, $11
                    ) RETURNING invoice_id`,
                    [
                        context.tenantId,
                        invNo,
                        result.studentId,
                        period,
                        amount,
                        isPaid ? amount : 0,
                        isPaid ? 0 : amount,
                        dueDate,
                        isPaid ? 'paid' : 'pending',
                        designation,
                        `student-create-${result.studentId}`
                    ]
                );

                if (isPaid && invRows.length > 0) {
                    const rcpNo = generateReceiptNumber();
                    await query(
                        `INSERT INTO billing.payments (
                            tenant_id, invoice_id, student_id, payment_reference, amount,
                            payment_method, status, receipt_number, recorded_by_actor_id
                        ) VALUES (
                            $1, $2, $3, $4, $5, 'Cash', 'posted', $6, $7
                        )`,
                        [
                            context.tenantId,
                            invRows[0].invoice_id,
                            result.studentId,
                            `ADM-${result.enrollmentNumber || result.studentId.slice(0, 8)}`,
                            amount,
                            rcpNo,
                            context.actorId
                        ]
                    );
                }
            }
        }

        let guardianCredentials: { name: string; email: string; password: string | null; existingAccount: boolean } | null = null;
        if (result?.studentId && existingGuardianId) {
            await callFn('academics.fn_guardian_link_student', context.tenantId, existingGuardianId, result.studentId, context.actorId);
        } else if (result?.studentId && newGuardian) {
            const createdGuardian = await callFn<{ guardianId: string }>('academics.fn_guardian_create',
                context.tenantId, newGuardian.firstName, newGuardian.lastName, newGuardian.relationship, formattedGuardianPhone, newGuardian.email, [result.studentId], context.actorId);

            if (newGuardian.photo && createdGuardian?.guardianId) {
                const [photoCol] = await query<{ found: number }>(
                    `SELECT 1 AS found FROM information_schema.columns WHERE table_schema = 'academics' AND table_name = 'guardians' AND column_name = 'photo'`
                );
                if (photoCol) {
                    await query(
                        `UPDATE academics.guardians SET photo = $1 WHERE tenant_id = $2 AND guardian_id = $3`,
                        [newGuardian.photo, context.tenantId, createdGuardian.guardianId]
                    );
                }
            }

            if (guardian.createLogin && createdGuardian?.guardianId) {
                const login = await enableGuardianLogin(context.tenantId, createdGuardian.guardianId, context.actorId);
                guardianCredentials = { name: `${newGuardian.firstName} ${newGuardian.lastName}`, ...login };
            }
        }

        if (result?.studentId) {
            await query(
                `UPDATE academics.students
                 SET welcome_kit_selected = $1,
                     welcome_kit_template_id = $2,
                     welcome_kit_template_name = $3,
                     welcome_kit_fee_mode = $4,
                     welcome_kit_fee = $5,
                     welcome_kit_fee_status = $6,
                     welcome_kit_issue_status = $7
                 WHERE student_id = $8 AND tenant_id = $9`,
                [
                    wkSelected,
                    wkTemplateId,
                    wkTemplateName,
                    wkFeeMode,
                    authoritativeKitFee,
                    wkFeeStatus,
                    wkIssueStatus,
                    result.studentId,
                    context.tenantId,
                ]
            );
        }

        if (result?.studentId && batchId) {
            await ensureStudentIdCard(context.tenantId, result.studentId, context.actorId, { mode: 'auto' }).catch(err => {
                console.error('Auto ID card generation after student creation failed:', err);
            });
        }

        if (result?.studentId) {
            const studentFullName = `${firstName} ${lastName}`.trim();
            await emitNotification({
                tenantId: context.tenantId,
                branchId: branchId || context.restrictedBranchId || context.branchId || null,
                batchId: batchId || null,
                module: 'students',
                eventType: 'student.registered',
                title: 'New Student Registered',
                message: `${studentFullName} (${result.enrollmentNumber || 'Enrolled'}) has been registered.`,
                priority: 'normal',
                entityType: 'student',
                entityId: result.studentId,
                link: '/dashboard/students',
                createdBy: context.actorId,
            });
            if (wkSelected && wkIssueStatus === 'pending') {
                await emitNotification({
                    tenantId: context.tenantId,
                    branchId: branchId || context.restrictedBranchId || context.branchId || null,
                    module: 'welcome_kits',
                    eventType: 'welcome_kit.pending',
                    title: 'Welcome Kit Pending Issue',
                    message: `Welcome kit${wkTemplateName ? ` (${wkTemplateName})` : ''} is pending issue for ${studentFullName}.`,
                    priority: 'normal',
                    entityType: 'welcome_kit',
                    entityId: result.studentId,
                    link: '/dashboard/welcome-kits',
                    createdBy: context.actorId,
                });
            }
        }

        return ok(context, { ...result, credentials: guardianCredentials }, 201);
    } catch (err) {
        // Two saves racing for the same Student ID: the unique index decides, with a friendly message
        const duplicate = v.conflictMessage(err, DUPLICATE_STUDENT_CODE);
        if (duplicate) return problem(context, req, 409, 'Conflict', duplicate);
        return fail(err, context, req);
    }
}

export async function PUT(req: NextRequest) {
    const context = await authorize(req, 'students.write');
    if (context instanceof Response) return context;

    try {
        const body = await req.json();
        const studentId = body.studentId;
        if (!studentId) {
            return problem(context, req, 400, 'Validation Error', 'Student ID is required.');
        }
        await requireStudentInScope(context, String(studentId));
        if (context.restrictedBranchId && body.branchId && body.branchId !== context.restrictedBranchId) {
            return problem(context, req, 403, 'Forbidden', 'You cannot move a student to another branch.');
        }
        if (body.batchId) await requireAssignedBatch(context, body.batchId, 'Choose a batch that is assigned to you.');

        if (!String(body.firstName ?? '').trim() || !String(body.lastName ?? '').trim() || !String(body.email ?? '').trim()) {
            return problem(context, req, 400, 'Validation Error', 'First name, last name, and email are required fields.');
        }
        const [current] = await query<{ branch_id: string | null; first_name: string; last_name: string; email: string | null; photo: string | null; status: string | null }>(
            `SELECT branch_id, first_name, last_name, email, profile->>'photo' AS photo, status FROM academics.students WHERE student_id = $1 AND tenant_id = $2`,
            [v.uuid(studentId, 'Student'), context.tenantId]
        );
        if (!current) return problem(context, req, 404, 'Not Found', 'Student not found.');

        // Same rules as registration. A value saved before these rules existed may stay as it is (only its length is checked),
        // so an older record can still be edited without retyping it.
        const keep = (value: unknown, stored: string | null) => stored !== null && String(value ?? '').trim() === stored.trim();
        const firstName = keep(body.firstName, current.first_name) ? v.requiredText(body.firstName, 'First name', { max: 100 }) : personName(body.firstName, 'First name');
        const lastName = keep(body.lastName, current.last_name) ? v.requiredText(body.lastName, 'Last name', { max: 100 }) : personName(body.lastName, 'Last name');
        const email = keep(String(body.email ?? '').toLowerCase(), current.email?.toLowerCase() ?? null)
            ? v.requiredText(String(body.email).toLowerCase(), 'Email address', { max: 254 })
            : v.email(body.email, 'Email address') as string;
        const rawPhone = body.phone ? String(body.phone).trim() : '';
        // The edit form sends "+91 9876543210" without a separate country code
        const phone = rawPhone ? formatMobile(rawPhone, body.countryCode ?? /^(\+\d{1,4})\s/.exec(rawPhone)?.[1]) : null;
        // Status left out keeps the saved one: an edit must not re-activate a withdrawn learner (QA-A-06)
        const status = body.status ? String(body.status).trim() : (current.status || 'active');
        if (!STUDENT_STATUSES.includes(status) && !(status === current.status && !body.status)) {
            return problem(context, req, 400, 'Validation Error', 'Status must be Active, On-Hold, Inquiry, Completed or Withdrawn.');
        }
        const branchId = body.branchId ? v.uuid(body.branchId, 'Branch') : null;
        // Only a branch of this academy (QA-A-03)
        if (branchId && branchId !== current.branch_id) {
            const [own] = await query(`SELECT 1 FROM tenant.branches WHERE tenant_id = $1 AND branch_id = $2`, [context.tenantId, branchId]);
            if (!own) return problem(context, req, 404, 'Not Found', 'Branch not found.');
        }
        const batchId = body.batchId ? v.uuid(body.batchId, 'Batch') : null;

        const photoInput = body.photo;
        const cleanPhoto = typeof photoInput === 'string' && photoInput.trim() ? photoInput.trim() : null;
        if (cleanPhoto && cleanPhoto !== current.photo) {
            const photoError = photoProblem(cleanPhoto, true);
            if (photoError) return problem(context, req, 400, 'Validation Error', photoError);
        }

        const rawStudentCode = body.enrollmentNumber || body.studentCode;
        let updateStudentCode: string | null = null;
        if (typeof rawStudentCode === 'string' && rawStudentCode.trim()) {
            updateStudentCode = rawStudentCode.trim().toUpperCase();
            if (!/^[A-Z0-9_-]{2,30}$/.test(updateStudentCode)) {
                return problem(context, req, 400, 'Validation Error', 'Student ID must be 2 to 30 characters containing only letters, numbers, hyphens, and underscores (e.g. STUD-01).');
            }
            const existingCode = await query<{ student_id: string }>(
                `SELECT student_id FROM academics.students WHERE tenant_id = $1 AND enrollment_number = $2 AND student_id <> $3`,
                [context.tenantId, updateStudentCode, studentId]
            );
            if (existingCode.length > 0) {
                return problem(context, req, 409, 'Conflict', `Student ID '${updateStudentCode}' is already in use by another student in your academy.`);
            }
        }

        // The same child twice, as at registration: same name and the same email or mobile as another student
        {
            const phoneDigits10 = (phone ?? '').replace(/\D/g, '').slice(-10);
            const [dup] = await query<{ enrollment_number: string | null }>(
                `SELECT enrollment_number FROM academics.students
                 WHERE tenant_id = $1 AND student_id <> $6 AND lower(trim(first_name)) = lower($2) AND lower(trim(last_name)) = lower($3)
                   AND (lower(email) = $4 OR ($5 <> '' AND right(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), 10) = $5))
                 LIMIT 1`,
                [context.tenantId, firstName, lastName, email, phoneDigits10, studentId]);
            if (dup) {
                return problem(context, req, 409, 'Conflict', `${firstName} ${lastName} is already registered${dup.enrollment_number ? ` (${dup.enrollment_number})` : ''} with this email or mobile number.`);
            }
        }

        // Check if student is being transferred/migrated to another branch
        const oldBranchId = current.branch_id;
        const newBranchId = branchId || null;
        const isBranchSwitched = Boolean(newBranchId && oldBranchId && newBranchId !== oldBranchId);

        // A new batch gets the same checks as action=add-course: the course and branch match, a free seat, and no second
        // active enrollment in the course. Keeping the current batch needs none.
        if (batchId) {
            const [already] = await query(
                `SELECT 1 FROM academics.enrollments WHERE tenant_id = $1 AND student_id = $2 AND batch_id = $3 AND status = ANY($4::text[])`,
                [context.tenantId, studentId, batchId, ACTIVE_ENROLLMENT]);
            if (!already) {
                const [batch] = await query<{ name: string; course_id: string; branch_id: string | null; capacity: number; course_title: string; enrolled: number; status: string | null }>(
                    `SELECT b.name, b.course_id, b.branch_id, b.capacity, c.title AS course_title, b.status,
                            (SELECT COUNT(*) FROM academics.enrollments e WHERE e.batch_id = b.batch_id AND e.tenant_id = b.tenant_id AND e.status = ANY($3::text[]))::int AS enrolled
                     FROM academics.batches b JOIN academics.courses c ON c.course_id = b.course_id
                     WHERE b.batch_id = $1 AND b.tenant_id = $2`,
                    [batchId, context.tenantId, ACTIVE_ENROLLMENT]);
                if (!batch) return problem(context, req, 404, 'Not Found', 'Selected batch does not exist.');
                if (body.courseId && body.courseId !== batch.course_id) {
                    return problem(context, req, 400, 'Validation Error', `Batch '${batch.name}' belongs to a different course.`);
                }
                const studentBranch = newBranchId ?? oldBranchId;
                if (studentBranch && batch.branch_id && batch.branch_id !== studentBranch) {
                    return problem(context, req, 400, 'Validation Error', `Batch '${batch.name}' does not belong to the student's branch.`);
                }
                if (CLOSED_BATCH.includes(String(batch.status ?? '').toLowerCase())) { // (QA-A-04)
                    return problem(context, req, 400, 'Validation Error', `Batch '${batch.name}' is ${batch.status}; it no longer takes new students.`);
                }
                const capacity = Number(batch.capacity) || 25;
                if (capacity > 0 && batch.enrolled >= capacity) {
                    return problem(context, req, 400, 'Batch Full', `Selected batch '${batch.name}' has reached its maximum capacity (${batch.enrolled}/${capacity} seats).`);
                }
                // Enrollments in the old branch are closed below when the branch changes, so they do not count
                const [dup] = await query<{ batch_name: string }>(
                    `SELECT b.name AS batch_name FROM academics.enrollments e JOIN academics.batches b ON b.batch_id = e.batch_id
                     WHERE e.tenant_id = $1 AND e.student_id = $2 AND b.course_id = $3 AND e.status = ANY($4::text[])
                       AND ($5::uuid IS NULL OR b.branch_id = $5)
                     LIMIT 1`,
                    [context.tenantId, studentId, batch.course_id, ACTIVE_ENROLLMENT, isBranchSwitched ? newBranchId : null]);
                if (dup) {
                    return problem(context, req, 409, 'Conflict', `Student is already actively enrolled in this course ("${batch.course_title}") in batch "${dup.batch_name}". Use Transfer Course to move them to another batch.`);
                }
            }
        }

        // Without billing.write the fee shortcut below may only raise the course fee for a learner with no invoice yet.
        // Marking paid, changing the amount or voiding is Finance work; checked before anything is saved (QA-A-01 / B-03).
        let feeShortcutAllowed = true;
        const requestedFeeStatus = body.feeStatus ? String(body.feeStatus).trim().toLowerCase() : null;
        if (requestedFeeStatus && !mayBill(context)) {
            const [latest] = await query<{ total_amount: string; status: string }>(
                `SELECT total_amount, status FROM billing.invoices WHERE student_id = $1 AND tenant_id = $2 AND status <> 'void' ORDER BY created_at DESC LIMIT 1`,
                [studentId, context.tenantId]);
            const sentAmount = body.feeAmount !== undefined && body.feeAmount !== null && body.feeAmount !== '' ? Number(body.feeAmount) : null;
            if (latest) {
                // The form sends back what it showed: that is no change; anything else is
                const unpaid = (s: string) => s === 'paid' ? 'paid' : s === 'none' || s === 'void' ? 'none' : 'pending';
                const sameAmount = sentAmount === null || Number.isNaN(sentAmount) || Math.abs(sentAmount - Number(latest.total_amount)) < 0.005;
                if (unpaid(requestedFeeStatus) !== unpaid(latest.status) || !sameAmount) return problem(context, req, 403, 'Forbidden', BILLING_ONLY);
                feeShortcutAllowed = false;
            } else if (requestedFeeStatus === 'paid') {
                return problem(context, req, 403, 'Forbidden', BILLING_ONLY);
            }
        }

        // Update student record with tenant scoping
        const updateRes = await query<{
            student_id: string;
            enrollment_number: string;
            first_name: string;
            last_name: string;
            email: string;
            phone: string | null;
            status: string;
        }>(
            `UPDATE academics.students
             SET first_name = $1,
                 last_name = $2,
                 email = $3,
                 phone = $4,
                 status = $5,
                 branch_id = COALESCE($6, branch_id),
                 enrollment_number = COALESCE($7, enrollment_number),
                 updated_at = clock_timestamp()
             WHERE student_id = $8 AND tenant_id = $9
             RETURNING student_id, enrollment_number, first_name, last_name, email, phone, status`,
            [firstName, lastName, email, phone, status, newBranchId, updateStudentCode, studentId, context.tenantId]
        );

        if (updateRes.length === 0) {
            return problem(context, req, 404, 'Not Found', 'Student not found.');
        }
        // A withdrawn student leaves their batches: no capacity, roll call, marks or ID card any more (QA BUG-A-02/P-06)
        if (status === 'withdrawn') {
            await query(
                `UPDATE academics.enrollments SET status = 'dropped'
                 WHERE tenant_id = $1 AND student_id = $2 AND status NOT IN ('cancelled', 'rejected', 'expired', 'transferred', 'dropped', 'completed')`,
                [context.tenantId, studentId]);
        }

        // Update or remove profile photo if provided (checked above, before anything was saved)
        if (photoInput !== undefined) {
            if (cleanPhoto) {
                await query(
                    `UPDATE academics.students
                     SET profile = jsonb_set(COALESCE(profile, '{}'::jsonb), '{photo}', $1::jsonb)
                     WHERE student_id = $2 AND tenant_id = $3`,
                    [JSON.stringify(cleanPhoto), studentId, context.tenantId]
                );
            } else {
                await query(
                    `UPDATE academics.students
                     SET profile = COALESCE(profile, '{}'::jsonb) - 'photo'
                     WHERE student_id = $1 AND tenant_id = $2`,
                    [studentId, context.tenantId]
                );
            }
        }

        // When switching/migrating student to another branch, remove them from batches belonging to the previous branch
        if (isBranchSwitched) {
            // Enrollments with fee records are closed, not deleted, so their history stays
            await query(
                `UPDATE academics.enrollments e
                 SET status = 'transferred', transfer_reason = 'Branch change', transferred_at = clock_timestamp()
                 WHERE e.student_id = $1 AND e.tenant_id = $2 AND e.status IN ('enrolled', 'confirmed', 'active', 'approved')
                   AND e.batch_id IN (SELECT batch_id FROM academics.batches WHERE branch_id <> $3 AND tenant_id = $2)
                   AND EXISTS (SELECT 1 FROM billing.invoices i WHERE i.enrollment_id = e.enrollment_id)`,
                [studentId, context.tenantId, newBranchId]
            );
            await query(
                `DELETE FROM academics.enrollments
                 WHERE student_id = $1
                   AND tenant_id = $2
                   AND NOT EXISTS (SELECT 1 FROM billing.invoices i WHERE i.enrollment_id = enrollments.enrollment_id)
                   AND NOT EXISTS (SELECT 1 FROM billing.course_transfers t WHERE enrollments.enrollment_id IN (t.from_enrollment_id, t.to_enrollment_id))
                   AND batch_id IN (
                       SELECT batch_id FROM academics.batches
                       WHERE branch_id <> $3 AND tenant_id = $2
                   )`,
                [studentId, context.tenantId, newBranchId]
            );
        }

        // If batchId is specified, enroll or update student batch enrollment
        let assignedBatch: { batchName: string; programName: string | null } | null = null;
        if (batchId && status !== 'withdrawn') { // a withdrawn student is not put back into a batch (QA BUG-A-02)
            const [already] = await query<{ found: number }>(
                `SELECT 1 AS found FROM academics.enrollments WHERE tenant_id = $1 AND student_id = $2 AND batch_id = $3 AND status = 'enrolled'`,
                [context.tenantId, studentId, batchId]);
            if (!already) assignedBatch = await batchLabels(context.tenantId, batchId);
            await query(
                `INSERT INTO academics.enrollments (tenant_id, student_id, batch_id, status)
                 VALUES ($1, $2, $3, 'enrolled')
                 ON CONFLICT (student_id, batch_id) DO UPDATE SET status = 'enrolled'
                 WHERE enrollments.status NOT IN ('transferred', 'completed')`,
                [context.tenantId, studentId, batchId]
            );
            await query(
                `UPDATE billing.invoices SET enrollment_id = billing.fn_invoice_enrollment_resolve(tenant_id, student_id, designation, TRUE)
                 WHERE tenant_id = $1 AND student_id = $2 AND enrollment_id IS NULL AND status <> 'void'
                   AND EXISTS (SELECT 1 FROM academics.courses c WHERE c.tenant_id = $1 AND position(lower(trim(c.title)) IN lower(designation)) > 0)`,
                [context.tenantId, studentId]
            );
        }

        // Process fee status update if provided
        const feeStatus = feeShortcutAllowed ? requestedFeeStatus : null;
        // Without billing.write the course's fee is used, never an amount from the form (QA-A-01 / B-03)
        const rawFeeAmount = mayBill(context) && body.feeAmount !== undefined && body.feeAmount !== null && body.feeAmount !== '' ? Number(body.feeAmount) : null;

        // The shortcut rewrites the latest invoice, so it is only for a single unpaid one: never for a student on an
        // installment schedule or when that invoice has payments
        const [managed] = feeStatus ? await query<{ found: number }>(
            `SELECT 1 AS found FROM billing.enrollment_fee_plans WHERE student_id = $1 AND tenant_id = $2
             UNION ALL
             SELECT 1 FROM billing.invoices WHERE student_id = $1 AND tenant_id = $2 AND status <> 'void' AND designation ~ '^Installment [0-9]+ of [0-9]+'
             UNION ALL
             SELECT 1 FROM billing.payments p WHERE p.tenant_id = $2 AND p.status NOT IN ('rejected', 'refunded')
               AND p.invoice_id = (SELECT invoice_id FROM billing.invoices WHERE student_id = $1 AND tenant_id = $2 AND status <> 'void' ORDER BY created_at DESC LIMIT 1)
             LIMIT 1`,
            [studentId, context.tenantId]
        ) : [];
        if (feeStatus && !managed) {
            const existingInvoices = await query<{ invoice_id: string; total_amount: string; status: string; balance_amount: string }>(
                `SELECT invoice_id, total_amount, status, balance_amount FROM billing.invoices WHERE student_id = $1 AND tenant_id = $2 AND status <> 'void' ORDER BY created_at DESC LIMIT 1`,
                [studentId, context.tenantId]
            );

            if (existingInvoices.length > 0) {
                const inv = existingInvoices[0];
                // Marking paid settles the invoice at its own total; it never rewrites the total to the amount typed (QA-A-01)
                const amount = feeStatus !== 'paid' && rawFeeAmount !== null && !isNaN(rawFeeAmount) && rawFeeAmount > 0 ? rawFeeAmount : Number(inv.total_amount);

                if (feeStatus === 'paid') {
                    await query(
                        `UPDATE billing.invoices SET total_amount = $1, subtotal_amount = $1, paid_amount = $1, balance_amount = 0, status = 'paid', updated_at = clock_timestamp() WHERE invoice_id = $2`,
                        [amount, inv.invoice_id]
                    );
                    const existingPayments = await query<{ payment_id: string }>(
                        `SELECT payment_id FROM billing.payments WHERE invoice_id = $1 AND tenant_id = $2`,
                        [inv.invoice_id, context.tenantId]
                    );
                    if (existingPayments.length === 0) {
                        const rcpNo = generateReceiptNumber();
                        await query(
                            `INSERT INTO billing.payments (
                                tenant_id, invoice_id, student_id, payment_reference, amount,
                                payment_method, status, receipt_number, recorded_by_actor_id
                            ) VALUES (
                                $1, $2, $3, $4, $5, 'Cash', 'posted', $6, $7
                            )`,
                            [
                                context.tenantId,
                                inv.invoice_id,
                                studentId,
                                `STU-UPD-${studentId.slice(0, 8)}`,
                                amount,
                                rcpNo,
                                context.actorId
                            ]
                        );
                    }
                } else if (feeStatus === 'pending') {
                    await query(
                        `UPDATE billing.invoices SET total_amount = $1, subtotal_amount = $1, paid_amount = 0, balance_amount = $1, status = 'pending', updated_at = clock_timestamp() WHERE invoice_id = $2`,
                        [amount, inv.invoice_id]
                    );
                } else if (feeStatus === 'none') {
                    await query(
                        `UPDATE billing.invoices SET status = 'void', balance_amount = 0, updated_at = clock_timestamp() WHERE invoice_id = $1`,
                        [inv.invoice_id]
                    );
                }
            } else if (feeStatus === 'pending' || feeStatus === 'paid') {
                let courseTitle = '';
                let amount = rawFeeAmount !== null && !isNaN(rawFeeAmount) && rawFeeAmount > 0 ? rawFeeAmount : 0;

                const effectiveBatchId = batchId || (
                    await query<{ batch_id: string }>(
                        `SELECT batch_id FROM academics.enrollments WHERE student_id = $1 AND status IN ('enrolled', 'confirmed', 'active', 'approved') LIMIT 1`,
                        [studentId]
                    )
                )[0]?.batch_id;

                if (effectiveBatchId) {
                    const batchRows = await query<{ course_title: string; tuition_amount: string }>(
                        `SELECT c.title as course_title, c.tuition_amount FROM academics.batches b JOIN academics.courses c ON c.course_id = b.course_id WHERE b.batch_id = $1`,
                        [effectiveBatchId]
                    );
                    if (batchRows.length > 0) {
                        courseTitle = batchRows[0].course_title || '';
                        if (amount === 0 && Number(batchRows[0].tuition_amount) > 0) {
                            amount = Number(batchRows[0].tuition_amount);
                        }
                    }
                }

                if (amount > 0) {
                    const now = new Date();
                    const yyyymm = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`;
                    const period = now.toLocaleString('en-US', { month: 'short', year: 'numeric' });
                    const countRows = await query<{ count: string }>(
                        `SELECT COUNT(*) as count FROM billing.invoices WHERE tenant_id = $1 AND invoice_number LIKE $2`,
                        [context.tenantId, `INV-${yyyymm}-%`]
                    );
                    const seq = parseInt(countRows[0]?.count || '0', 10) + 1;
                    const invNo = `INV-${yyyymm}-${String(seq).padStart(4, '0')}`;
                    const designation = `${courseTitle ? courseTitle.trim() + ' ' : ''}Tuition — ${period}`;
                    const isPaid = feeStatus === 'paid';
                    const dueDate = isPaid ? now : new Date(Date.now() + 15 * 86400000);

                    const invRows = await query<{ invoice_id: string }>(
                        `INSERT INTO billing.invoices (
                            tenant_id, invoice_number, student_id, billing_period,
                            subtotal_amount, total_amount, paid_amount, balance_amount,
                            due_date, status, designation, idempotency_key
                        ) VALUES (
                            $1, $2, $3, $4, $5, $5, $6, $7, $8, $9, $10, $11
                        ) RETURNING invoice_id`,
                        [
                            context.tenantId,
                            invNo,
                            studentId,
                            period,
                            amount,
                            isPaid ? amount : 0,
                            isPaid ? 0 : amount,
                            dueDate,
                            isPaid ? 'paid' : 'pending',
                            designation,
                            `student-update-${studentId}-${Date.now()}`
                        ]
                    );
                    // A tuition line, so the invoice counts in the fee-head report like every other tuition invoice (QA NEW-02, retest B)
                    if (invRows[0]?.invoice_id) {
                        await query(
                            `INSERT INTO billing.invoice_items (tenant_id, invoice_id, item_type, description, amount) VALUES ($1, $2, 'tuition', $3, $4)`,
                            [context.tenantId, invRows[0].invoice_id, designation, amount]);
                    }

                    if (isPaid && invRows.length > 0) {
                        const rcpNo = generateReceiptNumber();
                        await query(
                            `INSERT INTO billing.payments (
                                tenant_id, invoice_id, student_id, payment_reference, amount,
                                payment_method, status, receipt_number, recorded_by_actor_id
                            ) VALUES (
                                $1, $2, $3, $4, $5, 'Cash', 'posted', $6, $7
                            )`,
                            [
                                context.tenantId,
                                invRows[0].invoice_id,
                                studentId,
                                `STU-UPD-${studentId.slice(0, 8)}`,
                                amount,
                                rcpNo,
                                context.actorId
                            ]
                        );
                    }
                }
            }
        }

        // Audit compliance log
        await query(
            `INSERT INTO audit.compliance_logs (tenant_id, actor_id, action, entity_type, entity_id, correlation_id, details)
             VALUES ($1, $2, 'student.updated', 'student', $3, gen_random_uuid(), $4::jsonb)`,
            [
                context.tenantId,
                context.actorId,
                studentId,
                JSON.stringify({
                    name: `${firstName} ${lastName}`,
                    status,
                    phone,
                    batchId: batchId || undefined,
                    // The fee shortcut changes money, so the audit names it (QA-A-01)
                    feeStatus: feeStatus || undefined,
                    feeAmount: feeStatus && rawFeeAmount !== null ? rawFeeAmount : undefined,
                })
            ]
        );

        await syncIdCardOnStudentChange(context.tenantId, studentId, context.actorId).catch(err => {
            console.error('ID card sync after student update failed:', err);
        });

        await emitNotification({
            tenantId: context.tenantId,
            branchId: branchId || context.restrictedBranchId || context.branchId || null,
            batchId: batchId || null,
            module: 'students',
            // A new batch is the news; otherwise it is a profile update
            eventType: assignedBatch ? 'student.batch_assigned' : 'student.updated',
            title: assignedBatch ? 'Student assigned to a batch' : 'Student Profile Updated',
            message: assignedBatch
                ? `${firstName} ${lastName} has been assigned to ${assignedBatch.batchName}${assignedBatch.programName ? ` (${assignedBatch.programName})` : ''}.`
                : `Profile for ${firstName} ${lastName} was updated.`,
            priority: assignedBatch ? 'normal' : 'low',
            entityType: 'student',
            entityId: studentId,
            link: `/dashboard/students?focus=${studentId}`,
            createdBy: context.actorId,
        });

        return ok(context, { success: true, student: updateRes[0] });
    } catch (err) {
        // Two saves racing for the same Student ID: the unique index decides, with a friendly message
        const duplicate = v.conflictMessage(err, DUPLICATE_STUDENT_CODE);
        if (duplicate) return problem(context, req, 409, 'Conflict', duplicate);
        return fail(err, context, req);
    }
}

export async function PATCH(req: NextRequest) {
    const context = await authorize(req, 'students.write');
    if (context instanceof Response) return context;
    try {
        const body = await req.json();
        const studentId = String(body.studentId ?? '').trim();
        if (!studentId) {
            return problem(context, req, 400, 'Validation Error', 'Student ID is required.');
        }
        await requireStudentInScope(context, studentId);

        const action = String(body.action ?? 'updateWelcomeKit');
        const currentRows = await query<{
            welcome_kit_selected: boolean;
            welcome_kit_template_id: string | null;
            welcome_kit_template_name: string | null;
            welcome_kit_fee_mode: string | null;
            welcome_kit_fee: string;
            welcome_kit_fee_status: string;
            welcome_kit_issue_status: string;
        }>(
            `SELECT welcome_kit_selected, welcome_kit_template_id, welcome_kit_template_name,
                    welcome_kit_fee_mode, welcome_kit_fee::text, welcome_kit_fee_status, welcome_kit_issue_status
             FROM academics.students WHERE student_id = $1 AND tenant_id = $2`,
            [studentId, context.tenantId]
        );
        if (currentRows.length === 0) {
            return problem(context, req, 404, 'Not Found', 'Student not found.');
        }
        const current = currentRows[0];

        if (action === 'updateWelcomeKitIssue') {
            const rawStatus = String(body.issueStatus ?? 'pending');
            const normalized = rawStatus === 'Fully Issued' || rawStatus === 'fully_issued'
                ? 'fully_issued'
                : rawStatus === 'Partially Issued' || rawStatus === 'partially_issued'
                    ? 'partially_issued'
                    : 'pending';
            const tplId = body.templateId ? String(body.templateId).trim().slice(0, 120) : current.welcome_kit_template_id;
            const tplName = body.templateName ? String(body.templateName).trim().slice(0, 200) : current.welcome_kit_template_name;
            await query(
                `UPDATE academics.students
                 SET welcome_kit_selected = TRUE,
                     welcome_kit_template_id = COALESCE($1, welcome_kit_template_id),
                     welcome_kit_template_name = COALESCE($2, welcome_kit_template_name),
                     welcome_kit_issue_status = $3,
                     updated_at = clock_timestamp()
                 WHERE student_id = $4 AND tenant_id = $5`,
                [tplId, tplName, normalized, studentId, context.tenantId]
            );
            return ok(context, { success: true, issueStatus: normalized });
        }

        // action === 'updateWelcomeKit'
        if (current.welcome_kit_issue_status === 'partially_issued' || current.welcome_kit_issue_status === 'fully_issued') {
            return problem(context, req, 400, 'Conflict', 'Cannot change Welcome Kit selection after kit items have already been issued.');
        }

        const selected = Boolean(body.selected);
        if (!selected) {
            if (current.welcome_kit_fee_status === 'paid') {
                return problem(context, req, 400, 'Conflict', 'Cannot remove Welcome Kit after its fee has already been paid.');
            }
            // Cancel only unpaid standalone Welcome Kit invoices; preserve paid/course invoices
            await query(
                `UPDATE billing.invoices
                 SET status = 'cancelled'
                 WHERE tenant_id = $1 AND student_id = $2
                   AND designation LIKE 'Welcome Kit:%'
                   AND COALESCE(paid_amount, 0) = 0
                   AND status IN ('pending', 'overdue')`,
                [context.tenantId, studentId]
            );
            await query(
                `UPDATE academics.students
                 SET welcome_kit_selected = FALSE,
                     welcome_kit_template_id = NULL,
                     welcome_kit_template_name = NULL,
                     welcome_kit_fee_mode = NULL,
                     welcome_kit_fee = 0,
                     welcome_kit_fee_status = 'none',
                     welcome_kit_issue_status = 'not_applicable',
                     updated_at = clock_timestamp()
                 WHERE student_id = $1 AND tenant_id = $2`,
                [studentId, context.tenantId]
            );
            return ok(context, { success: true, selected: false, feeStatus: 'none', issueStatus: 'not_applicable' });
        }

        const tplId = body.templateId ? String(body.templateId).trim().slice(0, 120) : null;
        const tplName = body.templateName ? String(body.templateName).trim().slice(0, 200) : 'Welcome Kit';
        const feeMode = body.kitFeeMode === 'Charged separately' ? 'Charged separately' : 'Included in fee';
        const kitFee = feeMode === 'Charged separately' ? kitFeeOf(body.kitFee) : 0;

        let nextFeeStatus = feeMode === 'Included in fee' || kitFee <= 0 ? 'included' : 'pending';
        if (kitFee > 0) {
            // Duplicate-charge guard: check if an active Welcome Kit line item already exists
            const existingKitCharge = await query<{ invoice_id: string; status: string }>(
                `SELECT i.invoice_id, i.status
                 FROM billing.invoice_items it
                 JOIN billing.invoices i ON i.invoice_id = it.invoice_id
                 WHERE i.tenant_id = $1 AND i.student_id = $2
                   AND it.description LIKE 'Welcome Kit:%'
                   AND i.status <> 'cancelled'
                 LIMIT 1`,
                [context.tenantId, studentId]
            );
            if (existingKitCharge.length > 0) {
                nextFeeStatus = existingKitCharge[0].status === 'paid' ? 'paid' : 'pending';
            } else {
                const now = new Date();
                const yyyymm = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`;
                const period = now.toLocaleString('en-US', { month: 'short', year: 'numeric' });
                const invNo = `INV-${yyyymm}-WK-${Date.now().toString().slice(-4)}`;
                const [inv] = await query<{ invoice_id: string }>(
                    `INSERT INTO billing.invoices (
                        tenant_id, invoice_number, student_id, billing_period,
                        subtotal_amount, total_amount, paid_amount, balance_amount,
                        due_date, status, designation, idempotency_key
                    ) VALUES (
                        $1, $2, $3, $4, $5, $5, 0, $5, CURRENT_DATE + 7, 'pending', $6, $7
                    ) RETURNING invoice_id`,
                    [context.tenantId, invNo, studentId, period, kitFee, `Welcome Kit: ${tplName}`.slice(0, 250), `welcome-kit-${studentId}-${Date.now()}`]
                );
                if (inv?.invoice_id) {
                    await query(
                        `INSERT INTO billing.invoice_items (tenant_id, invoice_id, item_type, description, amount)
                         VALUES ($1, $2, 'fee_head', $3, $4)`,
                        [context.tenantId, inv.invoice_id, `Welcome Kit: ${tplName}`.slice(0, 250), kitFee]
                    );
                }
            }
        }

        await query(
            `UPDATE academics.students
             SET welcome_kit_selected = TRUE,
                 welcome_kit_template_id = $1,
                 welcome_kit_template_name = $2,
                 welcome_kit_fee_mode = $3,
                 welcome_kit_fee = $4,
                 welcome_kit_fee_status = $5,
                 welcome_kit_issue_status = 'pending',
                 updated_at = clock_timestamp()
             WHERE student_id = $6 AND tenant_id = $7`,
            [tplId, tplName, feeMode, kitFee, nextFeeStatus, studentId, context.tenantId]
        );
        return ok(context, { success: true, selected: true, feeStatus: nextFeeStatus, issueStatus: 'pending' });
    } catch (err) {
        return fail(err, context, req);
    }
}
