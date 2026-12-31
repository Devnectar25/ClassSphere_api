import type { NextRequest } from 'next/server';
import { query } from '@/lib/db/db';

/**
 * Role & Page Access (Staff → Role & Page Access): an academy owner can lower what a role may do on a page — "View only" or
 * "No access" — for Branch Managers, Finance, Instructors and front-desk Staff. Stored on the academy
 * (tenant.organizations.settings.pageAccess = { role: { '/dashboard/<page>': 'full' | 'read' | 'none' } }) and enforced
 * here for the API and in the web app for the menu and direct URLs (QA O-1: it used to live in one browser only and was
 * never enforced). It only restricts: a role never gets more than its own permissions allow.
 *
 * Pages whose data other pages also need (students, guardians, programs, batches, branches, staff, notices, settings) are
 * "shared": restricting them refuses changes only, so lists and pickers elsewhere keep working.
 */
export type PageAccessLevel = 'full' | 'read' | 'none';
export type PageAccessMap = Record<string, Record<string, PageAccessLevel>>;

export const PAGE_ACCESS_ROLES = ['BranchManager', 'Finance', 'Instructor', 'Staff'] as const;
export const PAGE_ACCESS_PAGES: Record<string, string> = {
    '/dashboard': 'Dashboard', '/dashboard/branches': 'Branches', '/dashboard/staff': 'Staff & Roles', '/dashboard/settings': 'Settings',
    '/dashboard/students': 'Students', '/dashboard/guardians': 'Guardians', '/dashboard/courses': 'Programs', '/dashboard/batches': 'Batches',
    '/dashboard/attendance': 'Attendance', '/dashboard/tests': 'Assessments', '/dashboard/notices': 'Notices & Events',
    '/dashboard/achievements': 'Achievements', '/dashboard/fees': 'Fees & Dues', '/dashboard/invoices': 'Invoices',
    '/dashboard/payments': 'Payments', '/dashboard/reports': 'Reports',
};

/** API path → the page it belongs to. `shared`: other pages read it too, so only changes are refused. */
const RULES: Array<{ api: RegExp; page: string; shared?: boolean; types?: (type: string) => boolean }> = [
    { api: /^\/api\/v1\/reports\/?$/, page: '/dashboard', types: t => ['dashboard', 'activities', 'aging'].includes(t) },
    { api: /^\/api\/v1\/reports\/?$/, page: '/dashboard/reports', types: t => !['dashboard', 'activities', 'aging'].includes(t) },
    { api: /^\/api\/v1\/branches(\/|$)/, page: '/dashboard/branches', shared: true },
    { api: /^\/api\/v1\/staff(\/|$)/, page: '/dashboard/staff', shared: true },
    { api: /^\/api\/v1\/tenants(\/|$)/, page: '/dashboard/settings', shared: true },
    { api: /^\/api\/v1\/students(\/|$)/, page: '/dashboard/students', shared: true },
    { api: /^\/api\/v1\/guardians(\/|$)/, page: '/dashboard/guardians', shared: true },
    { api: /^\/api\/v1\/courses(\/|$)/, page: '/dashboard/courses', shared: true },
    { api: /^\/api\/v1\/batches(\/|$)/, page: '/dashboard/batches', shared: true },
    { api: /^\/api\/v1\/notices(\/|$)/, page: '/dashboard/notices', shared: true },
    { api: /^\/api\/v1\/attendance(\/|$)/, page: '/dashboard/attendance' },
    { api: /^\/api\/v1\/tests(\/|$)/, page: '/dashboard/tests' },
    { api: /^\/api\/v1\/achievements(\/|$)/, page: '/dashboard/achievements' },
    { api: /^\/api\/v1\/(fees|billing)(\/|$)/, page: '/dashboard/fees' },
    { api: /^\/api\/v1\/invoices(\/|$)/, page: '/dashboard/invoices' },
    { api: /^\/api\/v1\/payments(\/|$)/, page: '/dashboard/payments' },
];

const cache = new Map<string, { at: number; map: PageAccessMap }>();
const TTL_MS = 15_000;

export function clearPageAccessCache(tenantId: string) { cache.delete(tenantId); }

/** The academy's saved restrictions (empty when none were set). */
export async function readPageAccess(tenantId: string): Promise<PageAccessMap> {
    const hit = cache.get(tenantId);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.map;
    const [row] = await query<{ access: PageAccessMap | null }>(`SELECT settings->'pageAccess' AS access FROM tenant.organizations WHERE tenant_id = $1`, [tenantId]);
    const map = row?.access && typeof row.access === 'object' ? row.access : {};
    cache.set(tenantId, { at: Date.now(), map });
    return map;
}

/** The refusal message when the academy restricted this API's page for the caller's role; null when allowed. */
export async function pageAccessRefusal(tenantId: string, role: string, req: NextRequest): Promise<string | null> {
    if (!(PAGE_ACCESS_ROLES as readonly string[]).includes(role)) return null;
    const path = req.nextUrl.pathname;
    const type = req.nextUrl.searchParams.get('type') ?? '';
    const rule = RULES.find(r => r.api.test(path) && (!r.types || r.types(type)));
    if (!rule) return null;
    const level = (await readPageAccess(tenantId))[role]?.[rule.page];
    if (!level || level === 'full') return null;
    const write = req.method !== 'GET' && req.method !== 'HEAD';
    const name = PAGE_ACCESS_PAGES[rule.page] ?? rule.page;
    if (level === 'none' && (!rule.shared || write)) return `Your academy has turned off ${name} for your role.`;
    if (level === 'read' && write) return `Your academy has set ${name} to view only for your role.`;
    return null;
}
