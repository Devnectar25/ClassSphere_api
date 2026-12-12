import { NextRequest } from 'next/server';
import { callFn, query } from '@/lib/db/db';
import { DEFAULT_PARENT_PASSWORD, hashPassword } from '@/lib/auth';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';

/**
 * Creates or resets a guardian's parent-portal sign-in (email from the guardian record).
 * Returns the temporary password once; only its hash is stored.
 */
export async function POST(req: NextRequest) {
    const context = await authorize(req, 'guardians.write');
    if (context instanceof Response) return context;
    try {
        const { guardianId, password } = await req.json();
        if (!guardianId) return problem(context, req, 400, 'Validation Error', 'guardianId is required.');
        const trimmed = password ? String(password).trim() : '';
        if (password && trimmed.length < 8) {
            return problem(context, req, 400, 'Validation Error', 'Passwords must be at least 8 characters.');
        }
        const secret = trimmed || DEFAULT_PARENT_PASSWORD;
        const passwordHash = hashPassword(secret);
        const login = await callFn<{ email: string; userId?: string }>('academics.fn_guardian_portal_enable',
            context.tenantId, guardianId, passwordHash, context.actorId);
        // Ensure reset/custom passwords always overwrite the existing password_hash on identity_app.users
        if (login?.userId) {
            await query(`UPDATE identity_app.users SET password_hash = $1, is_active = true WHERE user_id = $2`, [passwordHash, login.userId]);
        } else {
            await query(
                `UPDATE identity_app.users SET password_hash = $1, is_active = true
                 WHERE user_id = (SELECT user_id FROM academics.guardians WHERE guardian_id = $2 AND tenant_id = $3)`,
                [passwordHash, guardianId, context.tenantId]
            );
        }
        return ok(context, { credentials: { email: login.email, password: secret } });
    } catch (err) {
        return fail(err, context, req);
    }
}
