import { NextRequest } from 'next/server';
import { enableGuardianLogin } from '@/lib/guardian-login';
import { authorize } from '@/lib/api/context';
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
        const { guardianId, password, reset } = await req.json();
        if (!guardianId) return problem(context, req, 400, 'Validation Error', 'guardianId is required.');
        await requireGuardianInScope(context, String(guardianId));
        const trimmed = password ? String(password).trim() : '';
        if (password && trimmed.length < 8) {
            return problem(context, req, 400, 'Validation Error', 'Passwords must be at least 8 characters.');
        }
        if (trimmed) {
            const weak = passwordProblem(trimmed);
            if (weak) return problem(context, req, 400, 'Validation Error', weak);
        }
        // Never resets the password of a sign-in used elsewhere (another academy, a staff role, the platform team)
        const credentials = await enableGuardianLogin(context.tenantId, String(guardianId), context.actorId, { reset: reset === true, password: trimmed || null });
        return ok(context, { credentials });
    } catch (err) {
        return fail(err, context, req);
    }
}
