import { NextRequest } from 'next/server';
import { query } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { writeAudit } from '@/lib/billing/credit-ledger';
import { clearPageAccessCache, readPageAccess, PAGE_ACCESS_PAGES, PAGE_ACCESS_ROLES, type PageAccessLevel } from '@/lib/api/page-access';

/**
 * Role & Page Access of this academy (see lib/api/page-access.ts).
 * GET → { access: { role: { path: level } } }: any signed-in member (the web app hides restricted pages with it).
 * PUT { role, path, access }   sets one page for one role (full | read | none); "full" removes the restriction.
 * PUT { role, reset: true }    removes every restriction of the role. Academy administrators only (settings.write).
 */
export async function GET(req: NextRequest) {
    const context = await authorize(req, null);
    if (context instanceof Response) return context;
    try {
        return ok(context, { access: await readPageAccess(context.tenantId) });
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function PUT(req: NextRequest) {
    const context = await authorize(req, 'settings.write');
    if (context instanceof Response) return context;
    try {
        const body = await req.json().catch(() => null);
        if (!body || typeof body !== 'object') return problem(context, req, 400, 'Validation Error', 'The request must be a JSON object.');
        const role = String(body.role ?? '');
        if (!(PAGE_ACCESS_ROLES as readonly string[]).includes(role)) {
            return problem(context, req, 400, 'Validation Error', `Role must be one of: ${PAGE_ACCESS_ROLES.join(', ')}. The academy owner's access cannot be restricted.`);
        }
        const current = { ...(await readPageAccess(context.tenantId)) };
        let details: Record<string, unknown>;
        if (body.reset === true) {
            delete current[role];
            details = { role, reset: true };
        } else {
            const path = String(body.path ?? '');
            if (!PAGE_ACCESS_PAGES[path]) return problem(context, req, 400, 'Validation Error', 'Choose one of the pages listed on Role & Page Access.');
            const access = String(body.access ?? '') as PageAccessLevel;
            if (!['full', 'read', 'none'].includes(access)) return problem(context, req, 400, 'Validation Error', 'Access must be full, read or none.');
            const forRole = { ...(current[role] ?? {}) };
            if (access === 'full') delete forRole[path]; else forRole[path] = access;
            if (Object.keys(forRole).length) current[role] = forRole; else delete current[role];
            details = { role, path, access };
        }
        await query(`UPDATE tenant.organizations SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{pageAccess}', $2::jsonb, true) WHERE tenant_id = $1`,
            [context.tenantId, JSON.stringify(current)]);
        clearPageAccessCache(context.tenantId);
        await writeAudit({ query }, { tenantId: context.tenantId, actorId: context.actorId, action: 'settings.page_access', entityType: 'organization', entityId: context.tenantId, details });
        return ok(context, { access: current });
    } catch (err) {
        return fail(err, context, req);
    }
}
