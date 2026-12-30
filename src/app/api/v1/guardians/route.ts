import { NextRequest } from 'next/server';
import { callFn, query } from '@/lib/db/db';
import { enableGuardianLogin } from '@/lib/guardian-login';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { requireGuardianInScope, requireStudentInScope, studentIdsVisible } from '@/lib/api/scope';
import * as v from '@/lib/api/validate';

/** Branch-restricted users (and Staff limited to batches) may only link students they can reach (403 otherwise). */
async function requireStudentsInScope(context: Parameters<typeof requireStudentInScope>[0], studentIds: unknown) {
    if (!Array.isArray(studentIds)) return;
    for (const id of studentIds) await requireStudentInScope(context, String(id));
}
import { emitNotification } from '@/lib/notifications/service';

// The same rules as the Add / Edit parent forms, so a direct API call cannot save what the UI refuses
const RELATIONSHIPS = ['Parent', 'Mother', 'Father', 'Guardian', 'Grandparent', 'Other'];
const EMAIL_TAKEN = 'A parent with this email already exists. Link the student to them instead.';
const SIGN_IN_TAKEN = 'This email is already used by another sign-in.';
const SIGN_IN_EMAIL = { users_email_key: SIGN_IN_TAKEN, idx_users_email_lower: SIGN_IN_TAKEN, ux_users_email_context: SIGN_IN_TAKEN };

