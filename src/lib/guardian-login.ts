import { callFn, query, withTransaction } from '@/lib/db/db';
import { generatePassword, hashPassword } from '@/lib/auth';
import { writeAudit } from '@/lib/billing/credit-ledger';
import { invalidateUserAccess } from '@/lib/api/context';

export interface GuardianCredentials {
    email: string;
    /** Temporary password to show once; null when the parent keeps the password of an existing sign-in. */
    password: string | null;
    /** The parent keeps an older sign-in shared with another academy or a staff role (its password is never shown or set). */
    existingAccount: boolean;
    /** This invite gave the parent their own sign-in for this academy, separate from the older shared one. */
    separated?: boolean;
}

/**
 * Enables a parent's portal sign-in, and resets its password only when `reset` is given.
 *
 * Sign-ins belong to one academy context (045_account_contexts): the parent portal of this academy uses its own account,
 * found by identity_app.fn_context_account. When the email already signs in to another academy or to this academy's staff
 * panel, that account is left alone and the parent gets a new account of this academy with its own password.
 * - Invite (no reset): a new account gets a generated password; an existing parent account of this academy keeps its own.
 * - Reset (or a chosen password): the parent account of this academy gets the new password. An older shared account
 *   (made before 045, also used by another academy or a staff role) is never changed: this academy's parent portal moves
 *   to a new account of its own with the new password, and the shared account keeps its password and other academies.
 */
export async function enableGuardianLogin(tenantId: string, guardianId: string, actorId: string, options: { reset?: boolean; password?: string | null } = {}): Promise<GuardianCredentials> {
    const [guardian] = await query<{ email: string; user_id: string | null }>(
        `SELECT email, user_id FROM academics.guardians WHERE tenant_id = $1 AND guardian_id = $2`, [tenantId, guardianId]);
    if (!guardian) throw Object.assign(new Error('Guardian not found.'), { code: 'P0002' });

    // This academy's parent sign-in for the guardian: the linked one, else the email's parent account here
    const [existing] = await query<{ user_id: string; has_password: boolean; shared: boolean }>(
        `SELECT u.user_id, u.password_hash IS NOT NULL AS has_password,
                (u.account_tenant_id IS NULL AND (u.is_platform_admin
                 OR EXISTS (SELECT 1 FROM tenant.memberships m WHERE m.user_id = u.user_id AND (m.tenant_id <> $2 OR m.role <> 'Guardian')))) AS shared
         FROM identity_app.users u
         WHERE u.user_id = COALESCE($1::uuid, identity_app.fn_context_account($2, 'parent', $3))`,
        [guardian.user_id, tenantId, guardian.email]);

    const reset = Boolean(options.reset || options.password);
    if (existing?.shared && reset) {
        const password = options.password || generatePassword('Parent');
        await separateParentLogin(tenantId, guardianId, existing.user_id, hashPassword(password), actorId);
        const login = await callFn<{ email: string }>('academics.fn_guardian_portal_enable', tenantId, guardianId, hashPassword(generatePassword('Unused')), actorId);
        return { email: login.email, password, existingAccount: false, separated: true };
    }

    const keepsPassword = existing && (existing.shared || (existing.has_password && !reset));
    const password = keepsPassword ? null : (options.password || generatePassword('Parent'));
    // The stored function links (or creates) this academy's parent account and never overwrites an existing password
    const login = await callFn<{ email: string; userId?: string }>('academics.fn_guardian_portal_enable',
        tenantId, guardianId, hashPassword(password ?? generatePassword('Unused')), actorId);

    if (password && existing) {
        // This academy's own parent account: apply the new password
        await query(`UPDATE identity_app.users SET password_hash = $1, is_active = true WHERE user_id = $2`, [hashPassword(password), existing.user_id]);
    }
    return { email: login.email, password, existingAccount: Boolean(existing?.shared) };
}

/**
 * Gives this academy's parent portal its own account, taken off an older shared sign-in: a copy of the person's details
 * with the new password, made for (tenant, parent). The academy's Guardian membership and guardian records move to it;
 * the shared account keeps its password, its other academies and its staff roles.
 */
async function separateParentLogin(tenantId: string, guardianId: string, sharedUserId: string, passwordHash: string, actorId: string) {
    await withTransaction(async tx => {
        const [created] = await tx.query<{ user_id: string }>(
            `INSERT INTO identity_app.users (email, password_hash, full_name, phone, email_verified_at, phone_verified_at, account_tenant_id, account_portal)
             SELECT lower(email), $2, full_name, phone, email_verified_at, phone_verified_at, $3, 'parent'
             FROM identity_app.users WHERE user_id = $1
             RETURNING user_id`, [sharedUserId, passwordHash, tenantId]);
        await tx.query(`UPDATE tenant.memberships SET user_id = $1 WHERE tenant_id = $2 AND user_id = $3 AND role = 'Guardian'`, [created.user_id, tenantId, sharedUserId]);
        await tx.query(`UPDATE academics.guardians SET user_id = $1 WHERE tenant_id = $2 AND user_id = $3`, [created.user_id, tenantId, sharedUserId]);
        await writeAudit(tx, {
            tenantId, actorId, action: 'guardian.login_separated', entityType: 'guardian', entityId: guardianId,
            details: { from: sharedUserId, to: created.user_id },
        });
    });
    invalidateUserAccess(sharedUserId);
}
