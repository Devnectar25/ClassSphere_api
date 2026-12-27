import { NextRequest } from 'next/server';
import { enableGuardianLogin } from '@/lib/guardian-login';
import { authorize, invalidateUserAccess, revokeUserSessions } from '@/lib/api/context';
import { query } from '@/lib/db/db';
import { ok, fail, problem } from '@/lib/api/respond';
import { requireGuardianInScope } from '@/lib/api/scope';
import { passwordProblem } from '@/lib/api/validate';

/**
 * Invites a guardian to the parent portal (email from the guardian record). An existing password is kept unless the
 * body has `reset: true` or a chosen `password`.
 * Returns a newly set password once (only its hash is stored), or password null when the parent keeps their own.
 */
export async function POST(req: NextRequest) {
    const context = await authorize(req, 'guardians.write');
    if (context instanceof Response) return context;
    try {
        const { guardianId, password, reset, action } = await req.json();
        if (!guardianId) return problem(context, req, 400, 'Validation Error', 'guardianId is required.');
        if (action !== undefined && action !== null && action !== 'disable' && action !== 'invite') {
            return problem(context, req, 400, 'Validation Error', 'action must be invite or disable.');
        }
        await requireGuardianInScope(context, String(guardianId));
        if (action === 'disable') {
            // Switches off the parent's portal access in this academy and ends their current session (QA BUG-R-16).
            // The sign-in itself is kept (it may be used elsewhere); inviting the parent again switches access back on.
            const [g] = await query<{ user_id: string | null }>(`SELECT user_id FROM academics.guardians WHERE tenant_id = $1 AND guardian_id = $2`, [context.tenantId, String(guardianId)]);
            if (!g) return problem(context, req, 404, 'Not Found', 'Guardian not found.');
            if (!g.user_id) return problem(context, req, 409, 'Conflict', 'This parent has no portal login.');
            await query(`UPDATE tenant.memberships SET is_active = false WHERE tenant_id = $1 AND user_id = $2 AND role = 'Guardian'`, [context.tenantId, g.user_id]);
            invalidateUserAccess(g.user_id);
            return ok(context, { disabled: true });
        }
        if (password && String(password) !== String(password).trim()) {
            return problem(context, req, 400, 'Validation Error', 'The password cannot start or end with a space.');
        }
        const trimmed = password ? String(password) : '';
        if (password && trimmed.length < 8) {
            return problem(context, req, 400, 'Validation Error', 'Passwords must be at least 8 characters.');
        }
        if (trimmed) {
            const weak = passwordProblem(trimmed);
            if (weak) return problem(context, req, 400, 'Validation Error', weak);
        }
        // Never resets the password of a sign-in used elsewhere (another academy, a staff role, the platform team)
        const credentials = await enableGuardianLogin(context.tenantId, String(guardianId), context.actorId, { reset: reset === true, password: trimmed || null });
        // A new password ends the parent's old sessions (QA BUG-R-14)
        if (credentials.password && !credentials.existingAccount && (reset === true || Boolean(trimmed))) {
            const [g] = await query<{ user_id: string | null }>(`SELECT user_id FROM academics.guardians WHERE tenant_id = $1 AND guardian_id = $2`, [context.tenantId, String(guardianId)]);
            if (g?.user_id) await revokeUserSessions(g.user_id);
        }
        // An invite after a disable switches the portal access back on
        const reEnabled = await query<{ user_id: string }>(`UPDATE tenant.memberships m SET is_active = true FROM academics.guardians g WHERE g.tenant_id = $1 AND g.guardian_id = $2 AND m.tenant_id = g.tenant_id AND m.user_id = g.user_id AND m.role = 'Guardian' RETURNING m.user_id`, [context.tenantId, String(guardianId)]);
        // Forget the cached "inactive" answer so the parent is let in at once (QA NEW-09: refused for up to 10 s)
        for (const r of reEnabled) invalidateUserAccess(r.user_id);
        return ok(context, { credentials });
    } catch (err) {
        return fail(err, context, req);
    }
}
