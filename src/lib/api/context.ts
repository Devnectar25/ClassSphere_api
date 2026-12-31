import { NextRequest } from 'next/server';
import { can, verifyToken, type Permission, type UserRole } from '@/lib/auth';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { callFn } from '@/lib/db/db';
import { staffMembership } from '@/lib/api/scope';
import { query } from '@/lib/db/db';
import { pageAccessRefusal } from '@/lib/api/page-access';

/**
 * Tenant Context Derivation & RBAC Resolution
 * Traceability: TDD Section 11, 13; PLT-004, PLT-005, DECISION-005
 *
 * Identity comes only from a verified session token (Authorization: Bearer …). The academy and branch
 * scope are claims of that token; a user who is not branch-scoped may narrow a request to one branch with
 * the X-Branch-Id header (consolidated view when absent). Tenant ids are never read from request bodies.
 */
export type { UserRole };

export interface RequestContext {
    tenantId: string;
    actorId: string;
    actorRole: UserRole;
    branchId: string | null;
    /** Branch the account belongs to; unlike branchId never a branch view the user merely selected */
    restrictedBranchId: string | null;
    isPlatformAdmin: boolean;
    correlationId: string;
    idempotencyKey?: string;
    /** When the session token expires (seconds since 1970) */
    sessionExpiresAt?: number;
    /** When the session token was issued (milliseconds since 1970); older tokens do not carry it */
    sessionIssuedAt?: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requestedBranch(req: NextRequest): string | null {
    const id = req.headers.get('x-branch-id');
    return id && UUID.test(id) ? id : null;
}

export function resolveRequestContext(req: NextRequest): RequestContext | null {
    const header = req.headers.get('authorization') ?? '';
    const claims = header.startsWith('Bearer ') ? verifyToken(header.slice(7)) : null;
    if (!claims) return null;

    return {
        tenantId: claims.tid ?? '',
        actorId: claims.sub,
        actorRole: claims.role,
        branchId: claims.bid ?? requestedBranch(req),
        restrictedBranchId: claims.bid ?? null,
        isPlatformAdmin: claims.pa,
        correlationId: req.headers.get('x-correlation-id') || crypto.randomUUID(),
        idempotencyKey: req.headers.get('idempotency-key') || req.headers.get('x-idempotency-key') || undefined,
        sessionExpiresAt: typeof (claims as { exp?: unknown }).exp === 'number' ? (claims as { exp: number }).exp : undefined,
        sessionIssuedAt: typeof (claims as { iat?: unknown }).iat === 'number' ? (claims as { iat: number }).iat : undefined,
    };
}

interface AccessState {
    exists: boolean;
    isActive: boolean;
    isSuspended: boolean;
}

// Short-lived cache so each request does not hit the database; cleared for a user when their status changes
const ACCESS_TTL_MS = 10_000;
const ACCESS_STALE_GRACE_MS = 60_000;
const accessCache = new Map<string, { state: AccessState; at: number }>();
const accessInFlight = new Map<string, Promise<AccessState>>();

/**
 * Ends every session of a user that was signed in before now (after an administrator resets their password, QA BUG-R-14/S-06).
 * Stored on the user's memberships (profile.sessionsRevokedAt, seconds), so it holds across server restarts and instances.
 */
export async function revokeUserSessions(userId: string) {
    await query(
        `UPDATE tenant.memberships SET profile = jsonb_set(COALESCE(profile, '{}'::jsonb), '{sessionsRevokedAt}', to_jsonb($2::bigint)) WHERE user_id = $1`,
        [userId, Date.now()]); // milliseconds, compared with the token's issue time (QA NEW-07)
    invalidateUserAccess(userId);
}

const revokedCache = new Map<string, { at: number; revokedAt: number }>();
async function sessionsRevokedAt(userId: string): Promise<number> {
    const cached = revokedCache.get(userId);
    if (cached && Date.now() - cached.at < ACCESS_TTL_MS) return cached.revokedAt;
    const [row] = await query<{ revoked: string | null }>(
        `SELECT max((profile->>'sessionsRevokedAt')::bigint)::text AS revoked FROM tenant.memberships WHERE user_id = $1 AND profile ? 'sessionsRevokedAt'`, [userId]);
    const revokedAt = Number(row?.revoked ?? 0) || 0;
    revokedCache.set(userId, { at: Date.now(), revokedAt });
    return revokedAt;
}

export function invalidateUserAccess(userId: string) {
    revokedCache.delete(userId);
    accessCache.delete(userId);
    for (const key of membershipCache.keys()) if (key.startsWith(`${userId}|`)) membershipCache.delete(key);
}

// Same short cache for "is this user still an active member of this academy?"
const membershipCache = new Map<string, { active: boolean; at: number }>();

async function activeMember(userId: string, tenantId: string): Promise<boolean> {
    const key = `${userId}|${tenantId}`;
    const cached = membershipCache.get(key);
    if (cached && Date.now() - cached.at < ACCESS_TTL_MS) return cached.active;
    const [row] = await query<{ active: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM tenant.memberships WHERE user_id = $1 AND tenant_id = $2 AND is_active) AS active`, [userId, tenantId]);
    const active = Boolean(row?.active);
    membershipCache.set(key, { active, at: Date.now() });
    return active;
}

async function userAccess(userId: string): Promise<AccessState> {
    const cached = accessCache.get(userId);
    if (cached && Date.now() - cached.at < ACCESS_TTL_MS) return cached.state;

    const pending = accessInFlight.get(userId);
    if (pending) return pending;

    const promise = (async () => {
        try {
            const state = await callFn<AccessState>('identity_app.fn_user_access_check', userId);
            accessCache.set(userId, { state, at: Date.now() });
            return state;
        } catch (firstErr) {
            await new Promise(r => setTimeout(r, 150));
            try {
                const state = await callFn<AccessState>('identity_app.fn_user_access_check', userId);
                accessCache.set(userId, { state, at: Date.now() });
                return state;
            } catch (retryErr) {
                if (cached && Date.now() - cached.at < ACCESS_STALE_GRACE_MS) {
                    return cached.state;
                }
                throw retryErr ?? firstErr;
            }
        } finally {
            accessInFlight.delete(userId);
        }
    })();

    accessInFlight.set(userId, promise);
    return promise;
}

/**
 * Rejects sessions of accounts that were suspended, deactivated or removed after the token was issued.
 * Returns a problem response to send back, or null when the account may continue.
 */
export async function checkAccountAccess(req: NextRequest, context: RequestContext): Promise<Response | null> {
    const deny = (status: number, title: string, detail: string) =>
        createProblemDetailsResponse(status, title, detail, context.correlationId, req.nextUrl.pathname);
    const state = await userAccess(context.actorId);
    if (!state.exists) return deny(401, 'Unauthorized', 'This account no longer exists. Sign in again.');
    if (state.isSuspended) return deny(403, 'Account Suspended', 'Your account has been suspended. Please contact ClassSphere support.');
    if (!state.isActive) return deny(403, 'Account Inactive', 'This account is inactive. Please contact your administrator.');
    // A session for an academy stops working as soon as the membership there is deactivated or removed
    if (context.tenantId && !context.isPlatformAdmin && !(await activeMember(context.actorId, context.tenantId))) {
        return deny(403, 'Account Inactive', 'Your access to this academy has been deactivated. Please contact your administrator.');
    }
    // Sessions started before an administrator reset the password are over. Tokens carry their issue time in milliseconds,
    // so a sign-in just after the reset works and one just before it does not (QA NEW-04/NEW-07). Tokens from before
    // this change (no issue time) are treated as issued 12 hours before they expire.
    {
        const revokedAt = await sessionsRevokedAt(context.actorId);
        if (revokedAt) {
            const issuedAt = context.sessionIssuedAt ?? (context.sessionExpiresAt ? (context.sessionExpiresAt - 12 * 3600) * 1000 : 0);
            if (issuedAt < revokedAt) return deny(401, 'Session Ended', 'Your password was reset. Please sign in again.');
        }
    }
    return null;
}

/**
 * Resolves the signed-in context and checks access. Returns the context, or a problem response to send back.
 * `permission` null = any signed-in academy member; 'platform' = platform administrators only.
 * Suspended or deactivated accounts are refused even while their session token is still valid.
 */
export async function authorize(req: NextRequest, permission: Permission | 'platform' | null): Promise<RequestContext | Response> {
    const context = resolveRequestContext(req);
    const correlationId = context?.correlationId ?? crypto.randomUUID();
    const deny = (status: number, title: string, detail: string) =>
        createProblemDetailsResponse(status, title, detail, correlationId, req.nextUrl.pathname);

    if (!context) return deny(401, 'Unauthorized', 'Sign in to continue.');
    try {
        const blocked = await checkAccountAccess(req, context);
        if (blocked) return blocked;
        if (permission === 'platform') {
            return context.isPlatformAdmin ? context : deny(403, 'Forbidden', 'Platform administrator access is required.');
        }
        if (!context.tenantId) return deny(403, 'Forbidden', 'Open an academy workspace first.');
        if (permission && !context.isPlatformAdmin && !can(context.actorRole, permission)) {
            return deny(403, 'Forbidden', `Your role (${context.actorRole}) does not allow this action.`);
        }
        // Branch and assignments of Staff and Instructors can change while they are signed in
        if ((context.actorRole === 'Staff' || context.actorRole === 'Instructor') && !context.isPlatformAdmin) {
            const member = await staffMembership(context.tenantId, context.actorId);
            context.restrictedBranchId = member?.branchId ?? null;
            context.branchId = context.restrictedBranchId ?? requestedBranch(req);
        }
        // Pages the academy owner restricted for this role (Role & Page Access); only ever lowers access
        if (!context.isPlatformAdmin) {
            const refusal = await pageAccessRefusal(context.tenantId, context.actorRole, req);
            if (refusal) return deny(403, 'Forbidden', refusal);
        }
    } catch (err) {
        console.error(`[${correlationId}] authorize failed:`, err);
        return deny(503, 'Service Unavailable', 'Unable to verify session right now. Please try again.');
    }
    return context;
}
