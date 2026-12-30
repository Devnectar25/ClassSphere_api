import { escapeHtml, type MailAttachment } from '@/lib/mailer';

export interface CredentialEmailInput {
    recipientGreeting: string;
    introText: string;
    portalBadge: string;
    academyName: string;
    tagline?: string | null;
    logoUrl?: string | null;
    primaryColor?: string | null;
    portalUrl?: string | null;
    portalUrlLabel?: string;
    email: string;
    password?: string;
    showPasswordNotice?: boolean;
}

const DEFAULT_ACCENT = '#4F46E5';

function safeAccentColor(color: string | null | undefined): string {
    const trimmed = (color ?? '').trim();
    return /^#[0-9a-fA-F]{6}$/.test(trimmed) ? trimmed : DEFAULT_ACCENT;
}

function academyInitials(name: string): string {
    const words = name.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) return 'CS';
    if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
    return `${words[0][0] ?? ''}${words[1][0] ?? ''}`.toUpperCase();
}

function resolveLogo(logoUrl: string | null | undefined): { imgSrc: string | null; attachments: MailAttachment[] } {
    const raw = (logoUrl ?? '').trim();
    if (!raw) return { imgSrc: null, attachments: [] };

    // Convert base64 data URI into an inline CID attachment so Gmail / Outlook render it reliably.
    const dataMatch = /^data:(image\/[a-zA-Z0-9+.-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(raw);
    if (dataMatch) {
        const mime = dataMatch[1].toLowerCase();
        const ext = mime.includes('svg') ? 'svg'
            : mime.includes('png') ? 'png'
                : mime.includes('webp') ? 'webp'
                    : mime.includes('gif') ? 'gif'
                        : 'jpg';
        const cid = 'academy-logo';
        return {
            imgSrc: `cid:${cid}`,
            attachments: [{
                filename: `academy-logo.${ext}`,
                content: Buffer.from(dataMatch[2].replace(/\s+/g, ''), 'base64'),
                contentType: mime,
                cid,
                contentDisposition: 'inline',
            }],
        };
    }

    if (/^https?:\/\/[^\s]+$/i.test(raw)) {
        return { imgSrc: raw, attachments: [] };
    }

    return { imgSrc: null, attachments: [] };
}

/**
 * Builds a formatted, inline-styled HTML credential email (with optional inline CID academy logo)
 * suitable for Gmail, Outlook, and mobile mail clients.
 */
export function buildCredentialEmail(input: CredentialEmailInput): { html: string; attachments: MailAttachment[] } {
    const accent = safeAccentColor(input.primaryColor);
    const { imgSrc, attachments } = resolveLogo(input.logoUrl);
    const safeOrg = escapeHtml(input.academyName);
    const safeBadge = escapeHtml(input.portalBadge);
    const safeTagline = input.tagline?.trim() ? escapeHtml(input.tagline.trim()) : '';
    const safePortalUrl = input.portalUrl && /^https?:\/\/[^\s]+$/i.test(input.portalUrl) ? input.portalUrl : null;
    const urlLabel = escapeHtml(input.portalUrlLabel || 'Portal URL');

    const logoBlock = imgSrc
        ? `<img src="${escapeHtml(imgSrc)}" alt="${safeOrg} logo" style="display:block;height:64px;width:auto;max-width:140px;max-height:64px;object-fit:contain;" />`
        : `<div style="width:52px;height:52px;border-radius:10px;background:${accent};color:#FFFFFF;font-size:18px;font-weight:700;line-height:52px;text-align:center;letter-spacing:0.5px;">${escapeHtml(academyInitials(input.academyName))}</div>`;

    const rowStyle = 'padding:11px 14px;border-bottom:1px solid #E2E8F0;font-size:14px;line-height:1.45;vertical-align:middle;';
    const labelStyle = `${rowStyle}width:130px;color:#64748B;font-weight:600;background:#F8FAFC;`;
    const valueStyle = `${rowStyle}color:#0F172A;background:#FFFFFF;word-break:break-word;`;

    const passwordHtml = input.password
        ? `<span style="display:inline-block;padding:4px 10px;border-radius:6px;background:#F1F5F9;border:1px solid #CBD5E1;font-family:Consolas,'Courier New',monospace;font-size:14px;font-weight:700;color:#0F172A;letter-spacing:0.3px;">${escapeHtml(input.password)}</span>`
        : `<span style="color:#475569;font-style:italic;">Use your existing password</span>`;

    const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1.0" /></head>
<body style="margin:0;padding:0;background-color:#F1F5F9;font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0F172A;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#F1F5F9;padding:28px 14px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background-color:#FFFFFF;border-radius:14px;border:1px solid #E2E8F0;overflow:hidden;box-shadow:0 4px 14px rgba(15,23,42,0.06);">
          <tr>
            <td style="height:5px;background-color:${accent};font-size:0;line-height:0;">&nbsp;</td>
          </tr>
          <tr>
            <td style="padding:22px 26px 18px;border-bottom:1px solid #E2E8F0;background-color:#FFFFFF;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                <tr>
                  <td valign="middle" style="padding-right:14px;width:1%;white-space:nowrap;">${logoBlock}</td>
                  <td valign="middle">
                    <div style="font-size:18px;font-weight:700;color:#0F172A;line-height:1.25;">${safeOrg}</div>
                    ${safeTagline ? `<div style="font-size:12px;color:#64748B;margin-top:3px;line-height:1.3;">${safeTagline}</div>` : ''}
                  </td>
                  <td align="right" valign="middle">
                    <span style="display:inline-block;padding:4px 10px;border-radius:999px;background-color:#EEF2FF;color:${accent};font-size:11px;font-weight:700;white-space:nowrap;">${safeBadge}</span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:24px 26px;">
              <p style="margin:0 0 10px;font-size:15px;font-weight:600;color:#0F172A;">${escapeHtml(input.recipientGreeting)}</p>
              <p style="margin:0 0 20px;font-size:14px;line-height:1.6;color:#475569;">${escapeHtml(input.introText)}</p>

              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:separate;border-spacing:0;border:1px solid #E2E8F0;border-radius:10px;overflow:hidden;">
                <tr>
                  <td style="${labelStyle}">Academy</td>
                  <td style="${valueStyle}font-weight:600;">${safeOrg}</td>
                </tr>
                ${safePortalUrl ? `<tr>
                  <td style="${labelStyle}">${urlLabel}</td>
                  <td style="${valueStyle}"><a href="${escapeHtml(safePortalUrl)}" style="color:${accent};text-decoration:none;font-weight:600;">${escapeHtml(safePortalUrl)}</a></td>
                </tr>` : ''}
                <tr>
                  <td style="${labelStyle}">Email</td>
                  <td style="${valueStyle}">${escapeHtml(input.email)}</td>
                </tr>
                <tr>
                  <td style="${labelStyle}border-bottom:none;">Password</td>
                  <td style="${valueStyle}border-bottom:none;">${passwordHtml}</td>
                </tr>
              </table>

              ${safePortalUrl ? `<div style="margin-top:22px;text-align:center;">
                <a href="${escapeHtml(safePortalUrl)}" style="display:inline-block;padding:12px 26px;background-color:${accent};color:#FFFFFF;font-size:14px;font-weight:600;text-decoration:none;border-radius:8px;">Sign in to Portal &rarr;</a>
              </div>` : ''}

              ${input.showPasswordNotice ? `<div style="margin-top:20px;padding:11px 14px;border-radius:8px;background-color:#FFFBEB;border:1px solid #FDE68A;font-size:12.5px;line-height:1.5;color:#92400E;">
                <strong>Security tip:</strong> Please change this temporary password after you sign in.
              </div>` : ''}
            </td>
          </tr>
          <tr>
            <td style="padding:14px 26px;background-color:#F8FAFC;border-top:1px solid #E2E8F0;text-align:center;font-size:12px;color:#94A3B8;">
              Sent by ${safeOrg} via <strong style="color:#64748B;">ClassSphere</strong>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

    return { html, attachments };
}
