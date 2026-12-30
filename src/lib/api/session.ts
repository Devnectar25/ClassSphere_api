import { callFn, query } from '@/lib/db/db';
import { ROLE_PERMISSIONS, signToken, type UserRole } from '@/lib/auth';

export interface Membership {
    tenantId: string;
    tenantName: string;
    academyType: string;
    role: UserRole;
    branchId: string | null;
    orgStatus?: string;
    verificationStatus?: string;
    rejectionReason?: string | null;
}

export interface AuthUser {
    userId: string;
    fullName: string;
    email: string | null;
    passwordHash: string;
    isActive: boolean;
    isPlatformAdmin: boolean;
    isSuspended: boolean;
    memberships: Membership[];
}

/** Looks a user up by sign-in identifier (email or mobile number), or by id when the identifier is null. */
export function findUser(email: string | null, userId: string | null) {
    return callFn<AuthUser | null>('identity_app.fn_user_auth_lookup', email, userId);
}

/** The portal a membership opens: parents (and students) the parent portal, every other role the staff panel. */
export type Portal = 'staff' | 'parent';
export const portalOf = (role: string): Portal => (role === 'Guardian' ? 'parent' : 'staff');

/**
 * Every sign-in of an email address or mobile number, oldest first (045_account_contexts).
 * One email can have one account per academy and portal, each with its own password, so sign-in and password reset
 * look at all of them; the password (or the academy the person picks) decides which one is meant.
 */
export async function findUsers(identifier: string): Promise<AuthUser[]> {
    const id = identifier.trim();
    if (!id) return [];
    const rows = id.includes('@')
        ? await query<{ user_id: string }>(
            `SELECT user_id FROM identity_app.users WHERE email IS NOT NULL AND lower(email) = lower($1) ORDER BY created_at LIMIT 20`, [id])
        : await query<{ user_id: string }>(
            `SELECT user_id FROM identity_app.users
             WHERE phone IS NOT NULL AND right(regexp_replace(phone, '\\D', '', 'g'), 10) = right(regexp_replace($1, '\\D', '', 'g'), 10)
             ORDER BY created_at LIMIT 20`, [id]);
    const users: AuthUser[] = [];
    for (const r of rows) {
        const user = await findUser(null, r.user_id);
        if (user) users.push(user);
    }
    return users;
}

/** Can this account open anything at all (an active academy, or the platform for its team)? */
export const canSignIn = (user: AuthUser) => user.isActive && !user.isSuspended
    && (user.isPlatformAdmin || user.memberships.some(m => m.orgStatus === 'active' || !m.orgStatus));

const ROLE_WORDS: Record<string, string> = { TenantAdmin: 'Academy Owner', BranchManager: 'Branch Manager', Finance: 'Finance', Instructor: 'Instructor', Staff: 'Staff', Guardian: 'Parent' };

/** One line naming where an account signs in, e.g. "Sunrise Sports Academy (Instructor)"; for password-reset choices. */
export function accountLabel(user: AuthUser) {
    const places = academyChoices(user).map(c => `${c.tenantName} (${ROLE_WORDS[c.role] ?? c.role})`);
    if (user.isPlatformAdmin) places.unshift('ClassSphere platform');
    return places.join(', ') || 'ClassSphere sign-in';
}

/** The academies (and portals) an account opens, for "Which academy?" choices. */
export function academyChoices(user: AuthUser) {
    const seen = new Set<string>();
    return user.memberships
        .filter(m => m.orgStatus === 'active' || !m.orgStatus)
        .map(m => ({ tenantId: m.tenantId, tenantName: m.tenantName, academyType: m.academyType, role: m.role, portal: portalOf(m.role) }))
        .filter(c => !seen.has(`${c.tenantId}|${c.portal}`) && Boolean(seen.add(`${c.tenantId}|${c.portal}`)));
}

/**
 * Issues a session for the user in the given academy (or the platform scope for operators).
 * `portal` picks the membership when one account opens both panels of the academy (older shared accounts).
 */
export async function issueSession(user: AuthUser, tenantId: string | null, portal?: Portal | null) {
    const inAcademy = tenantId ? user.memberships.filter(m => m.tenantId === tenantId) : [];
    const membership = (portal && inAcademy.find(m => portalOf(m.role) === portal)) || inAcademy[0];
    let role: UserRole;
    let branchId: string | null = null;
    let tenantName: string | null = null;

    if (membership) {
        role = membership.role;
        branchId = membership.branchId && membership.role !== 'TenantAdmin' ? membership.branchId : null;
        tenantName = membership.tenantName;
    } else if (user.isPlatformAdmin) {
        role = tenantId ? 'TenantAdmin' : 'PlatformAdmin';
        if (tenantId) {
            const workspace = await callFn<{ organization: { name: string } } | null>('tenant.fn_tenant_get', tenantId, user.userId);
            if (!workspace) return null;
            tenantName = workspace.organization.name;
        }
    } else {
        return null;
    }

    await callFn('identity_app.fn_user_login_record', user.userId, tenantId);
    const claims = { sub: user.userId, name: user.fullName, tid: tenantId, role, bid: branchId, pa: user.isPlatformAdmin };
    return {
        token: signToken(claims),
        user: { userId: user.userId, fullName: user.fullName, email: user.email, isPlatformAdmin: user.isPlatformAdmin },
        session: { tenantId, tenantName, role, branchId, permissions: ROLE_PERMISSIONS[role] },
        memberships: user.memberships,
    };
}
