import { NextRequest } from 'next/server';
import { callFn, query } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';

/**
 * Reports, Dashboards & Compliance Audit API — branch-scoped
 * Traceability: TDD Section 10.4, 20; PLT-009
 */
export async function GET(req: NextRequest) {
    const searchParams = req.nextUrl.searchParams;
    const reportType = searchParams.get('type') || 'aging';
    const permission = reportType === 'platform' ? 'platform' : reportType === 'audit' ? 'audit.read' : 'reports.read';
    // Platform operators may search the audit trail across academies without opening one
    const platformAudit = reportType === 'audit' && await authorize(req, 'platform');
    const context = platformAudit && !(platformAudit instanceof Response) ? platformAudit : await authorize(req, permission);
    if (context instanceof Response) return context;

    try {
        switch (reportType) {
            case 'audit':
                return ok(context, await callFn('reporting.fn_audit_search',
                    context.tenantId || null,
                    searchParams.get('action') || null,
                    Math.min(parseInt(searchParams.get('limit') || '50', 10), 200),
                    parseInt(searchParams.get('offset') || '0', 10)));
            case 'platform':
                return ok(context, await callFn('reporting.fn_platform_metrics'));
            case 'dashboard':
                return ok(context, await callFn('reporting.fn_dashboard_summary', context.tenantId, context.branchId));
            case 'activities':
                // Memberships, matches, events, facilities, inventory and assessments (category modules)
                return ok(context, await callFn('activities.fn_activity_summary', context.tenantId, context.branchId));
            case 'collection':
                return ok(context, await callFn('reporting.fn_collection_report', context.tenantId, context.branchId));
            case 'aging':
                return ok(context, await callFn('reporting.fn_fee_aging', context.tenantId, context.branchId));
            case 'attendance': {
                const rows = await query<{
                    batch_id: string;
                    batch_name: string;
                    course_title: string;
                    present: number;
                    absent: number;
                    late: number;
                    excused: number;
                    total: number;
                }>(
                    `SELECT b.batch_id,
                            b.name AS batch_name,
                            c.title AS course_title,
                            COUNT(*) FILTER (WHERE ar.status = 'present')::int AS present,
                            COUNT(*) FILTER (WHERE ar.status = 'absent')::int AS absent,
                            COUNT(*) FILTER (WHERE ar.status = 'late')::int AS late,
                            COUNT(*) FILTER (WHERE ar.status = 'excused')::int AS excused,
                            COUNT(ar.attendance_id)::int AS total
                     FROM academics.batches b
                     JOIN academics.courses c ON c.course_id = b.course_id
                     LEFT JOIN academics.attendance_records ar ON ar.batch_id = b.batch_id AND ar.tenant_id = b.tenant_id
                     WHERE b.tenant_id = $1
                       AND ($2::uuid IS NULL OR b.branch_id = $2::uuid)
                     GROUP BY b.batch_id, b.name, c.title
                     ORDER BY b.name`,
                    [context.tenantId, context.branchId]
                );
                return ok(context, rows.map(r => ({
                    batchId: r.batch_id,
                    batchName: r.batch_name,
                    courseTitle: r.course_title,
                    present: r.present,
                    absent: r.absent,
                    late: r.late,
                    excused: r.excused,
                    total: r.total,
                    rate: r.total > 0 ? Math.round(((r.present + r.late) / r.total) * 100) : 0,
                })));
            }
            case 'fee_heads': {
                const rows = await query<{
                    fee_head_id: string | null;
                    code: string;
                    name: string;
                    billed_amount: string;
                    collected_amount: string;
                    outstanding_amount: string;
                    invoice_count: number;
                }>(
                    `SELECT fh.fee_head_id,
                            COALESCE(fh.code, upper(ii.item_type)) AS code,
                            COALESCE(fh.name, initcap(replace(ii.item_type, '_', ' '))) AS name,
                            COALESCE(SUM(ii.amount), 0)::text AS billed_amount,
                            COALESCE(SUM(
                                CASE WHEN i.total_amount > 0 THEN ROUND(ii.amount * (i.paid_amount / i.total_amount), 2) ELSE 0 END
                            ), 0)::text AS collected_amount,
                            COALESCE(SUM(
                                CASE WHEN i.total_amount > 0 THEN ROUND(ii.amount * (i.balance_amount / i.total_amount), 2) ELSE 0 END
                            ), 0)::text AS outstanding_amount,
                            COUNT(DISTINCT i.invoice_id)::int AS invoice_count
                     FROM billing.invoice_items ii
                     JOIN billing.invoices i ON i.invoice_id = ii.invoice_id
                     JOIN academics.students s ON s.student_id = i.student_id
                     LEFT JOIN billing.fee_heads fh ON fh.fee_head_id = ii.fee_head_id
                     WHERE ii.tenant_id = $1
                       AND i.status NOT IN ('void', 'cancelled', 'waived')
                       AND ii.item_type NOT IN ('credit_adjustment')
                       AND ii.amount > 0
                       AND ($2::uuid IS NULL OR s.branch_id = $2::uuid)
                     GROUP BY fh.fee_head_id, COALESCE(fh.code, upper(ii.item_type)), COALESCE(fh.name, initcap(replace(ii.item_type, '_', ' ')))
                     ORDER BY COALESCE(SUM(ii.amount), 0) DESC`,
                    [context.tenantId, context.branchId]
                );
                return ok(context, rows.map(r => ({
                    feeHeadId: r.fee_head_id,
                    code: r.code,
                    name: r.name,
                    billedAmount: Number(r.billed_amount),
                    collectedAmount: Number(r.collected_amount),
                    outstandingAmount: Number(r.outstanding_amount),
                    invoiceCount: r.invoice_count,
                })));
            }
            case 'courses': {
                const rows = await query<{
                    course_id: string;
                    title: string;
                    code: string | null;
                    enrollments: number;
                    billed_amount: string;
                    collected_amount: string;
                    outstanding_amount: string;
                }>(
                    `SELECT c.course_id, c.title, c.code,
                            COUNT(DISTINCT e.enrollment_id)::int AS enrollments,
                            COALESCE(SUM(i.total_amount) FILTER (WHERE i.status NOT IN ('void', 'cancelled', 'waived')), 0)::text AS billed_amount,
                            COALESCE(SUM(i.paid_amount) FILTER (WHERE i.status NOT IN ('void', 'cancelled', 'waived')), 0)::text AS collected_amount,
                            COALESCE(SUM(i.balance_amount) FILTER (WHERE i.status NOT IN ('void', 'cancelled', 'waived')), 0)::text AS outstanding_amount
                     FROM academics.courses c
                     LEFT JOIN academics.batches b ON b.course_id = c.course_id
                     LEFT JOIN academics.enrollments e ON e.batch_id = b.batch_id
                     LEFT JOIN billing.invoices i ON i.enrollment_id = e.enrollment_id
                     WHERE c.tenant_id = $1
                       AND ($2::uuid IS NULL OR c.branch_id IS NULL OR c.branch_id = $2::uuid OR b.branch_id = $2::uuid)
                     GROUP BY c.course_id, c.title, c.code
                     ORDER BY c.title`,
                    [context.tenantId, context.branchId]
                );
                return ok(context, rows.map(r => ({
                    courseId: r.course_id,
                    title: r.title,
                    code: r.code,
                    enrollments: r.enrollments,
                    billedAmount: Number(r.billed_amount),
                    collectedAmount: Number(r.collected_amount),
                    outstandingAmount: Number(r.outstanding_amount),
                })));
            }
            case 'branches': {
                const rows = await query<{
                    branch_id: string;
                    name: string;
                    students: number;
                    billed_amount: string;
                    collected_amount: string;
                    outstanding_amount: string;
                }>(
                    `SELECT br.branch_id, br.name,
                            COUNT(DISTINCT s.student_id)::int AS students,
                            COALESCE(SUM(i.total_amount) FILTER (WHERE i.status NOT IN ('void', 'cancelled', 'waived')), 0)::text AS billed_amount,
                            COALESCE(SUM(i.paid_amount) FILTER (WHERE i.status NOT IN ('void', 'cancelled', 'waived')), 0)::text AS collected_amount,
                            COALESCE(SUM(i.balance_amount) FILTER (WHERE i.status NOT IN ('void', 'cancelled', 'waived')), 0)::text AS outstanding_amount
                     FROM tenant.branches br
                     LEFT JOIN academics.students s ON s.branch_id = br.branch_id AND s.tenant_id = br.tenant_id
                     LEFT JOIN billing.invoices i ON i.student_id = s.student_id AND i.tenant_id = br.tenant_id
                     WHERE br.tenant_id = $1
                       AND ($2::uuid IS NULL OR br.branch_id = $2::uuid)
                     GROUP BY br.branch_id, br.name
                     ORDER BY br.name`,
                    [context.tenantId, context.branchId]
                );
                return ok(context, rows.map(r => ({
                    branchId: r.branch_id,
                    name: r.name,
                    students: r.students,
                    billedAmount: Number(r.billed_amount),
                    collectedAmount: Number(r.collected_amount),
                    outstandingAmount: Number(r.outstanding_amount),
                })));
            }
            case 'installments': {
                const rows = await query<{
                    invoice_id: string;
                    invoice_number: string;
                    student_name: string;
                    installment_number: number;
                    due_date: string;
                    total_amount: string;
                    paid_amount: string;
                    balance_amount: string;
                    status: string;
                }>(
                    `SELECT i.invoice_id, i.invoice_number,
                            s.first_name || ' ' || s.last_name AS student_name,
                            COALESCE(i.installment_number, 1) AS installment_number,
                            i.due_date::text,
                            i.total_amount::text, i.paid_amount::text, i.balance_amount::text, i.status
                     FROM billing.invoices i
                     JOIN academics.students s ON s.student_id = i.student_id
                     WHERE i.tenant_id = $1
                       AND i.enrollment_plan_id IS NOT NULL
                       AND i.status NOT IN ('void', 'cancelled', 'waived')
                       AND ($2::uuid IS NULL OR s.branch_id = $2::uuid)
                     ORDER BY i.due_date DESC, i.invoice_number DESC
                     LIMIT 200`,
                    [context.tenantId, context.branchId]
                );
                return ok(context, rows.map(r => ({
                    invoiceId: r.invoice_id,
                    invoiceNumber: r.invoice_number,
                    studentName: r.student_name,
                    installmentNumber: r.installment_number,
                    dueDate: r.due_date,
                    totalAmount: Number(r.total_amount),
                    paidAmount: Number(r.paid_amount),
                    balanceAmount: Number(r.balance_amount),
                    status: r.status,
                })));
            }
            case 'subjects': {
                const rows = await query<{
                    subject_id: string;
                    subject_name: string;
                    subject_fee: string;
                    course_id: string;
                    course_title: string;
                    course_code: string;
                    active_enrollments: number;
                    withdrawn_enrollments: number;
                    billed_amount: string;
                    collected_amount: string;
                    outstanding_amount: string;
                }>(
                    `SELECT cs.subject_id,
                            cs.name AS subject_name,
                            COALESCE(cs.fee_amount, 0)::text AS subject_fee,
                            c.course_id,
                            c.title AS course_title,
                            c.code AS course_code,
                            COUNT(DISTINCT es.enrollment_id) FILTER (WHERE es.status = 'active')::int AS active_enrollments,
                            COUNT(DISTINCT es.enrollment_id) FILTER (WHERE es.status = 'withdrawn')::int AS withdrawn_enrollments,
                            COALESCE(SUM(ii.amount) FILTER (WHERE i.status <> 'void'), 0)::text AS billed_amount,
                            COALESCE(SUM(
                                CASE WHEN i.status <> 'void' AND i.total_amount > 0
                                     THEN ROUND(ii.amount * (i.paid_amount / i.total_amount), 2)
                                     ELSE 0 END
                            ), 0)::text AS collected_amount,
                            COALESCE(SUM(
                                CASE WHEN i.status <> 'void' AND i.total_amount > 0
                                     THEN ROUND(ii.amount * (i.balance_amount / i.total_amount), 2)
                                     ELSE 0 END
                            ), 0)::text AS outstanding_amount
                     FROM academics.course_subjects cs
                     JOIN academics.courses c ON c.course_id = cs.course_id
                     LEFT JOIN academics.enrollment_subjects es ON es.subject_id = cs.subject_id AND es.tenant_id = cs.tenant_id
                     LEFT JOIN academics.enrollments e ON e.enrollment_id = es.enrollment_id
                     LEFT JOIN academics.batches b ON b.batch_id = e.batch_id
                     LEFT JOIN billing.invoice_items ii ON ii.subject_id = cs.subject_id AND ii.tenant_id = cs.tenant_id
                     LEFT JOIN billing.invoices i ON i.invoice_id = ii.invoice_id
                     WHERE cs.tenant_id = $1
                       AND ($2::uuid IS NULL OR c.branch_id IS NULL OR c.branch_id = $2::uuid OR b.branch_id = $2::uuid)
                     GROUP BY cs.subject_id, cs.name, cs.fee_amount, c.course_id, c.title, c.code
                     ORDER BY c.title, cs.sort_order, cs.name`,
                    [context.tenantId, context.branchId]
                );
                return ok(context, rows.map(r => ({
                    subjectId: r.subject_id,
                    subjectName: r.subject_name,
                    subjectFee: Number(r.subject_fee),
                    courseId: r.course_id,
                    courseTitle: r.course_title,
                    courseCode: r.course_code,
                    activeEnrollments: r.active_enrollments,
                    withdrawnEnrollments: r.withdrawn_enrollments,
                    billedAmount: Number(r.billed_amount),
                    collectedAmount: Number(r.collected_amount),
                    outstandingAmount: Number(r.outstanding_amount),
                })));
            }
            default:
                return problem(context, req, 400, 'Validation Error', `Unknown report type '${reportType}'.`);
        }
    } catch (err) {
        return fail(err, context, req);
    }
}
