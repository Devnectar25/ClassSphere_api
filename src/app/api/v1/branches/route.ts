import { NextRequest } from 'next/server';
import { callFn, query, withTransaction } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { branchIdsInScope } from '@/lib/api/scope';
import * as v from '@/lib/api/validate';
import { emitNotification } from '@/lib/notifications/service';
import { writeAudit } from '@/lib/billing/credit-ledger';

/** Validated branch fields shared by create and update. */
async function readBranch(tenantId: string, body: Record<string, unknown>, branchId: string | null) {
    const name = v.requiredText(body.name, 'Branch name', { min: 2, max: 150 });
    if (!/[a-zA-Z]/.test(name)) v.invalid('Branch name must contain letters.');
    const code = v.requiredText(body.code, 'Branch code', { max: 20 }).toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9_-]*$/.test(code)) v.invalid('Branch code may use letters, numbers, hyphens and underscores only.');
    const address = v.text(body.address, 'Address', { max: 500, optional: true });
    const phone = v.phone(body.phone, 'Phone number', { optional: true });
    // head_name is VARCHAR(150); a typed name (no user picked) must also be a real name, not one letter
    const picked = typeof body.headUserId === 'string' && body.headUserId.trim() !== '';
    const headName = v.text(body.headName, 'Manager name', { min: picked ? undefined : 2, max: 150, optional: true });
    const [dup] = await query<{ name: string }>(
        `SELECT name FROM tenant.branches WHERE tenant_id = $1 AND LOWER(TRIM(name)) = LOWER($2) AND ($3::uuid IS NULL OR branch_id <> $3::uuid) LIMIT 1`,
        [tenantId, name, branchId]);
    if (dup) throw Object.assign(new Error(`A branch named "${dup.name}" already exists.`), { code: '23505' });
    return { name, code, address, phone, headName };
}

/** Refuses, before anything is written, a chosen head who is a member of this academy in a role other than Branch Manager. */
async function assertHeadAllowed(tenantId: string, headUserId: unknown) {
    if (typeof headUserId !== 'string' || !headUserId.trim()) return;
    const roles = await query<{ role: string; full_name: string }>(
        `SELECT m.role, u.full_name FROM tenant.memberships m JOIN identity_app.users u ON u.user_id = m.user_id
         WHERE m.tenant_id = $1 AND m.user_id::text = $2`, [tenantId, headUserId.trim()]);
    if (roles.length > 0 && !roles.some(r => r.role === 'BranchManager')) {
        v.invalid(`${roles[0].full_name} is a ${roles[0].role} user. Only Branch Managers can head a branch: create a Branch Manager in Users & Roles, or change this user's role there first.`);
    }
}

const DUPLICATE_CODE = { branches_tenant_id_code_key: 'A branch with this code already exists. Choose a different code.' };

/**
 * Ensures that a Branch Manager is properly linked or created as a user with
 * role = 'BranchManager' in tenant.memberships and reflected on the branch.
 */
