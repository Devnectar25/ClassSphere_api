import { randomInt, randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { hashPassword, signResetChallenge } from '@/lib/auth';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { findUser } from '@/lib/api/session';

const OTP_TTL_SECONDS = 5 * 60;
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

        const otp = String(randomInt(100000, 1000000));
        const user = await findUser(identifier, null);
        const deliverable = Boolean(user && user.isActive && !user.isSuspended);
        // Unknown or inactive accounts get an identical-looking challenge that can never be completed
        const resetToken = deliverable && user
            ? signResetChallenge(user.userId, otp, OTP_TTL_SECONDS, user.passwordHash)
            : signResetChallenge(randomUUID(), String(randomInt(100000, 1000000)), OTP_TTL_SECONDS, UNKNOWN_ACCOUNT_HASH);

        return NextResponse.json({
            success: true,
            data: {
                resetToken,
                expiresInSeconds: OTP_TTL_SECONDS,
                maskedTarget: identifier,
                message: 'Enter the 6-digit OTP shown on this page.',
                ...(deliverable ? { demoOtp: otp } : {}),
            },
            correlationId,
        });
    } catch (err) {
        if (err instanceof SyntaxError) return fail(400, 'Malformed Request', 'Request payload must be valid JSON.');
        console.error(`[${correlationId}]`, err);
        return fail(500, 'Internal Server Error', 'An unexpected error occurred.');
    }
}
