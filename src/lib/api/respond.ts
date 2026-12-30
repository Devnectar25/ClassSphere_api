import { NextRequest, NextResponse } from 'next/server';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';

type Correlated = { correlationId: string };

/** Standard success envelope with correlation header. */
export function ok(context: Correlated, data: unknown, status = 200) {
    return NextResponse.json(
        { success: true, data, correlationId: context.correlationId },
        { status, headers: { 'X-Correlation-Id': context.correlationId } }
    );
}

export function problem(context: Correlated, req: NextRequest, status: number, title: string, detail: string) {
    return createProblemDetailsResponse(status, title, detail, context.correlationId, req.nextUrl.pathname);
}

// PostgreSQL error classes raised by stored functions and constraints
const CLIENT_ERRORS: Record<string, [number, string]> = {
    '22P02': [400, 'Validation Error'], // invalid text representation (e.g. malformed UUID)
    '22007': [400, 'Validation Error'], // invalid datetime format
    '22008': [400, 'Validation Error'], // datetime out of range
    '22003': [400, 'Validation Error'], // numeric out of range
    '22001': [400, 'Validation Error'], // text longer than its column (a fallback: routes check lengths themselves)
    '22023': [400, 'Validation Error'], // invalid parameter value (business rule)
    '23502': [400, 'Validation Error'], // not-null violation
    '23514': [400, 'Validation Error'], // check violation
    '23503': [400, 'Validation Error'], // foreign key violation
    '23505': [409, 'Conflict'], // unique violation
    '42501': [403, 'Forbidden'], // insufficient privilege (operator role does not allow the action)
    P0002: [404, 'Not Found'], // no data found
    P0001: [400, 'Validation Error'], // RAISE EXCEPTION without an ERRCODE: business rules in stored functions
    '42725': [500, 'Database Ambiguity'], // ambiguous function overload
};

const STATUS_TITLES: Record<number, string> = {
    400: 'Validation Error', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 409: 'Conflict', 422: 'Validation Error',
};

/** Maps malformed payloads and stored-function errors to RFC 7807 problem details. */
export function fail(err: unknown, context: Correlated, req: NextRequest) {
    if (err instanceof SyntaxError) {
        return problem(context, req, 400, 'Malformed Request', 'Request payload must be valid JSON.');
    }
    const code = (err as { code?: string }).code;
    const mapped = code ? CLIENT_ERRORS[code] : undefined;
    if (mapped) {
        // The database's own wording names column types; say it plainly instead
        const detail = code === '22001' ? 'A value is too long. Shorten it and try again.' : (err as Error).message;
        return problem(context, req, mapped[0], mapped[1], detail);
    }
    // Errors thrown in route/lib code with an explicit client status, e.g. Object.assign(new Error(msg), { status: 404 })
    const status = (err as { status?: unknown }).status;
    if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status < 500) {
        return problem(context, req, status, STATUS_TITLES[status] ?? 'Request Error', (err as Error).message);
    }
    // An outside service failed (e.g. the email server, see lib/mailer.ts): its message is written for the user
    if (status === 502 || status === 503) {
        return problem(context, req, status, status === 502 ? 'Email Not Sent' : 'Email Not Configured', (err as Error).message);
    }
    // Unexpected errors are logged in full but never shown: messages can contain SQL or internal details
    console.error(`[${context.correlationId}]`, err);
    return problem(context, req, 500, 'Internal Server Error', `An unexpected error occurred. Reference: ${context.correlationId}`);
}