export async function syncBranchManager(
    tenantId: string,
    branchId: string,
    headUserId: string | null | undefined,
    headName: string | null | undefined
): Promise<{ userId: string | null; fullName: string | null }> {
    const cleanName = (headName && typeof headName === 'string' && headName.trim()) ? headName.trim() : null;
    let resolvedUserId = (headUserId && typeof headUserId === 'string' && headUserId.trim()) ? headUserId.trim() : null;
    let resolvedName = cleanName;

    if (!resolvedUserId && !cleanName) {
        await query(
            `UPDATE tenant.branches SET head_user_id = NULL, head_name = NULL WHERE branch_id = $1 AND tenant_id = $2`,
            [branchId, tenantId]
        );
        return { userId: null, fullName: null };
    }

    if (resolvedUserId) {
        // Only a member of this academy can head one of its branches
        const [u] = await query<{ user_id: string; full_name: string }>(
            `SELECT u.user_id, u.full_name FROM identity_app.users u
             WHERE u.user_id = $1 AND EXISTS (SELECT 1 FROM tenant.memberships m WHERE m.user_id = u.user_id AND m.tenant_id = $2)`,
            [resolvedUserId, tenantId]
        );
        if (u) {
            resolvedName = cleanName || u.full_name;
        } else {
            resolvedUserId = null;
        }
    }

    if (!resolvedUserId && cleanName) {
        // A typed name links only to an existing Branch Manager of this academy. Otherwise it stays a plain label:
        // no sign-in is created, nobody from another academy is attached and no one's role is changed.
        const [manager] = await query<{ user_id: string; full_name: string }>(
            `SELECT u.user_id, u.full_name FROM identity_app.users u
             JOIN tenant.memberships m ON m.user_id = u.user_id
             WHERE m.tenant_id = $1 AND m.role = 'BranchManager' AND LOWER(TRIM(u.full_name)) = LOWER(TRIM($2))
             LIMIT 1`,
            [tenantId, cleanName]
        );
        if (manager) {
            resolvedUserId = manager.user_id;
            resolvedName = manager.full_name;
        }
    }

    if (resolvedUserId) {
        // The branch's active manager is not unlinked as a side effect: a Branch Manager without a branch would see every
        // branch. The owner moves or deactivates them first, on purpose (QA-A-02 / QA-A-13).
        const [sitting] = await query<{ full_name: string }>(
            `SELECT u.full_name FROM tenant.memberships m JOIN identity_app.users u ON u.user_id = m.user_id
             WHERE m.tenant_id = $1 AND m.branch_id = $2 AND m.role = 'BranchManager' AND m.is_active AND m.user_id <> $3 LIMIT 1`,
            [tenantId, branchId, resolvedUserId]);
        if (sitting) {
            v.invalid(`${sitting.full_name} is still the Branch Manager of this branch. Make them head of another branch, or deactivate them in Instructors & Roles, before choosing a new manager.`);
        }
        // Ensure role = 'BranchManager' and branch_id = branchId in tenant.memberships
        const [existing] = await query<{ membership_id: string; role: string }>(
            `SELECT membership_id, role FROM tenant.memberships WHERE tenant_id = $1 AND user_id = $2 AND role = 'BranchManager'`,
            [tenantId, resolvedUserId]
        );

        if (existing) {
            await query(
                `UPDATE tenant.memberships SET branch_id = $1, is_active = true WHERE membership_id = $2`,
                [branchId, existing.membership_id]
            );
        } else {
            const [other] = await query<{ membership_id: string; role: string }>(
                `SELECT membership_id, role FROM tenant.memberships
                 WHERE tenant_id = $1 AND user_id = $2 AND role NOT IN ('TenantAdmin', 'BranchManager')
                 LIMIT 1`,
                [tenantId, resolvedUserId]
            );

            if (other) {
                // Never swap someone's role as a side effect of editing a branch (they would silently lose e.g. billing access)
                v.invalid(`${resolvedName ?? 'This user'} is a ${other.role} user. Only Branch Managers can head a branch: create a Branch Manager in Users & Roles, or change this user's role there first.`);
            } else {
                await query(
                    `INSERT INTO tenant.memberships (tenant_id, user_id, branch_id, role, title, is_active)
                     VALUES ($1, $2, $3, 'BranchManager', 'Branch Manager', true)
                     ON CONFLICT (tenant_id, user_id, role)
                     DO UPDATE SET branch_id = EXCLUDED.branch_id, is_active = true`,
                    [tenantId, resolvedUserId, branchId]
                );
            }
        }

        // A manager heads one branch: the branch they left no longer names them (and is not "healed" back to them) (QA-A-13)
        await query(
            `UPDATE tenant.branches SET head_user_id = NULL, head_name = NULL WHERE tenant_id = $1 AND head_user_id = $2 AND branch_id <> $3`,
            [tenantId, resolvedUserId, branchId]
        );
    }

    await query(
        `UPDATE tenant.branches SET head_user_id = $1, head_name = $2 WHERE branch_id = $3 AND tenant_id = $4`,
        [resolvedUserId, resolvedName, branchId, tenantId]
    );

    return { userId: resolvedUserId, fullName: resolvedName };
}

/**
 * Branch listing (GET)
 */
