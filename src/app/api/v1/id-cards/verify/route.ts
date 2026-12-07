import { NextRequest } from 'next/server';
import { ok, fail, problem } from '@/lib/api/respond';
import { verifyIdCardByToken } from '@/lib/academics/id-cards';

/**
 * Public QR Verification Endpoint for Digital Student ID Cards.
 * Exposes strictly non-sensitive verification data only.
 */
export async function GET(req: NextRequest) {
    const correlationId = req.headers.get('x-correlation-id') || crypto.randomUUID();
    const ctx = { correlationId };
    try {
        const token = req.nextUrl.searchParams.get('token') || '';
        if (!token.trim()) {
            return problem(ctx, req, 400, 'Missing Token', 'Verification token is required.');
        }

        const verification = await verifyIdCardByToken(token);
        if (!verification) {
            return problem(ctx, req, 404, 'Card Not Found', 'No student ID card matches this verification token.');
        }

        return ok(ctx, verification);
    } catch (err) {
        return fail(err, ctx, req);
    }
}
