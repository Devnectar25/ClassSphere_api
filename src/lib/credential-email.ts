import { escapeHtml, type MailAttachment } from '@/lib/mailer';
import { brandedEmail, safeAccentColor } from '@/lib/academy-email';

export interface CredentialEmailInput {
    recipientGreeting: string;
    introText: string;
    portalBadge: string;
    academyName: string;
    tagline?: string | null;
    logoUrl?: string | null;
    primaryColor?: string | null;
    address?: string | null;
    phone?: string | null;
    portalUrl?: string | null;
    portalUrlLabel?: string;
    email: string;
    password?: string;
    showPasswordNotice?: boolean;
}

/**
 * The sign-in details email (parents and staff) in the academy's branded layout (lib/academy-email.ts): logo, name and
 * colour in the header, the details in a table, a "Sign in" button and a reminder to change a temporary password.
 */
export async function buildCredentialEmail(input: CredentialEmailInput): Promise<{ html: string; attachments: MailAttachment[] }> {
    const accent = safeAccentColor(input.primaryColor);
    const portalUrl = input.portalUrl && /^https?:\/\/[^\s"'<>]+$/i.test(input.portalUrl) ? input.portalUrl : null;
    const password = input.password
        ? `<span style="display:inline-block;padding:4px 10px;border-radius:6px;background:#F1F5F9;border:1px solid #CBD5E1;font-family:Consolas,'Courier New',monospace;font-size:14px;font-weight:700;color:#0F172A;letter-spacing:0.3px;">${escapeHtml(input.password)}</span>`
        : `<span style="color:#475569;font-style:italic;">Use your existing password</span>`;
    return brandedEmail({
        brand: { name: input.academyName, tagline: input.tagline, logoUrl: input.logoUrl, primaryColor: input.primaryColor, address: input.address, phone: input.phone },
        badge: input.portalBadge,
        preheader: `Your sign-in details for ${input.academyName}`,
        greeting: input.recipientGreeting,
        paragraphs: [input.introText],
        rows: [
            { label: 'Academy', value: input.academyName, strong: true },
            ...(portalUrl ? [{ label: input.portalUrlLabel || 'Portal URL', value: `<a href="${escapeHtml(portalUrl)}" style="color:${accent};text-decoration:none;font-weight:600;">${escapeHtml(portalUrl)}</a>`, html: true }] : []),
            { label: 'Email', value: input.email },
            { label: 'Password', value: password, html: true },
        ],
        button: portalUrl ? { label: input.portalBadge === 'Parent Portal' ? 'Sign in to the Parent Portal' : 'Sign in', url: portalUrl } : undefined,
        notice: input.showPasswordNotice ? { tone: 'warning', title: 'Security tip:', text: 'Please change this temporary password after you sign in, and do not share it with anyone.' } : undefined,
    });
}