export async function GET(req: NextRequest) {
    const context = await authorize(req, 'academics.read');
    if (context instanceof Response) return context;
    try {
        const rows = await query<{
            branch_id: string;
            name: string;
            code: string;
            address: string | null;
            phone: string | null;
            is_primary: boolean;
            is_active: boolean;
            head_user_id: string | null;
            head_name: string | null;
        }>(
            // The head is an active Branch Manager of this branch: a manager who moved to another branch or was deactivated
            // is not shown any more; a typed name with no user stays a plain label (QA-A-13)
            `SELECT b.branch_id, b.name, b.code, b.address, b.phone, b.is_primary, b.is_active,
                    bm.user_id AS head_user_id,
                    COALESCE(bm.full_name, CASE WHEN b.head_user_id IS NULL THEN b.head_name END) AS head_name
             FROM tenant.branches b
             LEFT JOIN LATERAL (
                 SELECT m.user_id, mu.full_name
                 FROM tenant.memberships m
                 JOIN identity_app.users mu ON mu.user_id = m.user_id
                 WHERE m.tenant_id = b.tenant_id AND m.branch_id = b.branch_id AND m.role = 'BranchManager' AND m.is_active = true
                 ORDER BY (m.user_id = b.head_user_id) DESC NULLS LAST, m.created_at DESC
                 LIMIT 1
             ) bm ON true
             WHERE b.tenant_id = $1 AND b.is_active = true
             ORDER BY b.is_primary DESC, b.name ASC`,
            [context.tenantId]
        );
        const allowed = await branchIdsInScope(context);
        return ok(context, rows.filter(r => !allowed || allowed.has(r.branch_id)).map(r => ({
            branchId: r.branch_id,
            name: r.name,
            code: r.code,
            address: r.address,
            phone: r.phone,
            isPrimary: r.is_primary,
            isActive: r.is_active,
            headUserId: r.head_user_id,
            headName: r.head_name
        })));
    } catch (err) {
        return fail(err, context, req);
    }
}

/**
 * Branch creation (no plan limit: ClassSphere is free)
 * Traceability: TDD Section 10.4; PLT-005
 */
export async function POST(req: NextRequest) {
    const context = await authorize(req, 'branches.write');
    if (context instanceof Response) return context;
    try {
        const body = await req.json();
        const { headUserId, isPrimary, isActive } = body;
        const { name, code, address, phone, headName } = await readBranch(context.tenantId, body, null);
        await assertHeadAllowed(context.tenantId, headUserId);

        const result = await callFn<{ success: boolean; branchId: string }>('tenant.fn_branch_create',
            context.tenantId, name, code, address, phone, context.actorId);

        if (result?.branchId) {
            const synced = await syncBranchManager(context.tenantId, result.branchId, headUserId, headName);

            await callFn('tenant.fn_branch_update',
                context.tenantId,
                result.branchId,
                name,
                code,
                address,
                phone,
                synced.userId,
                isPrimary !== undefined ? Boolean(isPrimary) : null,
                isActive !== undefined ? Boolean(isActive) : true,
                context.actorId
            );

            await emitNotification({
                tenantId: context.tenantId,
                branchId: result.branchId,
                module: 'branches',
                eventType: 'branch.created',
                title: 'New Branch Created',
                message: `Branch "${name}" (${code}) has been created.`,
                priority: 'normal',
                entityType: 'branch',
                entityId: result.branchId,
                link: '/dashboard/branches',
                createdBy: context.actorId,
            });
        }

        return ok(context, result, 201);
    } catch (err) {
        const dup = v.conflictMessage(err, DUPLICATE_CODE);
        if (dup) return problem(context, req, 409, 'Conflict', dup);
        return fail(err, context, req);
    }
}

/**
 * Branch update
 */
export async function PUT(req: NextRequest) {
    const context = await authorize(req, 'branches.write');
    if (context instanceof Response) return context;
    try {
        const body = await req.json();
        const { headUserId, isPrimary, isActive } = body;
        const branchId = v.uuid(body.branchId, 'Branch ID') as string;
        const [owned] = await query(`SELECT 1 FROM tenant.branches WHERE branch_id = $1 AND tenant_id = $2`, [branchId, context.tenantId]);
        if (!owned) return problem(context, req, 404, 'Not Found', 'Branch not found.');
        const { name, code, address, phone, headName } = await readBranch(context.tenantId, body, branchId);
        await assertHeadAllowed(context.tenantId, headUserId);

        const synced = await syncBranchManager(context.tenantId, branchId, headUserId, headName);

        const result = await callFn('tenant.fn_branch_update',
            context.tenantId,
            branchId,
            name,
            code,
            address,
            phone,
            synced.userId,
            isPrimary !== undefined ? Boolean(isPrimary) : null,
            isActive !== undefined ? Boolean(isActive) : true,
            context.actorId
        );

        await emitNotification({
            tenantId: context.tenantId,
            branchId,
            module: 'branches',
            eventType: 'branch.updated',
            title: 'Branch Updated',
            message: `Branch "${name}" (${code}) details were updated.`,
            priority: 'low',
            entityType: 'branch',
            entityId: branchId,
            link: '/dashboard/branches',
            createdBy: context.actorId,
        });

        return ok(context, result);
    } catch (err) {
        const dup = v.conflictMessage(err, DUPLICATE_CODE);
        if (dup) return problem(context, req, 409, 'Conflict', dup);
        return fail(err, context, req);
    }
}

