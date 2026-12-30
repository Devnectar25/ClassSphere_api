import { NextRequest } from 'next/server';
import { callFn, query, withTransaction } from '@/lib/db/db';
import { generateRolePassword, hashPassword } from '@/lib/auth';
import { authorize, invalidateUserAccess, revokeUserSessions } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { readAssignments, type StaffAssignments } from '@/lib/api/scope';
import { billingError as ruleError, writeAudit } from '@/lib/billing/credit-ledger';
import { syncBranchManager } from '@/app/api/v1/branches/route';
import * as v from '@/lib/api/validate';
import { readSalary, setSalary, type SalaryInput } from '@/lib/finance/payroll';
import { can } from '@/lib/auth';
import { assignBatchesToInstructor, compatibleBatches, instructorWord } from '@/lib/academics/instructor-assignment';
import { emitNotification } from '@/lib/notifications/service';

/** Roles an academy admin can give a user (same list as tenant.fn_staff_create). */
const STAFF_ROLES = ['TenantAdmin', 'BranchManager', 'Finance', 'Instructor', 'Staff'];

/** Courses and batches of a Staff user; they must exist in the academy and, with a branch, belong to it. */
async function checkAssignments(tenantId: string, branchId: string | null, a: StaffAssignments) {
    const batches = a.batchIds.length === 0 ? [] : await query<{ branch_id: string | null }>(
        `SELECT branch_id FROM academics.batches WHERE tenant_id = $1 AND batch_id = ANY($2::uuid[])`, [tenantId, a.batchIds]);
    const courses = a.courseIds.length === 0 ? [] : await query<{ branch_id: string | null; has_batch: boolean }>(
        `SELECT c.branch_id, EXISTS (SELECT 1 FROM academics.batches b WHERE b.course_id = c.course_id AND b.branch_id = $3::uuid) AS has_batch
         FROM academics.courses c WHERE c.tenant_id = $1 AND c.course_id = ANY($2::uuid[])`, [tenantId, a.courseIds, branchId]);
    if (batches.length !== new Set(a.batchIds).size || courses.length !== new Set(a.courseIds).size) throw ruleError('invalid', 'A selected course or batch does not exist.');
    if (branchId && batches.some(b => b.branch_id !== branchId)) throw ruleError('invalid', 'A selected batch belongs to another branch.');
    if (branchId && courses.some(c => c.branch_id && c.branch_id !== branchId && !c.has_batch)) throw ruleError('invalid', 'A selected course belongs to another branch.');
}

/**
 * Saves a Staff/Instructor member's branch and assignments.
 * For Instructors, batches are linked only when `linkInstructorBatches` is set (creating the user with chosen batches).
 * Otherwise (the "Eligible courses" access dialog) their batches are left exactly as they are: batches are changed only
 * through Assign batches / the batch's Assign action, so a stale dialog can never un-assign anything (QA BUG-037).
 */
