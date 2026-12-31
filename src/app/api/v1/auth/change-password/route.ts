import { NextRequest } from 'next/server';
import { callFn } from '@/lib/db/db';
import { resolveRequestContext } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { hashPassword, verifyPassword } from '@/lib/auth';
import { findUser } from '@/lib/api/session';
import { clientIp, hit, tooMany } from '@/lib/api/rate-limit';
import { passwordProblem } from '@/lib/api/validate';

/**
 * Change your own password while signed in (POST /auth/change-password { currentPassword, newPassword, confirmPassword }).
 * Any role: parents from the portal's Account page, staff from their profile. Only the signed-in account changes; a sign-in
 * of the same email in another academy keeps its own password (045_account_contexts).
 */
export async function POST(req: NextRequest) {
    const context = resolveRequestContext(req);
    if (!context) return problem({ correlationId: crypto.randomUUID() }, req, 401, 'Unauthorized', 'Sign in to continue.');
    try {
        const wait = Math.max(hit(`pwchange:${context.actorId}`, 5, 15 * 60 * 1000), hit(`pwchange:ip:${clientIp(req)}`, 30, 15 * 60 * 1000));
        if (wait) return tooMany(wait, context.correlationId, req.nextUrl.pathname);
        const body = await req.json();
        const current = typeof body.currentPassword === 'string' ? body.currentPassword : '';
        const next = typeof body.newPassword === 'string' ? body.newPassword : '';
        if (!current) return problem(context, req, 400, 'Validation Error', 'Enter your current password.');
        if (next !== (typeof body.confirmPassword === 'string' ? body.confirmPassword : '')) return problem(context, req, 400, 'Validation Error', 'The new passwords do not match.');
        const weak = next !== next.trim() ? 'The password cannot start or end with a space.' : passwordProblem(next);
        if (weak) return problem(context, req, 400, 'Validation Error', weak);
        const user = await findUser(null, context.actorId);
        if (!user || !user.isActive) return problem(context, req, 401, 'Unauthorized', 'Sign in to continue.');
        if (!verifyPassword(current, user.passwordHash)) return problem(context, req, 400, 'Validation Error', 'Your current password is not correct.');
        if (verifyPassword(next, user.passwordHash)) return problem(context, req, 400, 'Validation Error', 'Choose a password different from your current one.');
        const personal = [user.fullName, user.email?.split('@')[0] ?? ''].flatMap(s => s.split(/\s+/)).map(s => s.trim().toLowerCase()).filter(s => s.length >= 3);
        if (personal.some(t => next.toLowerCase().includes(t))) return problem(context, req, 400, 'Validation Error', 'The password should not contain your name or email.');
        await callFn('identity_app.fn_user_password_reset', user.userId, hashPassword(next));
        return ok(context, { changed: true, message: 'Your password has been changed.' });
    } catch (err) {
        return fail(err, context, req);
    }
}
