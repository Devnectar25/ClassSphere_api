import { callFn, query } from '@/lib/db/db';
import { generatePassword, hashPassword } from '@/lib/auth';

export interface GuardianCredentials {
    email: string;
    /** Temporary password to show once; null when the parent keeps the password of an existing sign-in. */
    password: string | null;
    /** The sign-in is also used elsewhere (another academy, a staff role), so this academy can never reset it. */
    existingAccount: boolean;
}

/**
 * Enables a parent's portal sign-in, and resets its password only when `reset` is given.
 *
 * An invite (no reset) generates a password only for an account that has none yet; an existing one is kept.
 * Sign-ins are global (identity_app.users), so a reset applies only to a login used solely as a parent login in this
 * academy. If the email already belongs to someone's sign-in elsewhere (another academy, a staff
 * role or the platform team), that password is never touched: the parent is linked and keeps their own password.
 */
export async function enableGuardianLogin(tenantId: string, guardianId: string, actorId: string, options: { reset?: boolean; password?: string | null } = {}): Promise<GuardianCredentials> {
    const [guardian] = await query<{ email: string; user_id: string | null }>(
        `SELECT email, user_id FROM academics.guardians WHERE tenant_id = $1 AND guardian_id = $2`, [tenantId, guardianId]);
    if (!guardian) throw Object.assign(new Error('Guardian not found.'), { code: 'P0002' });

    const [existing] = await query<{ user_id: string; has_password: boolean; shared: boolean }>(
        `SELECT u.user_id, u.password_hash IS NOT NULL AS has_password,
                (u.is_platform_admin
                 OR EXISTS (SELECT 1 FROM tenant.memberships m WHERE m.user_id = u.user_id AND (m.tenant_id <> $2 OR m.role <> 'Guardian'))) AS shared
         FROM identity_app.users u
         WHERE u.user_id = $1 OR lower(u.email) = lower($3)
         ORDER BY (u.user_id = $1) DESC LIMIT 1`,
        [guardian.user_id, tenantId, guardian.email]);

    const reset = Boolean(options.reset || options.password);
    const keepsPassword = existing && (existing.shared || (existing.has_password && !reset));
    const password = keepsPassword ? null : (options.password || generatePassword('Parent'));
    // The stored function links the user and never overwrites an existing password
    const login = await callFn<{ email: string; userId?: string }>('academics.fn_guardian_portal_enable',
        tenantId, guardianId, hashPassword(password ?? generatePassword('Unused')), actorId);

    if (password && existing) {
        // A parent-only login of this academy: apply the new password
        await query(`UPDATE identity_app.users SET password_hash = $1, is_active = true WHERE user_id = $2`, [hashPassword(password), existing.user_id]);
    }
    return { email: login.email, password, existingAccount: Boolean(existing?.shared) };
}
