import nodemailer from 'nodemailer';

/**
 * Outgoing email (plain text only). Configured in the backend .env with SMTP_HOST, SMTP_PORT (default 587),
 * SMTP_SECURE (true for implicit TLS; defaults to port 465), SMTP_USER, SMTP_PASS and SMTP_FROM (or MAIL_FROM).
 * Callers check isEmailConfigured() and tell the user when it is not.
 */
const sender = () => process.env.SMTP_FROM || process.env.MAIL_FROM;

export function isEmailConfigured() {
    return Boolean(process.env.SMTP_HOST && sender());
}

/** One transport per process: Gmail and most providers throttle repeated logins. */
let transport: ReturnType<typeof nodemailer.createTransport> | null = null;

function getTransport() {
    if (transport) return transport;
    const { SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS } = process.env;
    const port = Number(SMTP_PORT) || 587;
    transport = nodemailer.createTransport({
        host: SMTP_HOST, port, secure: SMTP_SECURE ? SMTP_SECURE === 'true' : port === 465,
        auth: SMTP_USER ? { user: SMTP_USER, pass: SMTP_PASS } : undefined,
    });
    return transport;
}

/** Escapes user input for an HTML email body. Every value from a form must go through this. */
export function escapeHtml(value: string) {
    return value.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
}

/**
 * `text` is always sent; `html` is an optional formatted version (callers build it from escapeHtml'd values only).
 * Mail apps that cannot show HTML fall back to the text.
 */
export async function sendMail(message: { to: string; subject: string; text: string; html?: string; replyTo?: string }) {
    if (!isEmailConfigured()) throw Object.assign(new Error('Email is not configured on this server.'), { status: 503 });
    await getTransport().sendMail({
        from: sender(), to: message.to, subject: message.subject.replace(/[\r\n]+/g, ' '), text: message.text, html: message.html, replyTo: message.replyTo,
    });
}

/** Checks the SMTP login without sending anything. */
export async function verifyMail() {
    if (!isEmailConfigured()) throw new Error('Email is not configured on this server.');
    await getTransport().verify();
}
