import nodemailer from 'nodemailer';

/**
 * Outgoing email: a plain-text body plus, for mail to parents and staff, the academy's branded HTML layout
 * (lib/academy-email.ts). Configured in the backend .env with SMTP_HOST, SMTP_PORT (default 587),
 * SMTP_SECURE (true for implicit TLS; defaults to port 465), SMTP_USER, SMTP_PASS and SMTP_FROM (or MAIL_FROM).
 * Callers check isEmailConfigured() and tell the user when it is not.
 */
const sender = () => process.env.SMTP_FROM || process.env.MAIL_FROM;

export function isEmailConfigured() {
    return Boolean(process.env.SMTP_HOST && sender());
}

/** One transport per set of settings: Gmail and most providers throttle repeated logins. Edited .env settings get a new one. */
let transport: { key: string; mailer: ReturnType<typeof nodemailer.createTransport> } | null = null;

function getTransport() {
    const { SMTP_HOST = '', SMTP_PORT, SMTP_SECURE, SMTP_USER = '', SMTP_PASS = '' } = process.env;
    const host = SMTP_HOST.trim();
    const port = Number(SMTP_PORT) || 587;
    const secure = SMTP_SECURE ? SMTP_SECURE.trim() === 'true' : port === 465;
    const user = SMTP_USER.trim();
    // Google shows App Passwords in groups of four ("abcd efgh ijkl mnop"); the spaces are not part of the password
    const pass = /(^|\.)(gmail|googlemail)\.com$/i.test(host) ? SMTP_PASS.replace(/\s+/g, '') : SMTP_PASS;
    const key = JSON.stringify([host, port, secure, user, pass]);
    if (transport?.key !== key) {
        transport = { key, mailer: nodemailer.createTransport({ host, port, secure, auth: user ? { user, pass } : undefined, connectionTimeout: 15_000 }) };
    }
    return transport.mailer;
}

/**
 * Words an SMTP failure for the person who pressed Send (status 502, so it is shown instead of "unexpected error").
 * The server log keeps the provider's code; the message never includes the settings themselves.
 */
function mailError(err: unknown) {
    const e = err as { code?: string; responseCode?: number; message?: string };
    console.error('[mailer] send failed:', e.code ?? '', e.responseCode ?? '', String(e.message ?? '').slice(0, 300));
    const message = e.code === 'EAUTH'
        ? 'The email server rejected the sign-in. Check SMTP_USER and SMTP_PASS in the backend .env (for Gmail, SMTP_PASS must be an App Password of that same Gmail account).'
        : e.code === 'EENVELOPE'
            ? 'The email server refused this address. Check the recipient\'s email.'
            : ['ESOCKET', 'ECONNECTION', 'ETIMEDOUT', 'EDNS', 'ECONNREFUSED'].includes(e.code ?? '')
                ? 'Could not connect to the email server. Check SMTP_HOST, SMTP_PORT and SMTP_SECURE in the backend .env.'
                : 'The email could not be sent. Please try again, or use Copy instead.';
    return Object.assign(new Error(message), { status: 502 });
}

/**
 * The sign-in page link with the academy named (?academy=<workspace slug>), so the sign-in opens that academy's account
 * when the email has sign-ins in several academies (045_account_contexts). Anything but an http(s) URL is returned as is.
 */
export function academySignInUrl(url: string, slug: string | null | undefined) {
    if (!url || !slug) return url;
    try {
        const u = new URL(url);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return url;
        u.searchParams.set('academy', slug);
        return u.toString();
    } catch {
        return url;
    }
}

/** Escapes user input for an HTML email body. Every value from a form must go through this. */
export function escapeHtml(value: string) {
    return value.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
}

export interface MailAttachment {
    filename: string;
    content: Buffer;
    contentType?: string;
    cid?: string;
    contentDisposition?: 'inline' | 'attachment';
}

/**
 * `text` is always sent; `html` is an optional formatted version (callers build it from escapeHtml'd values only).
 * Mail apps that cannot show HTML fall back to the text.
 */
export async function sendMail(message: {
    to: string;
    subject: string;
    text: string;
    html?: string;
    replyTo?: string;
    attachments?: MailAttachment[];
}) {
    if (!isEmailConfigured()) throw Object.assign(new Error('Email is not configured on this server.'), { status: 503 });
    try {
        await getTransport().sendMail({
            from: sender(),
            to: message.to,
            subject: message.subject.replace(/[\r\n]+/g, ' '),
            text: message.text,
            html: message.html,
            replyTo: message.replyTo,
            attachments: message.attachments,
        });
    } catch (err) {
        throw mailError(err);
    }
}

/** Checks the SMTP login without sending anything. */
export async function verifyMail() {
    if (!isEmailConfigured()) throw new Error('Email is not configured on this server.');
    await getTransport().verify();
}