/** 2–100 letters (spaces, apostrophes and hyphens allowed), trimmed. */
function personName(value: unknown, label: string): string {
    const name = v.requiredText(value, label, { max: 100 });
    if (name.length < 2 || !/^[a-zA-Z\s'-]+$/.test(name)) v.invalid(`${label} must be at least 2 characters and contain only letters.`);
    return name;
}

function relationshipOf(value: unknown, stored?: string): string {
    const relationship = v.text(value, 'Relationship', { max: 50, optional: true }) ?? 'Parent';
    // A value saved before the list existed may be kept on edit
    if (!RELATIONSHIPS.includes(relationship) && relationship !== stored) v.invalid(`Relationship must be one of: ${RELATIONSHIPS.join(', ')}.`);
    return relationship;
}

const MAX_PHOTO_BYTES = 2 * 1024 * 1024;

/** undefined = leave the photo as it is; null = remove it; otherwise a PNG / JPG / WebP data URL of at most 2 MB. */
function photoOf(value: unknown): string | null | undefined {
    if (value === undefined) return undefined;
    if (value === null || value === '') return null;
    const photo = typeof value === 'string' ? value.trim() : '';
    const m = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(photo);
    if (!m) v.invalid('Photo must be a PNG, JPG or WebP image.');
    if (Math.floor((m![2].length * 3) / 4) > MAX_PHOTO_BYTES) v.invalid('Photo must be 2 MB or smaller.');
    return photo;
}

/** Whether migration 042 (guardians.photo) has run. Only a "yes" is remembered, so applying it takes effect without a restart. */
let photoColumn = false;
async function hasPhotoColumn() {
    if (!photoColumn) {
        const [row] = await query<{ found: number }>(
            `SELECT 1 AS found FROM information_schema.columns WHERE table_schema = 'academics' AND table_name = 'guardians' AND column_name = 'photo'`);
        photoColumn = Boolean(row);
    }
    return photoColumn;
}
const PHOTO_UNAVAILABLE = 'Parent photos are not available yet: the database update for them (migration 042) has not been applied.';

function studentIdList(value: unknown): string[] {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) v.invalid('Linked students must be a list.');
    return [...new Set((value as unknown[]).map(id => v.uuid(id, 'Linked student') as string))];
}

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
        // Branch managers see only their branch's children of a shared parent, and only their invoices and payments (QA-A-07)
        const students = await studentIdsVisible(context);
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

        // Each parent's photo (after migration 042), for the list, the profile and the edit form
        if (await hasPhotoColumn()) {
            const photos = await query<{ guardian_id: string; photo: string }>(
                `SELECT guardian_id, photo FROM academics.guardians WHERE tenant_id = $1 AND photo IS NOT NULL`, [context.tenantId]);
            const byId = new Map(photos.map(p => [p.guardian_id, p.photo]));
            for (const g of enriched as Array<{ guardianId: string; photo?: string | null }>) g.photo = byId.get(g.guardianId) ?? null;
        }

        // A login switched off with Disable login no longer counts as portal access
        const disabled = new Set((await query<{ guardian_id: string }>(
            `SELECT g.guardian_id FROM academics.guardians g JOIN tenant.memberships m ON m.tenant_id = g.tenant_id AND m.user_id = g.user_id AND m.role = 'Guardian'
             WHERE g.tenant_id = $1 AND NOT m.is_active`, [context.tenantId])).map(r => r.guardian_id));
        for (const g of enriched as Array<{ guardianId: string; hasPortalAccess?: boolean }>) if (disabled.has(g.guardianId)) g.hasPortalAccess = false;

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
        const body = await req.json();
        await requireStudentsInScope(context, body.studentIds);
        if (!body.firstName || !body.lastName || !body.phone || !body.email || !Array.isArray(body.studentIds) || body.studentIds.length === 0) {
            return problem(context, req, 400, 'Validation Error', 'Name, phone, email and at least one linked student are required.');
        }
        const firstName = personName(body.firstName, 'First name');
        const lastName = personName(body.lastName, 'Last name');
        const relationship = relationshipOf(body.relationship);
        const phone = v.phone(body.phone, 'Phone number') as string;
        const email = v.email(body.email, 'Email address') as string;
        const studentIds = studentIdList(body.studentIds);
        const createLogin = Boolean(body.createLogin);
        const photo = photoOf(body.photo);
        if (photo && !(await hasPhotoColumn())) return problem(context, req, 409, 'Conflict', PHOTO_UNAVAILABLE);

        // One parent record per email in the academy: a second child is linked to the parent who is already here
        const [taken] = await query(`SELECT 1 FROM academics.guardians WHERE tenant_id = $1 AND lower(email) = $2 LIMIT 1`, [context.tenantId, email]);
        if (taken) return problem(context, req, 409, 'Conflict', EMAIL_TAKEN);

        const created = await callFn<{ guardianId: string }>('academics.fn_guardian_create',
            context.tenantId, firstName, lastName, relationship, phone, email, studentIds, context.actorId);
        if (photo) await query(`UPDATE academics.guardians SET photo = $1 WHERE tenant_id = $2 AND guardian_id = $3`, [photo, context.tenantId, created.guardianId]);
        await emitNotification({
            tenantId: context.tenantId,
            branchId: context.restrictedBranchId ?? context.branchId,
            module: 'guardians',
            eventType: 'guardian.created',
            title: 'Guardian Registered',
            message: `${firstName} ${lastName} (${relationship}) was added as a guardian.`,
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
        const body = await req.json();
        const { isPrimary } = body;
        const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
        if (!body.guardianId || !text(body.firstName) || !text(body.lastName) || !text(body.phone) || !text(body.email)) {
            return problem(context, req, 400, 'Validation Error', 'Guardian ID, first name, last name, phone, and email are required.');
        }
        const guardianId = v.uuid(body.guardianId, 'Guardian') as string;
        await requireGuardianInScope(context, guardianId);
        await requireStudentsInScope(context, body.studentIds);
        const [current] = await query<{ user_id: string | null; relationship: string }>(
            `SELECT user_id, relationship FROM academics.guardians WHERE guardian_id = $1 AND tenant_id = $2`, [guardianId, context.tenantId]);
        if (!current) return problem(context, req, 404, 'Not Found', 'Guardian not found.');

        // Same rules as adding a parent
        const firstName = personName(body.firstName, 'First name');
        const lastName = personName(body.lastName, 'Last name');
        const relationship = relationshipOf(body.relationship, current.relationship);
        const phone = v.phone(body.phone, 'Phone number') as string;
        const email = v.email(body.email, 'Email address') as string;
        const studentIds = studentIdList(body.studentIds);
        const photo = photoOf(body.photo);
        if (photo !== undefined && !(await hasPhotoColumn())) {
            if (photo) return problem(context, req, 409, 'Conflict', PHOTO_UNAVAILABLE);
        }

        const [taken] = await query(`SELECT 1 FROM academics.guardians WHERE tenant_id = $1 AND lower(email) = $2 AND guardian_id <> $3 LIMIT 1`,
            [context.tenantId, email, guardianId]);
        if (taken) return problem(context, req, 409, 'Conflict', EMAIL_TAKEN);
        // The portal sign-in follows the parent's email. Emails are unique within an account context (045_account_contexts):
        // the same email may sign in to another academy or this academy's staff panel, but not as another parent here.
        if (current.user_id) {
            const [otherSignIn] = await query(
                `SELECT 1 FROM identity_app.users o, identity_app.users me
                 WHERE me.user_id = $2 AND lower(o.email) = $1 AND o.user_id <> $2
                   AND ((o.account_tenant_id IS NOT DISTINCT FROM me.account_tenant_id AND o.account_portal IS NOT DISTINCT FROM me.account_portal)
                        OR o.user_id = identity_app.fn_context_account($3, 'parent', $1))
                 LIMIT 1`, [email, current.user_id, context.tenantId]);
            if (otherSignIn) return problem(context, req, 409, 'Conflict', SIGN_IN_TAKEN);
        }

        // The list replaces the parent's links, but a branch user only sees (and sends) their own children: links to
        // children they cannot see are kept as they are (QA-A-08)
        const visible = studentIds.length > 0 ? await studentIdsVisible(context) : null;
        const hidden = !visible ? [] : (await query<{ student_id: string; is_primary: boolean }>(
            `SELECT student_id, is_primary FROM academics.student_guardian_links WHERE tenant_id = $1 AND guardian_id = $2`,
            [context.tenantId, guardianId])).filter(l => !visible.has(l.student_id) && !studentIds.includes(l.student_id));
        const linkIds = [...studentIds, ...hidden.map(l => l.student_id)];

        const result = await callFn('academics.fn_guardian_update',
            context.tenantId,
            guardianId,
            firstName,
            lastName,
            relationship,
            phone,
            email,
            isPrimary !== undefined ? Boolean(isPrimary) : null,
            linkIds.length > 0 ? linkIds : null,
            context.actorId
        );
        for (const l of hidden) {
            await query(`UPDATE academics.student_guardian_links SET is_primary = $4 WHERE tenant_id = $1 AND guardian_id = $2 AND student_id = $3`,
                [context.tenantId, guardianId, l.student_id, l.is_primary]);
        }
        if (photo !== undefined && (await hasPhotoColumn())) {
            await query(`UPDATE academics.guardians SET photo = $1 WHERE tenant_id = $2 AND guardian_id = $3`, [photo, context.tenantId, guardianId]);
        }
        await emitNotification({
            tenantId: context.tenantId,
            branchId: context.restrictedBranchId ?? context.branchId,
            module: 'guardians',
            eventType: 'guardian.updated',
            title: 'Guardian Profile Updated',
            message: `Guardian profile for ${firstName} ${lastName} was updated.`,
            priority: 'low',
            entityType: 'guardian',
            entityId: guardianId,
            link: '/dashboard/guardians',
            createdBy: context.actorId,
        });
        return ok(context, result);
    } catch (err) {
        const clash = v.conflictMessage(err, SIGN_IN_EMAIL);
        if (clash) return problem(context, req, 409, 'Conflict', clash);
        return fail(err, context, req);
    }
}
