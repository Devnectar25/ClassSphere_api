import { NextRequest } from 'next/server';
import { callFn, query } from '@/lib/db/db';
import { ACADEMY_TYPES, hashPassword } from '@/lib/auth';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { branchIdsInScope, staffScope } from '@/lib/api/scope';
import * as v from '@/lib/api/validate';

/**
 * Academy Workspace, Settings & Provisioning API
 * Traceability: TDD Section 10.4, 11; PLT-005, PLT-006
 */
const MAX_LOGO_BYTES = 512 * 1024;

export async function GET(req: NextRequest) {
    const context = await authorize(req, null);
    if (context instanceof Response) return context;
    try {
        const workspace = await callFn<{ branches?: Array<{ branchId: string; headName?: string | null }> } | null>('tenant.fn_tenant_get', context.tenantId, context.actorId);
        if (!workspace) {
            return problem(context, req, 404, 'Not Found', 'Academy workspace not found.');
        }

        if (workspace.branches && workspace.branches.length > 0) {
            const branchManagers = await query<{ branch_id: string; user_id: string; full_name: string }>(
                `SELECT m.branch_id, m.user_id, u.full_name
                 FROM tenant.memberships m
                 JOIN identity_app.users u ON u.user_id = m.user_id
                 WHERE m.tenant_id = $1 AND m.role = 'BranchManager' AND m.is_active = true AND m.branch_id IS NOT NULL
                 ORDER BY m.created_at DESC`,
                [context.tenantId]
            );
            const managerMap = new Map<string, string>();
            for (const bm of branchManagers) {
                if (!managerMap.has(bm.branch_id)) {
                    managerMap.set(bm.branch_id, bm.full_name);
                }
            }
            for (const b of workspace.branches) {
                const managerName = managerMap.get(b.branchId);
                if (managerName) {
                    b.headName = managerName;
                }
            }
        }
        const branches = await branchIdsInScope(context);
        const scope = await staffScope(context);
        return ok(context, {
            ...workspace,
            ...(branches ? { branches: (workspace.branches ?? []).filter(b => branches.has(b.branchId)) } : {}),
            // Staff limited to their assigned courses and batches
            staffAccess: scope ? { courses: scope.courseIds.length, batches: scope.batchIds.length } : null,
        });
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function PUT(req: NextRequest) {
    const context = await authorize(req, 'settings.write');
    if (context instanceof Response) return context;

    try {
        const { name, currency, timezone, branding, settings } = await req.json();
        const logo = branding?.logoUrl;
        if (logo && (typeof logo !== 'string' || !/^data:image\/(png|jpeg|webp|svg\+xml);base64,/.test(logo) || logo.length > MAX_LOGO_BYTES * 1.37)) {
            return problem(context, req, 400, 'Validation Error', 'Logo must be a PNG, JPG, WEBP or SVG image of at most 512 KB.');
        }
        const sig = branding?.signatorySignatureUrl;
        if (sig && (typeof sig !== 'string' || !/^data:image\/(png|jpeg|webp|svg\+xml);base64,/.test(sig) || sig.length > MAX_LOGO_BYTES * 1.37)) {
            return problem(context, req, 400, 'Validation Error', 'Signatory signature must be a PNG, JPG, WEBP or SVG image of at most 512 KB.');
        }
        if (currency !== undefined && currency !== null && (typeof currency !== 'string' || !/^[A-Za-z]{3}$/.test(currency.trim()))) {
            return problem(context, req, 400, 'Validation Error', 'Currency must be a valid 3-letter ISO currency code (e.g. INR, USD, EUR).');
        }
        const safeCurrency = typeof currency === 'string' ? currency.trim().toUpperCase() : null;
        // Only the fields sent are changed, but every field sent must be valid (the UI's checks are repeated here)
        const safeName = name === undefined || name === null ? null : v.requiredText(name, 'Academy name', { min: 2, max: 200 });
        if (timezone !== undefined && timezone !== null && (typeof timezone !== 'string' || !v.isValidTimezone(timezone.trim()))) {
            return problem(context, req, 400, 'Validation Error', 'Timezone must be a valid IANA timezone (e.g. Asia/Kolkata).');
        }
        if (settings !== undefined && settings !== null && (typeof settings !== 'object' || Array.isArray(settings))) {
            return problem(context, req, 400, 'Validation Error', 'settings must be an object.');
        }
        if (settings) {
            // Contact details are checked only when they change, so saving another settings section never fails on old data
            const [current] = await query<{ settings: Record<string, unknown> | null }>(
                `SELECT settings FROM tenant.organizations WHERE tenant_id = $1`, [context.tenantId]);
            const changed = (key: string) => settings[key] && settings[key] !== current?.settings?.[key];
            if (changed('email')) settings.email = v.email(settings.email, 'Contact email');
            if (changed('phone')) settings.phone = v.phone(settings.phone, 'Contact phone');
            for (const key of ['category', 'city', 'address', 'academicSession'] as const) {
                if (settings[key] !== undefined && settings[key] !== null && settings[key] !== '') {
                    settings[key] = v.text(settings[key], key, { max: 200, optional: true });
                }
            }
        }
        const result = await callFn('tenant.fn_tenant_settings_update',
            context.tenantId, safeName, safeCurrency, typeof timezone === 'string' ? timezone.trim() : null, branding ?? null, settings ?? null, context.actorId);
        return ok(context, result);
    } catch (err) {
        return fail(err, context, req);
    }
}

/** Provisions a new academy and its administrator sign-in (platform administrators only). */
export async function POST(req: NextRequest) {
    const context = await authorize(req, 'platform');
    if (context instanceof Response) return context;

    try {
        const { name, slug, academyType, currency, timezone, planTier, adminName, adminEmail, adminPassword } = await req.json();

        if (!name || !slug) {
            return problem(context, req, 400, 'Validation Error', 'Academy name and slug are required.');
        }
        if (academyType && !ACADEMY_TYPES.includes(academyType)) {
            return problem(context, req, 400, 'Validation Error', `Academy type must be one of: ${ACADEMY_TYPES.join(', ')}.`);
        }
        if (adminEmail && adminPassword && String(adminPassword).length < 8) {
            return problem(context, req, 400, 'Validation Error', 'The admin password must be at least 8 characters.');
        }
        if (currency && (typeof currency !== 'string' || !/^[A-Za-z]{3}$/.test(currency.trim()))) {
            return problem(context, req, 400, 'Validation Error', 'Currency must be a valid 3-letter ISO currency code (e.g. INR, USD, EUR).');
        }

        const safeCurrency = typeof currency === 'string' ? currency.trim().toUpperCase() : null;
        const result = await callFn('tenant.fn_tenant_create',
            name, slug, academyType || null, safeCurrency, timezone || null, planTier || null,
            adminName || null, adminEmail || null, adminPassword ? hashPassword(adminPassword) : null, context.actorId);
        return ok(context, result, 201);
    } catch (err) {
        return fail(err, context, req);
    }
}
