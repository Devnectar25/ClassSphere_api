import { NextRequest, NextResponse } from 'next/server';
import { verifyPassword } from '@/lib/auth';
import { clear, clientIp, hit, release, tooMany } from '@/lib/api/rate-limit';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { academyChoices, canSignIn, findUsers, issueSession, portalOf, type AuthUser, type Portal } from '@/lib/api/session';
import { query } from '@/lib/db/db';

const BAD_LOGIN = 'Incorrect email/mobile number or password.';
/** The "academy" value of the ClassSphere platform choice (platform team sign-ins). */
const PLATFORM = 'platform';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The academy named by the request (`tenantId`, or `academy` as an id or a workspace slug): undefined when none is named,
 * null when the name matches no academy (then no account can match either).
 */
async function requestedAcademy(body: Record<string, unknown>): Promise<string | null | undefined> {
    const raw = String(body.tenantId ?? body.academy ?? '').trim();
    if (!raw) return undefined;
    if (raw === PLATFORM) return PLATFORM;
    if (UUID.test(raw)) return raw.toLowerCase();
    if (!/^[a-z0-9-]{1,100}$/i.test(raw)) return null;
    const [org] = await query<{ tenant_id: string }>(`SELECT tenant_id FROM tenant.organizations WHERE slug = lower($1) LIMIT 1`, [raw]);
    return org?.tenant_id ?? null;
}

const opens = (user: AuthUser, tenantId: string, portal: Portal | null) =>
    user.memberships.some(m => m.tenantId === tenantId && (!portal || portalOf(m.role) === portal));

/**
 * Sign-in: email or mobile number + password → session token for the user's academy (or platform scope).
 *
 * One email can have a separate account per academy and portal (045_account_contexts), each with its own password.
 * The password is checked against each account of the identifier on its own, so password A opens only account A.
 * The academy context is settled before a session is issued:
 *   - `tenantId` / `academy` (id or slug, e.g. from the link in a credentials email) and `portal` ('staff' | 'parent')
 *     name it: only the accounts of that academy are checked, so another academy's password is refused there;
 *   - otherwise the one account whose password matches is used;
 *   - when the same password opens accounts of several academies, nothing is issued: the answer lists those academies
 *     (`chooseAcademy`) and the client signs in again with the one picked. The list is shown only after the password
 *     was proven, so it never tells a stranger where an email has accounts.
 * Unknown accounts and wrong passwords get the same answer. Traceability: TDD Section 12; PLT-004
 */
