import { NextRequest } from 'next/server';
import { callFn, query } from '@/lib/db/db';
import { enableGuardianLogin } from '@/lib/guardian-login';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { requireGuardianInScope, requireStudentInScope, studentIdsInScope } from '@/lib/api/scope';

/** Branch-restricted users (and Staff limited to batches) may only link students they can reach (403 otherwise). */
async function requireStudentsInScope(context: Parameters<typeof requireStudentInScope>[0], studentIds: unknown) {
    if (!Array.isArray(studentIds)) return;
    for (const id of studentIds) await requireStudentInScope(context, String(id));
}
import { emitNotification } from '@/lib/notifications/service';

/**
 * Guardian Directory API — branch-scoped
 * Traceability: TDD Section 10.4
 */
export async function GET(req: NextRequest) {
    const context = await authorize(req, 'guardians.read');
    if (context instanceof Response) return context;
    try {
        const guardians = await callFn<Array<{ guardianId: string; payerStatus: string; students: Array<{ studentId: string }> }>>(
            'academics.fn_guardian_list',
            context.tenantId,
            context.branchId
        );
        const students = await studentIdsInScope(context);
        const scopedGuardians = students
            ? guardians.map(g => ({ ...g, students: g.students.filter(s => students.has(s.studentId)) })).filter(g => g.students.length > 0)
            : guardians;

        const allStudentIds = [...new Set(scopedGuardians.flatMap(g => g.students.map(s => s.studentId)))];
        const overdueByStudent = new Map<string, { due: number; days: number }>();
        if (allStudentIds.length > 0) {
            const rows = await query<{ student_id: string; due_amount: string; max_days: number }>(
                `SELECT student_id,
                        COALESCE(SUM(balance_amount + COALESCE(late_fee_amount, 0)), 0)::text AS due_amount,
                        COALESCE(MAX(GREATEST(0, (CURRENT_DATE - due_date)::int)), 0)::int AS max_days
                 FROM billing.invoices
                 WHERE tenant_id = $1
                   AND student_id = ANY($2::uuid[])
                   AND balance_amount > 0
                   AND status NOT IN ('void', 'cancelled', 'waived')
                   AND waived_at IS NULL
                   AND due_date < CURRENT_DATE
                 GROUP BY student_id`,
                [context.tenantId, allStudentIds]
            );
            for (const r of rows) {
                overdueByStudent.set(r.student_id, { due: Number(r.due_amount), days: r.max_days });
            }
        }

        const enriched = scopedGuardians.map(g => {
            let dueAmount = 0;
            let overdueDays = 0;
            for (const st of g.students) {
                const info = overdueByStudent.get(st.studentId);
                if (info) {
                    dueAmount += info.due;
                    if (info.days > overdueDays) overdueDays = info.days;
                }
            }
            return {
                ...g,
                dueAmount: Math.round(dueAmount * 100) / 100,
                overdueDays,
            };
        });

        const guardianId = req.nextUrl.searchParams.get('guardianId');
        if (guardianId) {
            const target = enriched.find(g => g.guardianId === guardianId);
            if (!target) return problem(context, req, 404, 'Not Found', 'Guardian not found.');
            const stuIds = target.students.map(s => s.studentId);
            const invoices = stuIds.length === 0 ? [] : await query<{
                invoice_id: string; invoice_number: string; student_id: string; student_name: string;
                designation: string; total_amount: string; paid_amount: string; balance_amount: string;
                due_date: string; status: string; overdue_status: string;
            }>(
                `SELECT i.invoice_id, i.invoice_number, i.student_id,
                        s.first_name || ' ' || s.last_name AS student_name,
                        i.designation, i.total_amount::text, i.paid_amount::text, i.balance_amount::text,
                        i.due_date::text, i.status, i.overdue_status
                 FROM billing.invoices i
                 JOIN academics.students s ON s.student_id = i.student_id
                 WHERE i.tenant_id = $1 AND i.student_id = ANY($2::uuid[])
                   AND i.status NOT IN ('void', 'cancelled')
                 ORDER BY i.due_date DESC`,
                [context.tenantId, stuIds]
            );
            const payments = stuIds.length === 0 ? [] : await query<{
                payment_id: string; receipt_number: string; student_name: string;
                amount: string; payment_method: string; status: string; paid_at: string;
            }>(
                `SELECT p.payment_id, p.receipt_number,
                        s.first_name || ' ' || s.last_name AS student_name,
                        p.amount::text, p.payment_method, p.status, p.created_at::text AS paid_at
                 FROM billing.payments p
                 JOIN academics.students s ON s.student_id = p.student_id
                 WHERE p.tenant_id = $1 AND p.student_id = ANY($2::uuid[])
                 ORDER BY p.created_at DESC`,
                [context.tenantId, stuIds]
            );
            return ok(context, {
                ...target,
                invoices: invoices.map(inv => ({
                    invoiceId: inv.invoice_id,
                    invoiceNumber: inv.invoice_number,
                    studentId: inv.student_id,
                    studentName: inv.student_name,
                    designation: inv.designation,
                    totalAmount: Number(inv.total_amount),
                    paidAmount: Number(inv.paid_amount),
                    balanceAmount: Number(inv.balance_amount),
                    dueDate: inv.due_date,
                    status: inv.status,
                    overdueStatus: inv.overdue_status,
                })),
                payments: payments.map(p => ({
                    paymentId: p.payment_id,
                    receiptNumber: p.receipt_number,
                    studentName: p.student_name,
                    amount: Number(p.amount),
                    paymentMethod: p.payment_method,
                    status: p.status,
                    paidAt: p.paid_at,
                })),
            });
        }

        return ok(context, enriched);
    } catch (err) {
        return fail(err, context, req);
    }
}

