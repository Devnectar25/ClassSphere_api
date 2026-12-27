import { NextRequest } from 'next/server';
import { callFn } from '@/lib/db/db';
import { timingSafeEqual } from 'node:crypto';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';

/**
 * POST /api/v1/billing/overdue/recalculate
 * Secret-protected endpoint for Vercel Cron (or manual trigger by Admin/Finance)
 * Recalculates days overdue, overdue status, applies late fees according to active rules,
 * and publishes parent engagement reminder notices.
 */
export async function POST(req: NextRequest) {
    const correlationId = req.headers.get('x-correlation-id') || crypto.randomUUID();
    const correlated = { correlationId };
    const authHeader = req.headers.get('authorization') || '';
    const cronHeader = req.headers.get('x-cron-secret');
    // No built-in fallback: without CRON_SECRET the all-academy mode is simply disabled
    const configuredSecret = process.env.CRON_SECRET || process.env.VERCEL_CRON_SECRET || '';
    const matches = (candidate: string | null) => {
        if (!configuredSecret || configuredSecret.length < 16 || !candidate) return false;
        const a = Buffer.from(candidate);
        const b = Buffer.from(configuredSecret);
        return a.length === b.length && timingSafeEqual(a, b);
    };

    const isCronAuthorized = matches(cronHeader) || (authHeader.startsWith('Bearer ') && matches(authHeader.slice(7)));

    if (isCronAuthorized) {
        // Vercel Cron triggers recalculation across all active tenants
        try {
            const result = await callFn(
                'billing.fn_invoice_overdue_recalculate',
                null,
                null
            );
            return ok(correlated, result);
        } catch (err) {
            return fail(err, correlated, req);
        }
    }

    // Otherwise, an academy admin or finance officer recalculates their own academy (full session and account checks)
    const context = await authorize(req, 'billing.write');
    if (context instanceof Response) return context;

    const allowedRoles = ['PlatformAdmin', 'TenantAdmin', 'Finance'];
    if (!context.isPlatformAdmin && !allowedRoles.includes(context.actorRole)) {
        return problem(
            context,
            req,
            403,
            'Forbidden',
            'Only academy administrators and finance officers can trigger fee recalculation.'
        );
    }

    try {
        const result = await callFn(
            'billing.fn_invoice_overdue_recalculate',
            context.tenantId,
            context.actorId
        );
        return ok(context, result);
    } catch (err) {
        return fail(err, context, req);
    }
}
