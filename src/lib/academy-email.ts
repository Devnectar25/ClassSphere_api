import { query } from '@/lib/db/db';
import { escapeHtml, type MailAttachment } from '@/lib/mailer';

/**
 * One branded layout for every email the academy sends (sign-in details, invoices, fee reminders, password-reset codes):
 * the academy's logo, name and tagline in the header, its colour as the accent, its address and phone in the footer.
 * Inline styles and tables only: mail apps ignore <style> blocks and most CSS layout.
 *
 * Logos are saved as data URLs (PUT /tenants). They are sent as an inline (cid:) attachment, which Gmail and Outlook show
 * without "load images". Gmail never shows SVG images, so an SVG logo is converted to PNG when the image library is
 * available; otherwise the academy's initials are shown.
 */
export interface AcademyBrand {
    name: string;
    slug?: string | null;
    logoUrl?: string | null;
    primaryColor?: string | null;
    tagline?: string | null;
    address?: string | null;
    phone?: string | null;
    email?: string | null;
}

export const CLASSSPHERE_BRAND: AcademyBrand = { name: 'ClassSphere', tagline: 'Academy management' };

/** The academy's name and branding, for an email header and footer; null when the academy does not exist. */
export async function academyBrand(tenantId: string): Promise<AcademyBrand | null> {
    const [o] = await query<{ name: string; slug: string; logo_url: string | null; primary_color: string | null; tagline: string | null;
        address: string | null; phone: string | null; email: string | null }>(
        `SELECT o.name, o.slug, o.branding->>'logoUrl' AS logo_url, o.branding->>'primaryColor' AS primary_color,
                o.branding->>'tagline' AS tagline,
                COALESCE(NULLIF(o.branding->>'academyAddress', ''), o.settings->>'address') AS address,
                COALESCE(NULLIF(o.branding->>'academyPhone', ''), o.settings->>'phone') AS phone,
                o.settings->>'email' AS email
         FROM tenant.organizations o WHERE o.tenant_id = $1`, [tenantId]);
    if (!o) return null;
    return { name: o.name, slug: o.slug, logoUrl: o.logo_url, primaryColor: o.primary_color, tagline: o.tagline,
        address: o.address, phone: o.phone, email: o.email };
}

const DEFAULT_ACCENT = '#4F46E5';

export function safeAccentColor(color: string | null | undefined): string {
    const trimmed = (color ?? '').trim();
    return /^#[0-9a-fA-F]{6}$/.test(trimmed) ? trimmed : DEFAULT_ACCENT;
}

/** A light tint of the accent (badge and highlight backgrounds): the colour mixed 90% with white. */
function tint(hex: string, keep = 0.1) {
    const n = parseInt(hex.slice(1), 16);
    const mix = (c: number) => Math.round(c * keep + 255 * (1 - keep)).toString(16).padStart(2, '0');
    return `#${mix(n >> 16)}${mix((n >> 8) & 255)}${mix(n & 255)}`;
}

export function academyInitials(name: string): string {
    const words = name.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) return 'CS';
    if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
    return `${words[0][0] ?? ''}${words[1][0] ?? ''}`.toUpperCase();
}

/** SVG → PNG for Gmail; null when the image library cannot be loaded or the SVG cannot be drawn. */
async function svgToPng(svg: Buffer): Promise<Buffer | null> {
    try {
        const sharp = (await import('sharp')).default;
        return await sharp(svg, { density: 300 }).resize({ height: 128, withoutEnlargement: false }).png().toBuffer();
    } catch {
        return null;
    }
}