async function saveAssignments(tenantId: string, actorId: string, membershipId: string, branchId: string | null, input: StaffAssignments, linkInstructorBatches = false) {
    let a = input;
    await withTransaction(async tx => {
        const [member] = await tx.query<{ role: string; branch_id: string | null; user_id: string; assignments: unknown }>(
            `SELECT role, branch_id, user_id, profile->'assignments' AS assignments FROM tenant.memberships WHERE membership_id = $1 AND tenant_id = $2 FOR UPDATE`, [membershipId, tenantId]);
        if (!member) throw ruleError('not_found', 'Staff member not found.');
        if (member.role !== 'Staff' && member.role !== 'Instructor') throw ruleError('invalid', 'Courses and batches are assigned to Staff or Instructor users.');
        if (member.role === 'Instructor' && !linkInstructorBatches) {
            a = { courseIds: input.courseIds, batchIds: readAssignments(member.assignments).batchIds };
        }
        // An instructor placed in a branch cannot keep teaching open batches of another branch
        if (member.role === 'Instructor' && branchId) {
            const [elsewhere] = await tx.query<{ name: string }>(
                `SELECT name FROM academics.batches WHERE tenant_id = $1 AND instructor_user_id = $2 AND branch_id IS NOT NULL AND branch_id <> $3::uuid
                   AND status NOT IN ('completed', 'cancelled', 'inactive') LIMIT 1`, [tenantId, member.user_id, branchId]);
            if (elsewhere) throw ruleError('invalid', `This instructor still teaches "${elsewhere.name}" in another branch. Reassign that batch first.`);
        }
        await tx.query(
            `UPDATE tenant.memberships SET branch_id = $3::uuid, profile = jsonb_set(COALESCE(profile, '{}'::jsonb), '{assignments}', $4::jsonb) WHERE membership_id = $1 AND tenant_id = $2`,
            [membershipId, tenantId, branchId, JSON.stringify(a)]);


        await writeAudit(tx, {
            tenantId, actorId, action: 'staff.access_changed', entityType: 'membership', entityId: membershipId,
            details: { branchId, ...a, previous: { branchId: member.branch_id, ...readAssignments(member.assignments) } },
        });
        return member;
    }).then(async member => {
        // Instructors teach through academics.batches.instructor_user_id: link the chosen batches with the shared,
        // validated helper (it also keeps this membership's batchIds in step)
        if (member.role === 'Instructor' && member.user_id && linkInstructorBatches) await assignBatchesToInstructor(tenantId, member.user_id, a.batchIds, actorId);
    });
}

/**
 * Staff, Roles & Academy Users API — branch-scoped
 * Traceability: TDD Section 10.4, 13
 */
