import { NextRequest } from 'next/server';
import { query } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { requireStudentInScope } from '@/lib/api/scope';
import { academySignInUrl, isEmailConfigured, sendMail } from '@/lib/mailer';
import { buildCredentialEmail } from '@/lib/credential-email';

/**
 * Emails a parent their portal sign-in details (POST /guardians/send-credentials).
 * Only to the email of a guardian of the signed-in academy, so this cannot relay mail to arbitrary addresses.
 * Needs SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS and SMTP_FROM in the backend .env; without them it answers
 * 503 and the UI keeps its Copy message option.
 * Without a password the email tells the parent to use their existing one; `reset: true` words it as a password reset.
 */
export async function POST(req: NextRequest) {
    const context = await authorize(req, 'guardians.write');
    if (context instanceof Response) return context;
    try {
        const body = await req.json();
        const to = String(body.to ?? '').trim().toLowerCase();
        const password = typeof body.password === 'string' ? body.password : '';
        const portalUrl = String(body.portalUrl ?? '').trim();
        const isReset = body.reset === true && Boolean(password);
        if (!to) return problem(context, req, 400, 'Validation Error', 'Recipient email is required.');
        if (portalUrl && !/^https?:\/\/[^\s]+$/i.test(portalUrl)) {
            return problem(context, req, 400, 'Validation Error', 'Portal URL must be an http(s) address.');
        }

        const [guardian] = await query<{
            guardian_id: string;
            first_name: string;
            last_name: string;
            org_name: string;
            slug: string;
            logo_url: string | null;
            primary_color: string | null;
            tagline: string | null;
            address: string | null;
            phone: string | null;
        }>(
            `SELECT g.guardian_id, g.first_name, g.last_name, o.name AS org_name, o.slug,
                    o.branding->>'logoUrl' AS logo_url,
                    o.branding->>'primaryColor' AS primary_color,
                    o.branding->>'tagline' AS tagline,
                    COALESCE(NULLIF(o.branding->>'academyAddress', ''), o.settings->>'address') AS address,
                    COALESCE(NULLIF(o.branding->>'academyPhone', ''), o.settings->>'phone') AS phone
             FROM academics.guardians g JOIN tenant.organizations o ON o.tenant_id = g.tenant_id
             WHERE g.tenant_id = $1 AND lower(g.email) = $2 LIMIT 1`,
            [context.tenantId, to]);
        const notFound = () => problem(context, req, 404, 'Not Found', 'No guardian with this email exists in your academy.');
        if (!guardian) return notFound();
        // Branch-restricted users (and Staff limited to batches) reach only parents of students they can see
        const children = await query<{ student_id: string }>(
            `SELECT student_id FROM academics.student_guardian_links WHERE tenant_id = $1 AND guardian_id = $2`,
            [context.tenantId, guardian.guardian_id]);
        const reachable = async (studentId: string) => requireStudentInScope(context, studentId).then(() => true, () => false);
        const results = await Promise.all(children.map(c => reachable(c.student_id)));
        const limited = Boolean(context.restrictedBranchId) || context.actorRole === 'Staff' || context.actorRole === 'Instructor';
        if (limited && !results.some(Boolean)) return notFound();

        if (!isEmailConfigured()) {
            return problem(context, req, 503, 'Email Not Configured',
                'Sending email is not set up for this server yet. Use "Copy message" instead.');
        }

        const name = `${guardian.first_name} ${guardian.last_name}`.trim();
        const signInUrl = portalUrl ? academySignInUrl(portalUrl, guardian.slug) : '';
        const introText = isReset
            ? `Your ${guardian.org_name} Parent Portal password has been reset. Your old password no longer works.`
            : `Your ${guardian.org_name} Parent Portal account is active.`;
        const { html, attachments } = await buildCredentialEmail({
            recipientGreeting: `Dear ${name},`,
            introText,
            portalBadge: 'Parent Portal',
            academyName: guardian.org_name,
            tagline: guardian.tagline,
            logoUrl: guardian.logo_url,
            primaryColor: guardian.primary_color,
            address: guardian.address,
            phone: guardian.phone,
            portalUrl: signInUrl || null,
            portalUrlLabel: 'Portal URL',
            email: to,
            password: password || undefined,
            showPasswordNotice: Boolean(password),
        });
        await sendMail({
            to,
            subject: isReset ? `Your new ${guardian.org_name} Parent Portal password` : `Your ${guardian.org_name} Parent Portal login`,
            text: [
                `Dear ${name},`,
                '',
                introText,
                '',
                `Academy    : ${guardian.org_name}`,
                ...(signInUrl ? [`Portal URL : ${signInUrl}`] : []),
                `Email      : ${to}`,
                `Password   : ${password || 'use your existing password'}`,
                ...(password ? ['', 'Please change this password after you sign in.'] : []),
            ].join('\n'),
            html,
            attachments,
        });
        return ok(context, { sent: true });
    } catch (err) {
        return fail(err, context, req);
    }
}