export async function POST(req: NextRequest) {
    const correlationId = crypto.randomUUID();
    const fail = (status: number, title: string, detail: string) =>
        createProblemDetailsResponse(status, title, detail, correlationId, req.nextUrl.pathname);

    try {
        const body = await req.json();
        // Identifier: an email address or a mobile number (`email` is accepted for older clients)
        const identifier = String(body.identifier ?? body.email ?? '').trim();
        const { password } = body;
        if (!identifier || !password) return fail(400, 'Validation Error', 'Email or mobile number and password are required.');
        // No real password is this long; refusing early keeps the password check cheap
        if (String(password).length > 128) return fail(401, 'Invalid Credentials', BAD_LOGIN);
        const portal: Portal | null = body.portal === 'staff' || body.portal === 'parent' ? body.portal : null;

        const EMAIL_REGEX = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)*\.[a-zA-Z]{2,}$/;
        if (identifier.includes('@')) {
            if (!EMAIL_REGEX.test(identifier)) {
                return fail(400, 'Validation Error', 'Please enter a valid email address.');
            }
        } else if (!/^\d{10}$/.test(identifier)) {
            return fail(400, 'Validation Error', 'Enter a valid 10-digit mobile number or email address.');
        }

        // The same answer for an unknown account and a wrong password, so sign-in cannot reveal who has an account
        // Slows down password guessing: a few tries per account and client, more per client overall
        const key = `login:${identifier.toLowerCase()}:${clientIp(req)}`;
        // Also per account whatever the client address, which a caller can fake with X-Forwarded-For (QA BUG-R-15)
        const accountKey = `login:acct:${identifier.toLowerCase()}`;
        const wait = Math.max(hit(key, 10, 15 * 60 * 1000), hit(`login:ip:${clientIp(req)}`, 60, 15 * 60 * 1000), hit(accountKey, 30, 15 * 60 * 1000));
        if (wait) return tooMany(wait, correlationId, req.nextUrl.pathname);

        const requested = await requestedAcademy(body);
        // Only the named academy's accounts (the platform team may open any academy), else every account of the identifier
        const candidates = (await findUsers(identifier))
            .filter(u => requested === undefined
                || (requested === PLATFORM ? u.isPlatformAdmin : requested !== null && (opens(u, requested, portal) || u.isPlatformAdmin)));
        // Each account is checked with its own password hash
        const matched = candidates.filter(u => verifyPassword(String(password), u.passwordHash));
        if (matched.length === 0) return fail(401, 'Invalid Credentials', BAD_LOGIN);
        clear(key);
        clear(accountKey);
        // The per-address limit counts failed sign-ins only: a school whose staff share one internet address is not locked
        // out by its own successful sign-ins (QA NEW-C4). Guessing from one address is still capped at 60 failures per 15 min.
        release(`login:ip:${clientIp(req)}`);

        // Accounts that can open something come first; an inactive or suspended one only explains itself when it is alone
        const usable = matched.filter(canSignIn);
        const pool = usable.length > 0 ? usable : matched;

        if (pool.length > 1) {
            // The same password opens accounts of several academies: ask which one (never pick for the person)
            const academies = pool.flatMap(academyChoices);
            if (pool.some(u => u.isPlatformAdmin)) academies.unshift({ tenantId: PLATFORM, tenantName: 'ClassSphere platform', academyType: '', role: 'PlatformAdmin', portal: 'staff' });
            return NextResponse.json({
                success: true,
                data: { chooseAcademy: true, message: 'This email signs in to more than one academy. Choose the academy to open.', academies },
                correlationId,
            });
        }

        const user = pool[0];
        if (!user.isActive) {
            return fail(403, 'Account Inactive', 'This account is inactive. Please contact your administrator.');
        }
        if (user.isSuspended) {
            return fail(403, 'Account Suspended', 'Your account has been suspended. Please contact ClassSphere support.');
        }

        // Check if the user has memberships that are suspended, rejected, or pending
        const activeMemberships = user.memberships.filter(m => m.orgStatus === 'active' || !m.orgStatus);
        const suspendedMembership = user.memberships.find(m => m.orgStatus === 'suspended' || m.verificationStatus === 'suspended');
        const rejectedMembership = user.memberships.find(m => m.verificationStatus === 'rejected');
        const pendingMembership = user.memberships.find(m => m.verificationStatus === 'pending');

        if (!user.isPlatformAdmin && activeMemberships.length === 0) {
            if (suspendedMembership) {
                return fail(403, 'Account Suspended', `Your academy "${suspendedMembership.tenantName}" has been suspended. Please contact ClassSphere support.`);
            }
            if (rejectedMembership) {
                return fail(403, 'Academy Rejected', `Your academy "${rejectedMembership.tenantName}" application was rejected: ${rejectedMembership.rejectionReason || 'Please contact support.'}`);
            }
            if (pendingMembership) {
                return fail(403, 'Academy Pending', `Your academy "${pendingMembership.tenantName}" is currently pending verification review.`);
            }
            return fail(403, 'No Academy Access', 'This account is not linked to an active academy.');
        }

        // Academy to open: the named one when this account opens it (platform team: any academy), else the first active
        // membership, else the platform scope for its team
        const target = requested && requested !== PLATFORM && (opens(user, requested, null) || user.isPlatformAdmin)
            ? requested
            : user.isPlatformAdmin ? null : activeMemberships[0]?.tenantId ?? null;
        const session = await issueSession(user, target, portal);
        if (!session) return fail(403, 'No Academy Access', 'This account is not linked to an active academy.');

        return NextResponse.json({ success: true, data: session, correlationId });
    } catch (err) {
        if (err instanceof SyntaxError) return fail(400, 'Malformed Request', 'Request payload must be valid JSON.');
        console.error(`[${correlationId}]`, err);
        return fail(500, 'Internal Server Error', 'An unexpected error occurred.');
    }
}
