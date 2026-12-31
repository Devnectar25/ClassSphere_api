import { NextRequest } from 'next/server';
import { query } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { academySignInUrl, isEmailConfigured, sendMail } from '@/lib/mailer';
import { buildCredentialEmail } from '@/lib/credential-email';

const ROLE_NAMES: Record<string, string> = {
    TenantAdmin: 'Academy Admin', BranchManager: 'Branch Manager', Finance: 'Finance', Instructor: 'Instructor', Staff: 'Staff',
};

/**
 * Emails a staff member their sign-in details through the server's SMTP settings (POST /staff/send-credentials).
 * The recipient is always the member's own sign-in email, looked up from membershipId, so this cannot relay mail to
 * other addresses. Same scope as resetting a password: branch managers reach only their own branch's staff, and only an
 * academy administrator emails another administrator. Without SMTP settings it answers 503 and the UI keeps Copy.
 * `password` is the one just shown to the administrator (it is not stored); `reset: true` words it as a password reset.
 */
export async function POST(req: NextRequest) {
    const context = await authorize(req, 'staff.write');
    if (context instanceof Response) return context;
    try {
        const body = await req.json();
        const membershipId = String(body.membershipId ?? '').trim();
        const password = typeof body.password === 'string' ? body.password : '';
        const loginUrl = String(body.loginUrl ?? '').trim();
        const isReset = body.reset === true;
        if (!membershipId) return problem(context, req, 400, 'Validation Error', 'membershipId is required.');
        if (!password) return problem(context, req, 400, 'Validation Error', 'The password to send is required.');
        if (password.length > 128 || /[\r\n]/.test(password)) return problem(context, req, 400, 'Validation Error', 'The password is not valid.');
        if (loginUrl && !/^https?:\/\/[^\s]+$/i.test(loginUrl)) {
            return problem(context, req, 400, 'Validation Error', 'Sign-in page must be an http(s) address.');
        }

        const [member] = await query<{
            role: string;
            email: string;
            full_name: string;
            branch_id: string | null;
            org_name: string;
            slug: string;
            logo_url: string | null;
            primary_color: string | null;
            tagline: string | null;
            address: string | null;
            phone: string | null;
        }>(
            `SELECT m.role, u.email, u.full_name, m.branch_id, o.name AS org_name, o.slug,
                    o.branding->>'logoUrl' AS logo_url,
                    o.branding->>'primaryColor' AS primary_color,
                    o.branding->>'tagline' AS tagline,
                    COALESCE(NULLIF(o.branding->>'academyAddress', ''), o.settings->>'address') AS address,
                    COALESCE(NULLIF(o.branding->>'academyPhone', ''), o.settings->>'phone') AS phone
             FROM tenant.memberships m
             JOIN identity_app.users u ON u.user_id = m.user_id
             JOIN tenant.organizations o ON o.tenant_id = m.tenant_id
             WHERE m.membership_id::text = $1 AND m.tenant_id = $2`,
            [membershipId, context.tenantId]);
        const notFound = () => problem(context, req, 404, 'Not Found', 'Staff member not found.');
        if (!member || member.role === 'Guardian') return notFound();
        if (context.restrictedBranchId && member.branch_id !== context.restrictedBranchId) return notFound();
        if (member.role === 'TenantAdmin' && context.actorRole !== 'TenantAdmin' && !context.isPlatformAdmin) {
            return problem(context, req, 403, 'Forbidden', 'Only an academy administrator can email another administrator\'s sign-in details.');
        }
        if (!member.email) return problem(context, req, 400, 'Validation Error', 'This staff member has no sign-in email.');

        if (!isEmailConfigured()) {
            return problem(context, req, 503, 'Email Not Configured',
                'Sending email is not set up for this server yet. Use "Copy credentials" instead.');
        }

        const roleName = typeof body.roleName === 'string' && body.roleName.trim() && body.roleName.length <= 40
            ? body.roleName.trim().replace(/[\r\n]+/g, ' ')
            : ROLE_NAMES[member.role] ?? member.role;
        const signInUrl = loginUrl ? academySignInUrl(loginUrl, member.slug) : '';
        const introText = isReset
            ? `Your ${member.org_name} ${roleName} password has been reset. Your old password no longer works.`
            : `Your ${member.org_name} ${roleName} account is ready.`;
        const { html, attachments } = await buildCredentialEmail({
            recipientGreeting: `Hi ${member.full_name},`,
            introText,
            portalBadge: roleName,
            academyName: member.org_name,
            tagline: member.tagline,
            logoUrl: member.logo_url,
            primaryColor: member.primary_color,
            address: member.address,
            phone: member.phone,
            portalUrl: signInUrl || null,
            portalUrlLabel: 'Sign-in Page',
            email: member.email,
            password,
            showPasswordNotice: true,
        });
        await sendMail({
            to: member.email,
            subject: isReset ? `Your new ${member.org_name} password` : `Your ${member.org_name} ${roleName} sign-in details`,
            text: [
                `Hi ${member.full_name},`,
                '',
                introText,
                '',
                `Academy      : ${member.org_name}`,
                ...(signInUrl ? [`Sign-in page : ${signInUrl}`] : []),
                `Email        : ${member.email}`,
                `Password     : ${password}`,
                '',
                'Please change this password after you sign in.',
            ].join('\n'),
            html,
            attachments,
        });
        return ok(context, { sent: true, to: member.email });
    } catch (err) {
        return fail(err, context, req);
    }
}
