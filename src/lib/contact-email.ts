import { escapeHtml } from '@/lib/mailer';

/** Builds the Contact Us email sent to the sales inbox (POST /contact). */

/** "18 Dec 2026, 3:40 pm IST" */
export function receivedAt() {
    const s = new Intl.DateTimeFormat('en-IN', {
        timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true,
    }).format(new Date());
    return `${s.replace(/\b(AM|PM)\b/, m => m.toLowerCase())} IST`;
}

/** The sales-inbox email: heading, one line, then a two-column table (inline styles: mail apps ignore <style>). */
export function contactHtml(rows: Array<[string, string]>, email: string) {
    const cell = 'padding:12px 14px;border-bottom:1px solid #E5E7EB;font-size:14px;vertical-align:top;';
    const body = rows.map(([label, value]) => {
        let shown = escapeHtml(value);
        if (label === 'Email') shown = `<a href="mailto:${escapeHtml(email)}" style="color:#1D6FB8;">${shown}</a>`;
        if (label === 'Message') shown = `<div style="white-space:pre-wrap;line-height:1.55;">${shown}</div>`;
        return `<tr><td style="${cell}width:150px;background:#F8FAFC;color:#64748B;font-weight:600;">${escapeHtml(label)}</td>`
            + `<td style="${cell}color:#0F172A;">${shown}</td></tr>`;
    }).join('');
    return `<!DOCTYPE html><html><body style="margin:0;padding:16px;font-family:Segoe UI,Arial,sans-serif;background:#FFFFFF;">
<div style="max-width:640px;">
<h2 style="margin:0 0 6px;font-size:20px;color:#1D6FB8;font-weight:700;">New contact message</h2>
<p style="margin:0 0 16px;font-size:14px;color:#475569;">Someone filled in the Contact Us form on the ClassSphere website.</p>
<table role="presentation" cellspacing="0" cellpadding="0" style="width:100%;border-collapse:collapse;border:1px solid #E5E7EB;">${body}</table>
<p style="margin:14px 0 0;font-size:12px;color:#94A3B8;">Reply to this email to answer the sender directly.</p>
</div></body></html>`;
}

