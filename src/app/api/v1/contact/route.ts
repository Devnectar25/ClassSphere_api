import { NextRequest, NextResponse } from 'next/server';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { clientIp, hit, tooMany } from '@/lib/api/rate-limit';
import { isEmailConfigured, sendMail } from '@/lib/mailer';
import { contactHtml, receivedAt } from '@/lib/contact-email';

/**
 * Public "Contact us" form (no session). Validates the message with the same rules as the form and emails it
 * (formatted HTML with a plain-text copy) to MAIL_TO (the sales inbox) with Reply-To set to the sender so the team can answer directly.
 * Limited to 5 messages per 15 minutes per address. A filled honeypot field (`website`) is accepted silently and dropped.
 */
const TOPICS = ['General question', 'Product demo', 'Account setup', 'Technical support', 'Feedback', 'Other'];
const NAME = /^[a-zA-Z]+(?:[ '.-][a-zA-Z]*)*$/;
const EMAIL = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)*\.[a-zA-Z]{2,}$/;
const ACADEMY = /^[a-zA-Z0-9][a-zA-Z0-9 &'.,()\-/]*$/;
const TOPIC_OTHER = /^[a-zA-Z0-9 &'.,()\-/?]+$/;

const clean = (v: unknown) => String(v ?? '').trim().replace(/\s+/g, ' ');

function validate(body: Record<string, unknown>) {
    const name = clean(body.name);
    const email = clean(body.email).toLowerCase();
    const phone = clean(body.phone);
    const academy = clean(body.academy);
    const topic = clean(body.topic);
    const topicOther = clean(body.topicOther);
    const message = String(body.message ?? '').trim().replace(/\r\n/g, '\n');

    if (name.length < 2 || name.length > 60 || !NAME.test(name)) return { error: 'Please enter your name using letters only (2–60 characters).' };
    if (email.length > 254 || email.split('@')[0].length > 64 || /\.\./.test(email) || !EMAIL.test(email)) return { error: 'Please enter a valid email address.' };
    if (phone && (!/^[6-9]\d{9}$/.test(phone) || /^(\d)\1{9}$/.test(phone))) return { error: 'Enter a valid 10-digit mobile number, or leave it empty.' };
    if (academy.length < 2 || academy.length > 100 || !ACADEMY.test(academy)) return { error: 'Please enter your academy name (2–100 characters).' };
    if (!TOPICS.includes(topic)) return { error: 'Please choose what your message is about.' };
    if (topic === 'Other' && (topicOther.length < 3 || topicOther.length > 60 || !/[a-zA-Z]/.test(topicOther) || !TOPIC_OTHER.test(topicOther))) {
        return { error: 'Please tell us what your message is about (3–60 characters).' };
    }
    if (message.length < 20 || message.length > 1000) return { error: 'Your message must be 20–1000 characters.' };
    return { value: { name, email, phone, academy, topic: topic === 'Other' ? topicOther : topic, message } };
}

export async function POST(req: NextRequest) {
    const correlationId = crypto.randomUUID();
    const fail = (status: number, title: string, detail: string) =>
        createProblemDetailsResponse(status, title, detail, correlationId, req.nextUrl.pathname);
    const sent = () => NextResponse.json({ success: true, data: { sent: true }, correlationId });

    try {
        const wait = hit(`contact:${clientIp(req)}`, 5, 15 * 60 * 1000);
        if (wait) return tooMany(wait, correlationId, req.nextUrl.pathname);

        let body: Record<string, unknown>;
        try {
            body = await req.json();
        } catch {
            return fail(400, 'Validation Error', 'The request body must be JSON.');
        }
        if (clean(body.website)) return sent(); // bots fill the hidden field

        const result = validate(body);
        if (!result.value) return fail(400, 'Validation Error', result.error!);
        const to = process.env.MAIL_TO;
        if (!to || !isEmailConfigured()) {
            return fail(503, 'Service Unavailable', 'Messages cannot be sent right now. Please email us directly.');
        }

        const c = result.value;
        const rows: Array<[string, string]> = [
            ['Topic', c.topic],
            ['Name', c.name],
            ['Email', c.email],
            ['Mobile', c.phone || '—'],
            ['Academy', c.academy],
            ['Message', c.message],
            ['Received', receivedAt()],
            ['Reference ID', correlationId],
        ];
        await sendMail({
            to,
            replyTo: c.email,
            subject: `New ClassSphere enquiry (${c.topic}): ${c.academy}`,
            text: [
                'New contact message',
                'Someone filled in the Contact Us form on the ClassSphere website.',
                '',
                ...rows.map(([k, val]) => (k === 'Message' ? `${k}:\n${val}\n` : `${k}: ${val}`)),
                '',
                'Reply to this email to answer the sender directly.',
            ].join('\n'),
            html: contactHtml(rows, c.email),
        });
        return sent();
    } catch (err) {
        console.error(`[contact] ${correlationId}`, err);
        return fail(502, 'Email Failed', `We could not send your message right now. Please try again later. (Ref ${correlationId.slice(0, 8)})`);
    }
}
