import { randomInt, randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { hashPassword, signResetChallenge } from '@/lib/auth';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { accountLabel, findUsers } from '@/lib/api/session';
import { clientIp, hit, tooMany } from '@/lib/api/rate-limit';
import { isEmailConfigured, sendMail } from '@/lib/mailer';
import { academyBrand, brandedEmail, CLASSSPHERE_BRAND } from '@/lib/academy-email';

const OTP_TTL_SECONDS = 5 * 60;
const WINDOW_MS = 15 * 60 * 1000;
/** Shows the code on the page instead of emailing it: local development only, never in production. */
const DEMO_OTP = process.env.AUTH_DEMO_OTP === 'true' && process.env.NODE_ENV !== 'production';
// A placeholder hash so unknown accounts get a challenge that looks exactly like a real one
const UNKNOWN_ACCOUNT_HASH = hashPassword(randomUUID());

/**
 * Starts a password reset: emails a 6-digit code to the account's email address and returns a signed, short-lived,
 * single-use challenge. The answer is the same whether or not the account exists, so the endpoint cannot be used to
 * discover accounts, and requests are rate-limited per identifier and per client.
 */
export async function POST(req: NextRequest) {
    const correlationId = crypto.randomUUID();
    const fail = (status: number, title: string, detail: string) =>
        createProblemDetailsResponse(status, title, detail, correlationId, req.nextUrl.pathname);

    try {
        const body = await req.json();
        const identifier = String(body.identifier ?? '').trim().toLowerCase();

        if (!identifier) {
            return fail(400, 'Validation Error', 'Email or mobile number is required.');
        }
        const EMAIL_REGEX = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)*\.[a-zA-Z]{2,}$/;
        if (identifier.includes('@')) {
            if (!EMAIL_REGEX.test(identifier)) {
                return fail(400, 'Validation Error', 'Please enter a valid email address.');
            }
        } else if (!/^\d{10}$/.test(identifier)) {
            return fail(400, 'Validation Error', 'Enter a valid 10-digit mobile number or email address.');
        }

        const wait = Math.max(hit(`forgot:id:${identifier}`, 3, WINDOW_MS), hit(`forgot:ip:${clientIp(req)}`, 20, WINDOW_MS));
        if (wait) return tooMany(wait, correlationId, req.nextUrl.pathname);

        const otp = String(randomInt(100000, 1000000));
        // One email can have a sign-in per academy and portal (045_account_contexts). The code goes to one email address
        // (the oldest account's) and covers only the sign-ins of that address; the person picks which one to reset.
        const active = (await findUsers(identifier)).filter(u => u.isActive && !u.isSuspended);
        const first = active.find(u => u.email) ?? active[0];
        const group = !first ? [] : first.email ? active.filter(u => u.email?.toLowerCase() === first.email!.toLowerCase()) : [first];
        const user = group[0];
        const deliverable = Boolean(user);
        // Unknown or inactive accounts get an identical-looking challenge that can never be completed
        const resetToken = user
            ? signResetChallenge(user.userId, otp, OTP_TTL_SECONDS, user.passwordHash, group.slice(1).map(u => ({ userId: u.userId, passwordHash: u.passwordHash })))
            : signResetChallenge(randomUUID(), String(randomInt(100000, 1000000)), OTP_TTL_SECONDS, UNKNOWN_ACCOUNT_HASH);

        // The code goes only to the account's own email address. It is never part of this response: whoever can read
        // the response could otherwise reset any account (QA F7-01).
        if (deliverable && user?.email && isEmailConfigured() && !DEMO_OTP) {
            // The academy's branding when every sign-in of this address belongs to one academy; ClassSphere's otherwise
            const tenants = [...new Set(group.flatMap(u => u.memberships.map(m => m.tenantId)))];
            const brand = (tenants.length === 1 && !group.some(u => u.isPlatformAdmin) ? await academyBrand(tenants[0]).catch(() => null) : null) ?? CLASSSPHERE_BRAND;
            const minutes = OTP_TTL_SECONDS / 60;
            const { html, attachments } = await brandedEmail({
                brand,
                badge: 'Password reset',
                preheader: `Your password reset code is ${otp}`,
                greeting: `Hi ${user.fullName || 'there'},`,
                paragraphs: ['We received a request to reset your password. Enter this code on the reset page to choose a new password.'],
                highlight: { label: 'Your reset code', value: otp, caption: `This code expires in ${minutes} minutes.`, monospace: true },
                rows: group.length > 1
                    ? group.map((u, i) => ({ label: `Sign-in ${i + 1}`, value: accountLabel(u) }))
                    : undefined,
                ...(group.length > 1 ? { closing: ['This email has a separate sign-in for each of the places above, each with its own password. After entering the code you choose which one to reset; the others keep their passwords.'] } : {}),
                notice: { tone: 'info', title: 'Didn\'t ask for this?', text: 'Ignore this email: your password stays the same. Never share this code with anyone, including academy staff.' },
            }).catch(() => ({ html: undefined, attachments: undefined }));
            await sendMail({
                to: user.email,
                subject: brand === CLASSSPHERE_BRAND ? 'Your ClassSphere password reset code' : `Your ${brand.name} password reset code`,
                html,
                attachments,
                text: [`Your password reset code is ${otp}.`, '', `It expires in ${OTP_TTL_SECONDS / 60} minutes.`,
                    ...(group.length > 1
                        ? ['', 'This email has a separate sign-in for each of these, each with its own password:',
                            ...group.map(u => `  - ${accountLabel(u)}`),
                            'After entering the code you choose which one to reset. The others keep their passwords.']
                        : []),
                    '', 'If you did not ask to reset your password, ignore this email: your password stays the same.'].join('\n'),
            }).catch(err => console.error(`[${correlationId}] reset email failed`, err));
        }

        return NextResponse.json({
            success: true,
            data: {
                resetToken,
                expiresInSeconds: OTP_TTL_SECONDS,
                maskedTarget: identifier,
                // The same words whether or not the account exists, has an email, or the email could be sent
                message: identifier.includes('@')
                    ? 'If an account with this email address exists, a 6-digit code has been sent to it. Check your inbox (and spam folder).'
                    : 'If an account has this mobile number, a 6-digit code has been sent to the email address on that account (codes are not sent by SMS). Check that inbox. An account without an email address: ask your academy administrator to reset your password.',
                ...(deliverable && DEMO_OTP ? { demoOtp: otp } : {}),
            },
            correlationId,
        });
    } catch (err) {
        if (err instanceof SyntaxError) return fail(400, 'Malformed Request', 'Request payload must be valid JSON.');
        console.error(`[${correlationId}]`, err);
        return fail(500, 'Internal Server Error', 'An unexpected error occurred.');
    }
}