export async function GET(req: NextRequest) {
    const context = await authorize(req, 'staff.read');
    if (context instanceof Response) return context;
    try {
        // Batches an instructor may teach (branch + eligible courses), for the "Assign Batches" action
        if (req.nextUrl.searchParams.get('action') === 'compatible-batches') {
            const membershipId = v.uuid(req.nextUrl.searchParams.get('membershipId'), 'Instructor') as string;
            const [member] = await query<{ user_id: string; branch_id: string | null }>(
                `SELECT user_id, branch_id FROM tenant.memberships WHERE membership_id = $1 AND tenant_id = $2`, [membershipId, context.tenantId]);
            if (!member || (context.restrictedBranchId && member.branch_id !== context.restrictedBranchId)) {
                return problem(context, req, 404, 'Not Found', 'Instructor not found.');
            }
            return ok(context, await compatibleBatches(context.tenantId, member.user_id));
        }
        const branchParam = req.nextUrl.searchParams.get('branchId');
        const effectiveBranch = context.restrictedBranchId ?? ((branchParam && branchParam !== 'all') ? branchParam : (branchParam === 'all' || context.actorRole === 'TenantAdmin' ? null : context.branchId));

        // Auto-heal any branches that have head_name or head_user_id but missing BranchManager membership
        const unlinkedBranches = await query<{ branch_id: string; head_user_id: string | null; head_name: string | null }>(
            `SELECT b.branch_id, b.head_user_id, b.head_name
             FROM tenant.branches b
             WHERE b.tenant_id = $1 AND b.is_active = true AND (b.head_name IS NOT NULL OR b.head_user_id IS NOT NULL)
               AND NOT EXISTS (
                   SELECT 1 FROM tenant.memberships m
                   WHERE m.tenant_id = b.tenant_id AND m.branch_id = b.branch_id AND m.role = 'BranchManager'
               )`,
            [context.tenantId]
        );
        for (const ub of unlinkedBranches) {
            // Best-effort repair: a head that can no longer be linked (e.g. now another role) must not break the staff list
            await syncBranchManager(context.tenantId, ub.branch_id, ub.head_user_id, ub.head_name).catch(() => undefined);
        }

        const staff = await callFn<Array<{ membershipId: string; role: string; batches: string | null }>>('tenant.fn_staff_list', context.tenantId, effectiveBranch);
        const rows = new Map((await query<{ membership_id: string; assignments: unknown }>(
            `SELECT membership_id, profile->'assignments' AS assignments FROM tenant.memberships WHERE tenant_id = $1 AND role IN ('Staff', 'Instructor')`, [context.tenantId]))
            .map(r => [r.membership_id, readAssignments(r.assignments)]));
        const all = [...rows.values()];
        const courseNames = new Map((await query<{ course_id: string; title: string; code: string | null }>(
            `SELECT course_id, title, code FROM academics.courses WHERE tenant_id = $1 AND course_id::text = ANY($2::text[])`, [context.tenantId, all.flatMap(a => a.courseIds)])).map(c => [c.course_id, c.code ? `${c.code}: ${c.title}` : c.title]));
        const batchNames = new Map((await query<{ batch_id: string; course_id: string; name: string }>(
            `SELECT b.batch_id, b.course_id, c.title || ': ' || b.name AS name FROM academics.batches b JOIN academics.courses c ON c.course_id = b.course_id
             WHERE b.tenant_id = $1 AND b.batch_id::text = ANY($2::text[])`, [context.tenantId, all.flatMap(a => a.batchIds)])).map(b => [b.batch_id, b]));
        const roleRank: Record<string, number> = {
            TenantAdmin: 1,      // Academy Admin always displayed first
            BranchManager: 2,
            Finance: 3,
            Instructor: 4,
            Staff: 5,
        };

        // Photos uploaded in Add Academy User (membership profile)
        const photos = new Map((await query<{ membership_id: string; photo: string }>(
            `SELECT membership_id, profile->>'photo' AS photo FROM tenant.memberships WHERE tenant_id = $1 AND profile ? 'photo'`, [context.tenantId]))
            .map(r => [r.membership_id, r.photo]));
        const result = staff.map(row => {
            const m = { ...row, photo: photos.get(row.membershipId) ?? null };
            if (m.role !== 'Staff' && m.role !== 'Instructor') return m;
            const a = rows.get(m.membershipId) ?? readAssignments(null);
            // Courses and batches that no longer exist are left out
            const batchIds = a.batchIds.filter(id => batchNames.has(id));
            const courseIds = a.courseIds.filter(id => courseNames.has(id));
            const narrowed = new Set(batchIds.map(id => batchNames.get(id)!.course_id));
            return {
                ...m, assignments: { courseIds, batchIds },
                assignedTo: [...courseIds.filter(id => !narrowed.has(id)).map(id => `${courseNames.get(id)}: all batches`), ...batchIds.map(id => batchNames.get(id)!.name)].sort(),
            };
        }).sort((a, b) => {
            const rankA = roleRank[a.role] ?? 99;
            const rankB = roleRank[b.role] ?? 99;
            if (rankA !== rankB) return rankA - rankB;
            return ((a as any).fullName || '').localeCompare((b as any).fullName || '');
        });

        return ok(context, result);
    } catch (err) {
        return fail(err, context, req);
    }
}

/** A staff photo: a PNG / JPG / WebP data URL (the form shrinks it to about 40 KB), kept in the membership's profile. */
const MAX_STAFF_PHOTO_BYTES = 1024 * 1024;
function staffPhotoOf(value: unknown): string | null {
    if (value === undefined || value === null || value === '') return null;
    const photo = typeof value === 'string' ? value.trim() : '';
    const m = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(photo);
    if (!m) v.invalid('Photo must be a PNG, JPG or WebP image.');
    if (Math.floor((m![2].length * 3) / 4) > MAX_STAFF_PHOTO_BYTES) v.invalid('Photo must be 1 MB or smaller.');
    return photo;
}

/** Creates a role-based academy user with a sign-in. Instructors are named as the academy names them (QA-A-18). */
const staffRoleLabel = (role: string, word = 'Instructor') => role === 'Instructor' ? word : role === 'TenantAdmin' ? 'Academy Admin' : role.replace(/([a-z])([A-Z])/g, '$1 $2');