/**
 * Branch deletion
 */
export async function DELETE(req: NextRequest) {
    const context = await authorize(req, 'branches.write');
    if (context instanceof Response) return context;
    try {
        const searchParams = req.nextUrl.searchParams;
        let branchId = searchParams.get('branchId');
        if (!branchId) {
            const body = await req.json().catch(() => ({}));
            branchId = body?.branchId;
        }

        if (!branchId) {
            return problem(context, req, 400, 'Validation Error', 'Branch ID is required.');
        }
        const id = v.uuid(branchId, 'Branch ID') as string;
        const [branch] = await query<{ is_primary: boolean }>(`SELECT is_primary FROM tenant.branches WHERE branch_id = $1 AND tenant_id = $2`, [id, context.tenantId]);
        if (!branch) return problem(context, req, 404, 'Not Found', 'Branch not found.');

        // Deleting the branch would move its manager and staff into the primary branch, with access to all of its learners
        // and money. Active staff are moved or deactivated first, on purpose (QA-A-02). Deactivated accounts keep no access;
        // they move to the primary branch with the branch's records and stay deactivated.
        if (!branch.is_primary) {
            const staff = await query<{ full_name: string; role: string }>(
                `SELECT u.full_name, m.role FROM tenant.memberships m JOIN identity_app.users u ON u.user_id = m.user_id
                 WHERE m.tenant_id = $1 AND m.branch_id = $2 AND m.is_active AND m.role NOT IN ('TenantAdmin', 'Guardian')
                 ORDER BY m.role, u.full_name`, [context.tenantId, id]);
            if (staff.length > 0) {
                const label = (role: string) => role === 'BranchManager' ? 'Branch Manager' : role;
                const names = staff.map(s => `${s.full_name} (${label(s.role)})`);
                const list = names.length > 5 ? `${names.slice(0, 5).join(', ')} and ${names.length - 5} more` : names.join(', ');
                const how = staff.some(s => s.role === 'BranchManager')
                    ? 'Make the Branch Manager head of another branch (Branches → Edit), move or deactivate the others in Instructors & Roles'
                    : 'Move or deactivate them in Instructors & Roles';
                return problem(context, req, 409, 'Conflict',
                    `This branch still has active staff: ${list}. Deleting it would give them access to the primary branch. ${how}, then delete the branch.`);
            }
        }

        const result = await withTransaction(async tx => {
            // A program of this branch stays a program of one branch (the one that receives its batches), not academy-wide (QA-A-02)
            if (!branch.is_primary) {
                await tx.query(
                    `UPDATE academics.courses SET branch_id = (
                         SELECT branch_id FROM tenant.branches WHERE tenant_id = $1 AND branch_id <> $2 ORDER BY is_primary DESC, created_at ASC LIMIT 1)
                     WHERE tenant_id = $1 AND branch_id = $2`, [context.tenantId, id]);
            }
            // A deactivated Branch Manager of this branch would move to the primary branch with it, and reactivating them
            // would make them manager of the primary branch (QA-A-21). They become deactivated Staff instead: Staff see only
            // the batches assigned to them, so reactivating grants nothing until the owner chooses their role and branch again.
            if (!branch.is_primary) {
                const demoted = await tx.query<{ membership_id: string; user_id: string }>(
                    `UPDATE tenant.memberships SET role = 'Staff'
                     WHERE tenant_id = $1 AND branch_id = $2 AND role = 'BranchManager' AND NOT is_active
                     RETURNING membership_id, user_id`, [context.tenantId, id]);
                for (const m of demoted) {
                    await writeAudit(tx, {
                        tenantId: context.tenantId, actorId: context.actorId, action: 'staff.role_changed', entityType: 'membership', entityId: m.membership_id,
                        details: { from: 'BranchManager', to: 'Staff', reason: 'branch deleted while the manager was deactivated', branchId: id },
                    });
                }
            }
            const [row] = await tx.query<{ result: unknown }>(`SELECT tenant.fn_branch_delete($1, $2, $3) AS result`, [context.tenantId, id, context.actorId]);
            return row?.result;
        });
        return ok(context, result);
    } catch (err) {
        return fail(err, context, req);
    }
}