/** The logo as an inline attachment (data URL) or a plain link (http URL); null when there is no usable logo. */
export async function resolveLogo(logoUrl: string | null | undefined): Promise<{ imgSrc: string | null; attachments: MailAttachment[] }> {
    const raw = (logoUrl ?? '').trim();
    if (!raw) return { imgSrc: null, attachments: [] };
    const dataMatch = /^data:(image\/[a-zA-Z0-9+.-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(raw);
    if (dataMatch) {
        let mime = dataMatch[1].toLowerCase();
        let content: Buffer = Buffer.from(dataMatch[2].replace(/\s+/g, ''), 'base64');
        if (mime.includes('svg')) {
            const png = await svgToPng(content);
            if (!png) return { imgSrc: null, attachments: [] };
            content = png;
            mime = 'image/png';
        }
        const ext = mime.includes('png') ? 'png' : mime.includes('webp') ? 'webp' : mime.includes('gif') ? 'gif' : 'jpg';
        const cid = 'academy-logo';
        return { imgSrc: `cid:${cid}`, attachments: [{ filename: `academy-logo.${ext}`, content, contentType: mime, cid, contentDisposition: 'inline' }] };
    }
    if (/^https?:\/\/[^\s"'<>]+$/i.test(raw)) return { imgSrc: raw, attachments: [] };
    return { imgSrc: null, attachments: [] };
}

/** "₹1,500.00"-style amount with the academy's currency code, e.g. "INR 1,500.00". */
export function emailMoney(amount: number | string, currency: string) {
    const n = Number(amount) || 0;
    return `${n < 0 ? '− ' : ''}${currency} ${Math.abs(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** "5 Jan 2027" from a YYYY-MM-DD date; anything else is returned as it is. */
export function emailDate(value: string | null | undefined) {
    if (!value) return '';
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
    if (!m) return value;
    return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

export type NoticeTone = 'info' | 'warning' | 'danger' | 'success';
const TONES: Record<NoticeTone, { bg: string; border: string; color: string }> = {
    info: { bg: '#EFF6FF', border: '#BFDBFE', color: '#1E40AF' },
    warning: { bg: '#FFFBEB', border: '#FDE68A', color: '#92400E' },
    danger: { bg: '#FEF2F2', border: '#FECACA', color: '#991B1B' },
    success: { bg: '#F0FDF4', border: '#BBF7D0', color: '#166534' },
};

/** Every value is plain text (escaped here) unless the field says html; html must be built from escapeHtml'd values. */
export interface BrandedEmail {
    brand: AcademyBrand;
    /** Small label at the top right, e.g. "Parent Portal", "Invoice". */
    badge?: string;
    preheader?: string;
    greeting?: string;
    paragraphs?: string[];
    /** A large highlighted value, e.g. the amount due or a 6-digit code. */
    highlight?: { label: string; value: string; caption?: string; monospace?: boolean };
    /** Two-column details table. `strong` makes the value bold; `html` passes an already-escaped value. */
    rows?: Array<{ label: string; value: string; html?: boolean; strong?: boolean }>;
    /** Itemised lines with a total section (invoices). */
    items?: { heading: string; amountHeading: string; lines: Array<{ label: string; amount: string }>; totals: Array<{ label: string; amount: string; strong?: boolean }> };
    button?: { label: string; url: string };
    /** A plain link shown under the button, for mail apps that hide buttons. */
    showButtonLink?: boolean;
    notice?: { tone: NoticeTone; title?: string; text: string };
    closing?: string[];
}

export async function brandedEmail(input: BrandedEmail): Promise<{ html: string; attachments: MailAttachment[] }> {
    const b = input.brand;
    const accent = safeAccentColor(b.primaryColor);
    const soft = tint(accent);
    const { imgSrc, attachments } = await resolveLogo(b.logoUrl);
    const org = escapeHtml(b.name);
    const tagline = b.tagline?.trim() ? escapeHtml(b.tagline.trim()) : '';
    const buttonUrl = input.button && /^https?:\/\/[^\s"'<>]+$/i.test(input.button.url) ? input.button.url : null;

    const logo = imgSrc
        ? `<img src="${escapeHtml(imgSrc)}" alt="${org}" height="56" style="display:block;height:56px;width:auto;max-width:160px;border:0;outline:none;" />`
        : `<div style="width:52px;height:52px;border-radius:12px;background:${accent};color:#FFFFFF;font-size:19px;font-weight:700;line-height:52px;text-align:center;letter-spacing:0.5px;">${escapeHtml(academyInitials(b.name))}</div>`;

    const cell = 'padding:11px 14px;border-bottom:1px solid #E2E8F0;font-size:14px;line-height:1.45;vertical-align:top;';
    const rows = input.rows?.length
        ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:separate;border-spacing:0;border:1px solid #E2E8F0;border-radius:10px;overflow:hidden;margin:0 0 20px;">${
            input.rows.map((r, i) => {
                const last = i === input.rows!.length - 1 ? 'border-bottom:none;' : '';
                const value = r.html ? r.value : escapeHtml(r.value);
                return `<tr><td style="${cell}${last}width:140px;color:#64748B;font-weight:600;background:#F8FAFC;">${escapeHtml(r.label)}</td>`
                    + `<td style="${cell}${last}color:#0F172A;background:#FFFFFF;word-break:break-word;${r.strong ? 'font-weight:700;' : ''}">${value}</td></tr>`;
            }).join('')}</table>`
        : '';

    const items = input.items
        ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;margin:0 0 20px;font-size:14px;">
            <tr>
              <td style="padding:9px 12px;background:${soft};color:${accent};font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.4px;border-radius:8px 0 0 8px;">${escapeHtml(input.items.heading)}</td>
              <td align="right" style="padding:9px 12px;background:${soft};color:${accent};font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.4px;border-radius:0 8px 8px 0;white-space:nowrap;">${escapeHtml(input.items.amountHeading)}</td>
            </tr>
            ${input.items.lines.map(l => `<tr><td style="padding:10px 12px;border-bottom:1px solid #E2E8F0;color:#0F172A;">${escapeHtml(l.label)}</td><td align="right" style="padding:10px 12px;border-bottom:1px solid #E2E8F0;color:#0F172A;white-space:nowrap;">${escapeHtml(l.amount)}</td></tr>`).join('')}
            ${input.items.totals.map(t => `<tr><td align="right" style="padding:8px 12px;color:${t.strong ? '#0F172A' : '#64748B'};${t.strong ? 'font-weight:700;font-size:15px;' : ''}">${escapeHtml(t.label)}</td><td align="right" style="padding:8px 12px;white-space:nowrap;color:#0F172A;${t.strong ? 'font-weight:700;font-size:15px;' : ''}">${escapeHtml(t.amount)}</td></tr>`).join('')}
          </table>`
        : '';

    const h = input.highlight;
    const highlight = h
        ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:0 0 20px;"><tr><td align="center" style="padding:18px 16px;background:${soft};border:1px solid ${tint(accent, 0.25)};border-radius:12px;">
             <div style="font-size:12px;font-weight:700;color:#64748B;text-transform:uppercase;letter-spacing:0.6px;">${escapeHtml(h.label)}</div>
             <div style="margin-top:6px;font-size:${h.monospace ? '30px' : '26px'};font-weight:800;color:${accent};${h.monospace ? "font-family:Consolas,'Courier New',monospace;letter-spacing:6px;" : ''}">${escapeHtml(h.value)}</div>
             ${h.caption ? `<div style="margin-top:6px;font-size:12.5px;color:#64748B;">${escapeHtml(h.caption)}</div>` : ''}
           </td></tr></table>`
        : '';

    const button = buttonUrl
        ? `<div style="margin:4px 0 20px;text-align:center;">
             <a href="${escapeHtml(buttonUrl)}" style="display:inline-block;padding:12px 28px;background-color:${accent};color:#FFFFFF;font-size:14px;font-weight:600;text-decoration:none;border-radius:8px;">${escapeHtml(input.button!.label)} &rarr;</a>
             ${input.showButtonLink ? `<div style="margin-top:10px;font-size:12px;color:#94A3B8;word-break:break-all;">or open <a href="${escapeHtml(buttonUrl)}" style="color:${accent};">${escapeHtml(buttonUrl)}</a></div>` : ''}
           </div>`
        : '';

    const tone = input.notice ? TONES[input.notice.tone] : null;
    const notice = input.notice && tone
        ? `<div style="margin:0 0 20px;padding:11px 14px;border-radius:8px;background-color:${tone.bg};border:1px solid ${tone.border};font-size:13px;line-height:1.55;color:${tone.color};">${input.notice.title ? `<strong>${escapeHtml(input.notice.title)}</strong> ` : ''}${escapeHtml(input.notice.text)}</div>`
        : '';

    const para = (t: string) => `<p style="margin:0 0 14px;font-size:14px;line-height:1.6;color:#475569;">${escapeHtml(t)}</p>`;
    const contact = [b.address, b.phone, b.email].filter((x): x is string => Boolean(x && x.trim())).map(x => escapeHtml(x.trim()));

    const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1.0" /><meta name="color-scheme" content="light" /><title>${org}</title></head>
<body style="margin:0;padding:0;background-color:#F1F5F9;font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0F172A;">
  ${input.preheader ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${escapeHtml(input.preheader)}</div>` : ''}
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#F1F5F9;padding:28px 12px;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:580px;background-color:#FFFFFF;border-radius:14px;border:1px solid #E2E8F0;overflow:hidden;">
        <tr><td style="height:5px;background-color:${accent};font-size:0;line-height:0;">&nbsp;</td></tr>
        <tr><td style="padding:22px 26px 18px;border-bottom:1px solid #E2E8F0;">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>
            <td valign="middle" style="padding-right:14px;width:1%;white-space:nowrap;">${logo}</td>
            <td valign="middle">
              <div style="font-size:18px;font-weight:700;color:#0F172A;line-height:1.25;">${org}</div>
              ${tagline ? `<div style="font-size:12px;color:#64748B;margin-top:3px;line-height:1.3;">${tagline}</div>` : ''}
            </td>
            ${input.badge ? `<td align="right" valign="middle"><span style="display:inline-block;padding:4px 10px;border-radius:999px;background-color:${soft};color:${accent};font-size:11px;font-weight:700;white-space:nowrap;">${escapeHtml(input.badge)}</span></td>` : ''}
          </tr></table>
        </td></tr>
        <tr><td style="padding:24px 26px 8px;">
          ${input.greeting ? `<p style="margin:0 0 12px;font-size:15px;font-weight:600;color:#0F172A;">${escapeHtml(input.greeting)}</p>` : ''}
          ${(input.paragraphs ?? []).map(para).join('')}
          ${highlight}${rows}${items}${button}${notice}
          ${input.closing?.length ? `<p style="margin:0 0 18px;font-size:14px;line-height:1.6;color:#475569;">${input.closing.map(escapeHtml).join('<br />')}</p>` : ''}
        </td></tr>
        <tr><td style="padding:14px 26px;background-color:#F8FAFC;border-top:1px solid #E2E8F0;text-align:center;font-size:12px;line-height:1.6;color:#94A3B8;">
          ${contact.length ? `<div style="color:#64748B;">${contact.join(' &middot; ')}</div>` : ''}
          <div>Sent by ${org}${b.name === 'ClassSphere' ? '' : ' via <strong style="color:#64748B;">ClassSphere</strong>'}. This is an automated email.</div>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
    return { html, attachments };
}