export async function POST(req: NextRequest) {
    const context = await authorize(req, 'staff.write');
    if (context instanceof Response) return context;
    try {
        const body = await req.json();
        const { password, role } = body;
        if (!body.fullName || !body.email || !role) {
            return problem(context, req, 400, 'Validation Error', 'fullName, email and role are required.');
        }
        if (!STAFF_ROLES.includes(role)) {
            return problem(context, req, 400, 'Validation Error', `Role must be one of: ${STAFF_ROLES.join(', ')}.`);
        }
        const fullName = v.requiredText(body.fullName, 'Full name', { min: 2, max: 150 });
        // A person's name, as for learners and guardians: no digits or symbols (QA-A-15)
        if (!/^[\p{L}\p{M}\s'.-]+$/u.test(fullName) || !/\p{L}/u.test(fullName)) {
            v.invalid('Full name must contain only letters (spaces, apostrophes, hyphens and dots are allowed).');
        }
        const email = v.email(body.email) as string;
        const phone = v.phone(body.phone, 'Phone number', { optional: true });
        const branchId = v.uuid(body.branchId, 'Branch', { optional: true });
        const title = v.text(body.title, 'Title', { max: 100, optional: true });
        // Checked before anything is saved, so a bad picture never leaves a half-created user
        const photo = staffPhotoOf(body.photo);
        const chosenPassword = typeof password === 'string' ? password : '';
        if (chosenPassword && chosenPassword !== chosenPassword.trim()) {
            return problem(context, req, 400, 'Validation Error', 'The password cannot start or end with a space.');
        }
        if (chosenPassword) {
            const weak = v.passwordProblem(chosenPassword);
            if (weak) return problem(context, req, 400, 'Validation Error', weak);
        }
        const effectivePassword = chosenPassword || generateRolePassword(role);
        // Optional salary allocated while creating the user; validated before anything is saved.
        // Only users who may manage payroll can allocate one (salaries are visible to admins and Finance only).
        let salary: SalaryInput | null = null;
        if (body.salary && typeof body.salary === 'object') {
            if (!context.isPlatformAdmin && !can(context.actorRole, 'payroll.write')) {
                return problem(context, req, 403, 'Forbidden', 'Your role cannot allocate salaries.');
            }
            salary = await readSalary(context.tenantId, body.salary);
        }
        // One staff sign-in per email in this academy (045_account_contexts). The same email signing in to another academy,
        // or to this academy's parent portal, is a separate account: the new staff member gets their own, with this password,
        // and that other account is never taken over or changed.
        const [existing] = await query<{ user_id: string | null }>(`SELECT identity_app.fn_context_account($1, 'staff', $2) AS user_id`, [context.tenantId, email]);
        if (existing?.user_id) {
            return problem(context, req, 409, 'Conflict', 'This email already belongs to a staff member of this academy. Use Reset password to send them new sign-in details.');
        }
        const assignments = (role === 'Staff' || role === 'Instructor') ? readAssignments(body.assignments) : null;
        if (assignments && (assignments.courseIds.length > 0 || assignments.batchIds.length > 0)) {
            await checkAssignments(context.tenantId, branchId || null, assignments);
        }
        const passwordHash = hashPassword(effectivePassword);
        // Always a new account of this academy, saved with this password (the function never reuses another sign-in)
        const result = await callFn<{ membershipId: string; userId?: string }>('tenant.fn_staff_create',
            context.tenantId, fullName, email, phone || null, passwordHash, role, branchId || null, title || null, context.actorId);
        if (assignments && (assignments.courseIds.length > 0 || assignments.batchIds.length > 0)) {
            await saveAssignments(context.tenantId, context.actorId, result.membershipId, branchId || null, assignments, true);
        }
        if (photo) {
            await query(`UPDATE tenant.memberships SET profile = jsonb_set(COALESCE(profile, '{}'::jsonb), '{photo}', to_jsonb($1::text)) WHERE membership_id = $2 AND tenant_id = $3`,
                [photo, result.membershipId, context.tenantId]);
        }

        if (role === 'BranchManager' && branchId) {
            const [u] = await query<{ user_id: string }>(`SELECT user_id FROM tenant.memberships WHERE membership_id = $1`, [result.membershipId]);
            await query(`UPDATE tenant.branches SET head_user_id = $1, head_name = $2 WHERE branch_id = $3 AND tenant_id = $4`,
                [u?.user_id || null, fullName.trim(), branchId, context.tenantId]);
        }

        if (salary) {
            await withTransaction(tx => setSalary(tx, context.tenantId, { id: context.actorId, role: context.actorRole }, result.membershipId, salary));
        }

        await emitNotification({
            tenantId: context.tenantId, branchId: branchId || null, module: 'staff', eventType: 'staff.added',
            title: 'Staff member added', message: `${String(fullName).trim()} has been added as ${staffRoleLabel(role, await instructorWord(context.tenantId))}.`,
            entityType: 'membership', entityId: result.membershipId, link: `/dashboard/staff?focus=${result.membershipId}`, createdBy: context.actorId,
        });
        return ok(context, { ...result, temporaryPassword: effectivePassword, email, role, fullName, salaryAllocated: Boolean(salary) }, 201);
    } catch (err) {
        return fail(err, context, req);
    }
}

/** Activates or deactivates a staff member's access, or sets the branch, courses and batches of a Staff user. */
export async function PUT(req: NextRequest) {
    const context = await authorize(req, 'staff.write');
    if (context instanceof Response) return context;
    try {
        const body = await req.json();
        const { membershipId, isActive } = body;
        if (body.action === 'reset_password') {
            if (!membershipId) return problem(context, req, 400, 'Validation Error', 'membershipId is required.');
            const [member] = await query<{ user_id: string; role: string; email: string; full_name: string; branch_id: string | null }>(
                `SELECT m.user_id, m.role, u.email, u.full_name, m.branch_id
                 FROM tenant.memberships m
                 JOIN identity_app.users u ON u.user_id = m.user_id
                 WHERE m.membership_id = $1 AND m.tenant_id = $2`,
                [membershipId, context.tenantId]
            );
            if (!member?.user_id) return problem(context, req, 404, 'Not Found', 'Staff member not found.');
            // Parents' sign-ins are reset from Guardians (QA BUG-S-07)
            if (member.role === 'Guardian') return problem(context, req, 404, 'Not Found', 'Staff member not found.');
            // Branch managers reset only their own branch's staff; only an academy administrator resets another administrator
            if (context.restrictedBranchId && member.branch_id !== context.restrictedBranchId) return problem(context, req, 404, 'Not Found', 'Staff member not found.');
            if (member.role === 'TenantAdmin' && context.actorRole !== 'TenantAdmin' && !context.isPlatformAdmin) {
                return problem(context, req, 403, 'Forbidden', 'Only an academy administrator can reset another administrator\'s password.');
            }
            // The administrator may type the new password; otherwise one is generated
            const chosen = typeof body.password === 'string' ? body.password : '';
            if (chosen && chosen !== chosen.trim()) return problem(context, req, 400, 'Validation Error', 'The password cannot start or end with a space.');
            if (chosen) {
                const weak = v.passwordProblem(chosen);
                if (weak) return problem(context, req, 400, 'Validation Error', weak);
            }
            const temporaryPassword = chosen || generateRolePassword(member.role);
            await withTransaction(async tx => {
                await tx.query(`UPDATE identity_app.users SET password_hash = $1 WHERE user_id = $2`, [hashPassword(temporaryPassword), member.user_id]);
                // Who reset whose password, and how; never the password itself
                await writeAudit(tx, { tenantId: context.tenantId, actorId: context.actorId, action: 'staff.password_reset', entityType: 'membership', entityId: String(membershipId), details: { chosenByAdmin: Boolean(chosen) } });
            });
            await revokeUserSessions(member.user_id);
            return ok(context, { temporaryPassword, email: member.email, role: member.role, fullName: member.full_name });
        }
        // Change a staff member's sign-in email (e.g. a placeholder address to a real one, so Forgot password can reach them)
        if (body.action === 'update_email') {
            const targetId = v.uuid(body.membershipId, 'Staff member') as string;
            const email = v.email(body.email, 'Email') as string;
            const [member] = await query<{ user_id: string; role: string; branch_id: string | null; email: string; full_name: string; is_platform_admin: boolean }>(
                `SELECT m.user_id, m.role, m.branch_id, u.email, u.full_name, u.is_platform_admin
                 FROM tenant.memberships m JOIN identity_app.users u ON u.user_id = m.user_id
                 WHERE m.membership_id = $1 AND m.tenant_id = $2`, [targetId, context.tenantId]);
            // Parents' sign-ins are managed from Guardians; branch users only manage their own branch
            if (!member || member.role === 'Guardian' || (context.restrictedBranchId && member.branch_id !== context.restrictedBranchId)) {
                return problem(context, req, 404, 'Not Found', 'Staff member not found.');
            }
            if (member.user_id === context.actorId) return problem(context, req, 409, 'Conflict', 'You cannot change your own sign-in email here.');
            if (member.is_platform_admin) return problem(context, req, 403, 'Forbidden', 'This sign-in is managed by ClassSphere support.');
            if (member.email.toLowerCase() === email) return ok(context, { membershipId: targetId, email, changed: false });
            // Sign-ins are global: an account that also opens another academy can only be changed by its owner
            const [elsewhere] = await query(`SELECT 1 FROM tenant.memberships WHERE user_id = $1 AND tenant_id <> $2 LIMIT 1`, [member.user_id, context.tenantId]);
            if (elsewhere) return problem(context, req, 409, 'Conflict', `${member.full_name} also signs in to another academy, so their sign-in email cannot be changed here.`);
            // Unique within the account's own context (045_account_contexts): another staff sign-in of this academy, or the
            // same kind of account (global, or of this academy and portal) with that email
            const [taken] = await query(
                `SELECT 1 FROM identity_app.users o, identity_app.users me
                 WHERE me.user_id = $2 AND lower(o.email) = $1 AND o.user_id <> $2
                   AND ((o.account_tenant_id IS NOT DISTINCT FROM me.account_tenant_id AND o.account_portal IS NOT DISTINCT FROM me.account_portal)
                        OR o.user_id = identity_app.fn_context_account($3, 'staff', $1))
                 LIMIT 1`, [email, member.user_id, context.tenantId]);
            if (taken) return problem(context, req, 409, 'Conflict', 'Another staff sign-in of this academy already uses this email. Use a different email address.');
            await withTransaction(async tx => {
                await tx.query(`UPDATE identity_app.users SET email = $1 WHERE user_id = $2`, [email, member.user_id]);
                await writeAudit(tx, {
                    tenantId: context.tenantId, actorId: context.actorId, action: 'staff.email_changed', entityType: 'membership', entityId: targetId,
                    details: { from: member.email, to: email },
                });
            });
            invalidateUserAccess(member.user_id);
            await emitNotification({
                tenantId: context.tenantId, branchId: member.branch_id, module: 'staff', eventType: 'staff.updated',
                title: 'Sign-in email changed', message: `${member.full_name}'s sign-in email has been changed.`,
                entityType: 'membership', entityId: targetId, link: `/dashboard/staff?focus=${targetId}`, createdBy: context.actorId,
            }).catch(() => undefined);
            return ok(context, { membershipId: targetId, email, changed: true });
        }
        // Give an instructor exactly these open batches (assign, take over from another instructor, or remove)
        if (body.action === 'assign_batches') {
            const membershipId = v.uuid(body.membershipId, 'Instructor') as string;
            if (!Array.isArray(body.batchIds)) return problem(context, req, 400, 'Validation Error', 'batchIds must be a list.');
            const [member] = await query<{ user_id: string; role: string; branch_id: string | null }>(
                `SELECT user_id, role, branch_id FROM tenant.memberships WHERE membership_id = $1 AND tenant_id = $2`, [membershipId, context.tenantId]);
            if (!member || (context.restrictedBranchId && member.branch_id !== context.restrictedBranchId)) {
                return problem(context, req, 404, 'Not Found', 'Instructor not found.');
            }
            if (member.role !== 'Instructor') return problem(context, req, 400, 'Validation Error', 'Batches are assigned to Instructor users.');
            const batchIds = body.batchIds.map((id: unknown) => v.uuid(id, 'Batch') as string);
            const result = await assignBatchesToInstructor(context.tenantId, member.user_id, batchIds, context.actorId);
            if (result.assigned.length > 0 || result.removed.length > 0) {
                await emitNotification({
                    tenantId: context.tenantId, branchId: member.branch_id, module: 'batches', eventType: 'instructor.batches_changed',
                    title: 'Your batches were updated',
                    message: `You now teach ${result.total} batch${result.total === 1 ? '' : 'es'}.`,
                    entityType: 'membership', entityId: membershipId, link: '/dashboard/batches', createdBy: context.actorId,
                    recipientUserIds: [member.user_id],
                });
                // Managers see it on Users & Roles, with the coach and batch names
                const names = await query<{ coach: string | null; batches: string | null }>(
                    `SELECT (SELECT full_name FROM identity_app.users WHERE user_id = $2) AS coach,
                            (SELECT string_agg(name, ', ' ORDER BY name) FROM academics.batches WHERE tenant_id = $1 AND batch_id = ANY($3::uuid[])) AS batches`,
                    [context.tenantId, member.user_id, result.assigned]);
                const word = await instructorWord(context.tenantId); // (QA-A-18)
                await emitNotification({
                    tenantId: context.tenantId, branchId: member.branch_id, module: 'staff', eventType: 'staff.batches_assigned',
                    title: `${word} assigned to batches`,
                    message: result.assigned.length > 0
                        ? `${word} ${names[0]?.coach ?? ''} has been assigned to ${names[0]?.batches ?? `${result.assigned.length} batch(es)`}.`
                        : `${word} ${names[0]?.coach ?? ''} was removed from ${result.removed.length} batch${result.removed.length === 1 ? '' : 'es'}.`,
                    entityType: 'membership', entityId: membershipId, link: `/dashboard/staff?focus=${membershipId}`, createdBy: context.actorId,
                });
            }
            return ok(context, result);
        }
        if (body.action === 'assign') {
            if (!membershipId) return problem(context, req, 400, 'Validation Error', 'membershipId is required.');
            const assignments = readAssignments(body.assignments);
            const [existingMember] = await query<{ role: string; branch_id: string | null; user_id: string }>(
                `SELECT role, branch_id, user_id FROM tenant.memberships WHERE membership_id = $1 AND tenant_id = $2`,
                [membershipId, context.tenantId]
            );
            if (!existingMember) return problem(context, req, 404, 'Not Found', 'Staff member not found.');
            const branchId = body.branchId ? String(body.branchId) : null;
            if (existingMember.branch_id && branchId !== existingMember.branch_id) {
                return problem(context, req, 400, 'Validation Error', 'This coach is already assigned to a branch. Only courses and batches in their assigned branch can be added.');
            }
            if (branchId) {
                const [branch] = await query(`SELECT 1 FROM tenant.branches WHERE branch_id = $1 AND tenant_id = $2`, [branchId, context.tenantId]);
                if (!branch) return problem(context, req, 400, 'Validation Error', 'Branch not found.');
            }
            await checkAssignments(context.tenantId, branchId, assignments);
            await saveAssignments(context.tenantId, context.actorId, membershipId, branchId, assignments);
            if (existingMember.role === 'BranchManager' && branchId) {
                const [u] = await query<{ full_name: string }>(`SELECT full_name FROM identity_app.users WHERE user_id = $1`, [existingMember.user_id]);
                await query(`UPDATE tenant.branches SET head_user_id = $1, head_name = $2 WHERE branch_id = $3 AND tenant_id = $4`,
                    [existingMember.user_id, u?.full_name || null, branchId, context.tenantId]);
            }
            const [who] = await query<{ full_name: string }>(`SELECT full_name FROM identity_app.users WHERE user_id = $1`, [existingMember.user_id]);
            await emitNotification({
                tenantId: context.tenantId, branchId: branchId ?? existingMember.branch_id, module: 'staff', eventType: 'staff.updated',
                title: 'Staff assignment updated', message: `${who?.full_name ?? 'A staff member'}'s branch, programs and batches have been updated.`,
                entityType: 'membership', entityId: membershipId, link: `/dashboard/staff?focus=${membershipId}`, createdBy: context.actorId,
            });
            return ok(context, { saved: true });
        }
        if (!membershipId || typeof isActive !== 'boolean') {
            return problem(context, req, 400, 'Validation Error', 'membershipId and isActive are required.');
        }
        // Parents are managed from Guardians (Disable login), not here (QA retest #12)
        const [targetRole] = await query<{ role: string }>(`SELECT role FROM tenant.memberships WHERE membership_id::text = $1 AND tenant_id = $2`, [String(membershipId), context.tenantId]);
        if (!targetRole || targetRole.role === 'Guardian') return problem(context, req, 404, 'Not Found', 'Staff member not found.');
        if (!isActive) {
            // Never lock the academy out (QA BUG-S-03/A-06/R-10): no one deactivates themselves, and the last active
            // academy administrator stays active
            const [target] = await query<{ user_id: string; role: string }>(
                `SELECT user_id, role FROM tenant.memberships WHERE membership_id::text = $1 AND tenant_id = $2`, [String(membershipId), context.tenantId]);
            if (target?.user_id === context.actorId) return problem(context, req, 409, 'Conflict', 'You cannot deactivate your own account. Ask another administrator.');
            if (target?.role === 'TenantAdmin') {
                const [others] = await query<{ n: number }>(
                    `SELECT count(*)::int AS n FROM tenant.memberships WHERE tenant_id = $1 AND role = 'TenantAdmin' AND is_active AND membership_id::text <> $2`,
                    [context.tenantId, String(membershipId)]);
                if (!others?.n) return problem(context, req, 409, 'Conflict', 'This is the only active academy administrator. Add another administrator before deactivating this one.');
            }
        }
        const res = await callFn('tenant.fn_membership_set_active', context.tenantId, membershipId, isActive, context.actorId);

        // Sign-ins are global: deactivating someone here switches off their account only when they have no other
        // active membership (another academy or role keeps working); activating always re-enables the account.
        const [member] = await query<{ user_id: string }>(
            `SELECT user_id FROM tenant.memberships WHERE membership_id = $1 AND tenant_id = $2`,
            [membershipId, context.tenantId]
        );
        if (member?.user_id) {
            await query(
                `UPDATE identity_app.users u SET is_active = $1
                 WHERE u.user_id = $2
                   AND ($1 OR (NOT u.is_platform_admin AND NOT EXISTS (
                        SELECT 1 FROM tenant.memberships m WHERE m.user_id = u.user_id AND m.is_active AND m.membership_id <> $3)))`,
                [isActive, member.user_id, membershipId]
            );
            invalidateUserAccess(member.user_id);
            const [who] = await query<{ full_name: string; branch_id: string | null }>(
                `SELECT u.full_name, m.branch_id FROM tenant.memberships m JOIN identity_app.users u ON u.user_id = m.user_id WHERE m.membership_id = $1`, [membershipId]);
            await emitNotification({
                tenantId: context.tenantId, branchId: who?.branch_id ?? null, module: 'staff', eventType: isActive ? 'staff.activated' : 'staff.deactivated',
                title: isActive ? 'Staff member activated' : 'Staff member deactivated',
                message: `${who?.full_name ?? 'A staff member'} has been ${isActive ? 'activated' : 'deactivated'}.`,
                entityType: 'membership', entityId: membershipId, link: `/dashboard/staff?focus=${membershipId}`, createdBy: context.actorId,
            });
        }

        return ok(context, res);
    } catch (err) {
        return fail(err, context, req);
    }
}
