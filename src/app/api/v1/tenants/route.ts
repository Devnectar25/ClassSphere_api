import { NextRequest } from 'next/server';
import { callFn, query } from '@/lib/db/db';
import { ACADEMY_TYPES, can, hashPassword } from '@/lib/auth';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { branchIdsInScope, staffScope } from '@/lib/api/scope';
import * as v from '@/lib/api/validate';

/**
 * Academy Workspace, Settings & Provisioning API
 * Traceability: TDD Section 10.4, 11; PLT-005, PLT-006
 */
const MAX_LOGO_BYTES = 512 * 1024;

/** The only branding keys the app reads (settings page, ID cards, receipts); anything else is refused. */
const BRANDING_KEYS = ['primaryColor', 'secondaryColor', 'tagline', 'logoUrl', 'academyAddress', 'academyPhone', 'signatoryName', 'signatoryDesignation', 'signatorySignatureUrl'];
const BRANDING_COLORS: Record<string, string> = { primaryColor: 'Primary colour', secondaryColor: 'Secondary colour' };
const BRANDING_TEXT: Record<string, { label: string; max: number }> = {
    tagline: { label: 'Tagline', max: 150 },
    academyAddress: { label: 'Academy address', max: 300 },
    signatoryName: { label: 'Signatory name', max: 100 },
    signatoryDesignation: { label: 'Signatory designation', max: 100 },
};
/** Free-text settings; most are copied into the primary branch (city/state VARCHAR(100), pincode VARCHAR(20)) or academy_type (VARCHAR(50)). */
const SETTINGS_TEXT: Record<string, { label: string; max: number }> = {
    category: { label: 'Class category', max: 50 },
    city: { label: 'City', max: 100 },
    address: { label: 'Address', max: 200 },
    academicSession: { label: 'Academic session', max: 200 },
    state: { label: 'State', max: 100 },
    country: { label: 'Country', max: 100 },
    location: { label: 'PIN / postal code', max: 20 },
};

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
        // Plan, billing, entitlements and seats are for academy administrators only; parents also get just the branch basics
        // (QA BUG-P-08/R-12: parents and teachers received MRR, gateway ids and commission)
        if (!context.isPlatformAdmin && !can(context.actorRole, 'settings.write')) {
            const w = workspace as Record<string, unknown>;
            delete w.subscription; delete w.entitlements; delete w.seats;
            // Platform-review fields of the academy record are not for teachers, front desk or parents either (QA E2E-6)
            const org = w.organization as Record<string, unknown> | undefined;
            if (org) for (const k of ['documents', 'commissionRate', 'rejectionReason', 'suspendedAt', 'suspendedBy', 'verificationStatus']) delete org[k];
            if (context.actorRole === 'Guardian' && Array.isArray(workspace.branches)) {
                workspace.branches = workspace.branches.map(b => {
                    const { branchId, name, code, address, phone, city } = b as Record<string, unknown> & { branchId: string };
                    return { branchId, name, code, address, phone, city } as typeof b;
                });
            }
        }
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
        if (branding !== undefined && branding !== null && (typeof branding !== 'object' || Array.isArray(branding))) {
            return problem(context, req, 400, 'Validation Error', 'branding must be an object.');
        }
        const current = settings || branding ? (await query<{ settings: Record<string, unknown> | null; branding: Record<string, unknown> | null; branch_country: string | null }>(
            `SELECT o.settings, o.branding,
                    (SELECT b.country FROM tenant.branches b WHERE b.tenant_id = o.tenant_id AND b.is_primary = true LIMIT 1) AS branch_country
             FROM tenant.organizations o WHERE o.tenant_id = $1`, [context.tenantId]))[0] : undefined;
        if (branding) {
            const unknown = Object.keys(branding).find(k => !BRANDING_KEYS.includes(k));
            if (unknown) return problem(context, req, 400, 'Validation Error', `Unknown branding setting "${unknown}".`);
            for (const [key, label] of Object.entries(BRANDING_COLORS)) {
                const colour = branding[key];
                if (colour === undefined || colour === null || colour === '') continue;
                if (typeof colour !== 'string' || !/^#[0-9A-Fa-f]{6}$/.test(colour.trim())) v.invalid(`${label} must be a hex colour like #1E3A8A.`);
                branding[key] = colour.trim();
            }
            for (const [key, opts] of Object.entries(BRANDING_TEXT)) {
                if (branding[key] !== undefined && branding[key] !== null) branding[key] = v.text(branding[key], opts.label, { max: opts.max, optional: true }) ?? '';
            }
            // Like the contact phone below: checked when it changes, so an older saved value never blocks a branding save
            const phone = branding.academyPhone;
            if (phone !== undefined && phone !== null && phone !== '' && phone !== current?.branding?.academyPhone) {
                branding.academyPhone = v.phone(phone, 'Academy contact number');
            }
        }
        if (settings) {
            // Contact details are checked only when they change, so saving another settings section never fails on old data
            const changed = (key: string) => settings[key] && settings[key] !== current?.settings?.[key];
            if (changed('email')) settings.email = v.email(settings.email, 'Contact email');
            if (changed('phone')) settings.phone = v.phone(settings.phone, 'Contact phone');
            for (const [key, opts] of Object.entries(SETTINGS_TEXT)) {
                if (settings[key] !== undefined && settings[key] !== null && settings[key] !== '') {
                    settings[key] = v.text(settings[key], opts.label, { max: opts.max, optional: true });
                }
            }
            if (settings.location) {
                const country = String(settings.country || current?.settings?.country || current?.branch_country || 'India').trim().toLowerCase();
                if (country === 'india' && !/^[1-9]\d{5}$/.test(settings.location)) {
                    v.invalid('Enter a valid 6-digit Indian PIN code (it cannot start with 0).');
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
        v.requiredText(name, 'Academy name', { min: 2, max: 200 });
        if (typeof slug !== 'string' || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug) || slug.length > 100) {
            return problem(context, req, 400, 'Validation Error', 'Slug must be up to 100 lowercase letters, digits and single hyphens (e.g. bright-minds).');
        }
        if (academyType && !ACADEMY_TYPES.includes(academyType)) {
            return problem(context, req, 400, 'Validation Error', `Academy type must be one of: ${ACADEMY_TYPES.join(', ')}.`);
        }
        if (adminEmail && adminPassword) {
            // The same password policy as sign-up, password reset and staff accounts
            const weak = v.passwordProblem(String(adminPassword));
            if (weak) return problem(context, req, 400, 'Validation Error', weak);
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