/**
 * Adds a parent / guardian linked to their children. With createLogin, also creates the parent-portal
 * sign-in and returns the credentials once so the academy can share them.
 */
export async function POST(req: NextRequest) {
    const context = await authorize(req, 'guardians.write');
    if (context instanceof Response) return context;
    try {
        const { firstName, lastName, relationship, phone, email, studentIds, createLogin } = await req.json();
        await requireStudentsInScope(context, studentIds);
        if (!firstName || !lastName || !phone || !email || !Array.isArray(studentIds) || studentIds.length === 0) {
            return problem(context, req, 400, 'Validation Error', 'Name, phone, email and at least one linked student are required.');
        }
        const created = await callFn<{ guardianId: string }>('academics.fn_guardian_create',
            context.tenantId, firstName, lastName, relationship || 'Parent', phone, email, studentIds, context.actorId);
        await emitNotification({
            tenantId: context.tenantId,
            branchId: context.restrictedBranchId ?? context.branchId,
            module: 'guardians',
            eventType: 'guardian.created',
            title: 'Guardian Registered',
            message: `${firstName} ${lastName} (${relationship || 'Parent'}) was added as a guardian.`,
            priority: 'low',
            entityType: 'guardian',
            entityId: created.guardianId,
            link: '/dashboard/guardians',
            createdBy: context.actorId,
        });
        if (!createLogin) return ok(context, created, 201);

        const credentials = await enableGuardianLogin(context.tenantId, created.guardianId, context.actorId);
        return ok(context, { ...created, credentials }, 201);
    } catch (err) {
        return fail(err, context, req);
    }
}

/**
 * Updates a guardian's profile, contact information, and linked students.
 */
export async function PUT(req: NextRequest) {
    const context = await authorize(req, 'guardians.write');
    if (context instanceof Response) return context;
    try {
        const { guardianId, firstName, lastName, relationship, phone, email, isPrimary, studentIds } = await req.json();
        if (guardianId) await requireGuardianInScope(context, String(guardianId));
        await requireStudentsInScope(context, studentIds);
        if (!guardianId || !firstName?.trim() || !lastName?.trim() || !phone?.trim() || !email?.trim()) {
            return problem(context, req, 400, 'Validation Error', 'Guardian ID, first name, last name, phone, and email are required.');
        }

        const result = await callFn('academics.fn_guardian_update',
            context.tenantId,
            guardianId,
            firstName.trim(),
            lastName.trim(),
            relationship || 'Parent',
            phone.trim(),
            email.trim().toLowerCase(),
            isPrimary !== undefined ? Boolean(isPrimary) : null,
            Array.isArray(studentIds) && studentIds.length > 0 ? studentIds : null,
            context.actorId
        );
        await emitNotification({
            tenantId: context.tenantId,
            branchId: context.restrictedBranchId ?? context.branchId,
            module: 'guardians',
            eventType: 'guardian.updated',
            title: 'Guardian Profile Updated',
            message: `Guardian profile for ${firstName.trim()} ${lastName.trim()} was updated.`,
            priority: 'low',
            entityType: 'guardian',
            entityId: guardianId,
            link: '/dashboard/guardians',
            createdBy: context.actorId,
        });
        return ok(context, result);
    } catch (err) {
        return fail(err, context, req);
    }
}
