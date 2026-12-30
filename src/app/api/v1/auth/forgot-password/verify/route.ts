import { NextRequest, NextResponse } from 'next/server';
import { clientIp, hit, tooMany } from '@/lib/api/rate-limit';
import { passwordVersion, verifyResetChallenge } from '@/lib/auth';
import { accountLabel, findUser, type AuthUser } from '@/lib/api/session';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';

/**
 * Verifies the 6-digit password-reset OTP against the signed challenge token before
 * allowing the user to set a new password.
 */
export async function POST(req: NextRequest) {
    const correlationId = crypto.randomUUID();
    const fail = (status: number, title: string, detail: string) =>
        createProblemDetailsResponse(status, title, detail, correlationId, req.nextUrl.pathname);

    try {
        const body = await req.json();
        const resetToken = typeof body.resetToken === 'string' ? body.resetToken.trim() : '';
        const otp = String(body.otp ?? '').trim();

        if (!resetToken) {
            return fail(400, 'Validation Error', 'Reset session is missing. Please send a new OTP.');
        }
        // Guessing a 6-digit code needs many tries: allow few per reset session and per client (QA F7-01)
        const wait = Math.max(hit(`otp:token:${resetToken.slice(-32)}`, 5, 15 * 60 * 1000), hit(`otp:ip:${clientIp(req)}`, 30, 15 * 60 * 1000));
        if (wait) return tooMany(wait, correlationId, req.nextUrl.pathname);
        if (!/^\d{6}$/.test(otp)) {
            return fail(400, 'Validation Error', 'Please enter a valid 6-digit OTP.');
        }

        const challenge = verifyResetChallenge(resetToken, otp);
        if (!challenge.valid) {
            if (challenge.reason === 'expired') {
                return fail(400, 'OTP Expired', 'This OTP has expired. Please resend.');
            }
            if (challenge.reason === 'wrong_otp') {
                return fail(400, 'Invalid OTP', 'Incorrect OTP. Please try again.');
            }
            return fail(400, 'Invalid Reset Session', 'Reset session is invalid. Please send a new OTP.');
        }

        // The sign-ins this code still resets (each is spent once its own password changes)
        const open: AuthUser[] = [];
        for (const a of challenge.accounts) {
            const user = await findUser(null, a.userId);
            if (user && passwordVersion(user.passwordHash) === a.pv) open.push(user);
        }
        if (open.length === 0) {
            return fail(400, 'Invalid Reset Session', 'This code has already been used. Please request a new one.');
        }

        return NextResponse.json({
            success: true,
            // Several sign-ins of this email (one per academy and portal): the person picks which one to reset. Listed only
            // to whoever proved they read the email, so it reveals nothing to anyone else.
            data: { verified: true, ...(challenge.accounts.length > 1 ? { accounts: open.map(u => ({ accountId: u.userId, label: accountLabel(u) })) } : {}) },
            correlationId,
        });
    } catch (err) {
        if (err instanceof SyntaxError) return fail(400, 'Malformed Request', 'Request payload must be valid JSON.');
        console.error(`[${correlationId}]`, err);
        return fail(500, 'Internal Server Error', 'An unexpected error occurred.');
    }
}

