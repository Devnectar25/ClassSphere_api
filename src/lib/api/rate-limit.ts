/**
 * Small fixed-window rate limiter kept in memory. It protects public endpoints (sign-in, password reset, availability)
 * against guessing and enumeration. Limits apply per server instance; behind several instances each keeps its own
 * counters, which still bounds abuse but is not exact.
 */
const buckets = new Map<string, { count: number; resetAt: number }>();

/** Counts one attempt for `key`; returns the seconds to wait when the limit is exceeded, otherwise 0. */
export function hit(key: string, max: number, windowMs: number): number {
    const now = Date.now();
    if (buckets.size > 10_000) {
        for (const [k, b] of buckets) if (b.resetAt <= now) buckets.delete(k);
    }
    const bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
        buckets.set(key, { count: 1, resetAt: now + windowMs });
        return 0;
    }
    bucket.count += 1;
    return bucket.count > max ? Math.ceil((bucket.resetAt - now) / 1000) : 0;
}

/** Gives back one counted attempt for `key` (e.g. a sign-in that succeeded), without resetting the window. */
export function release(key: string) {
    const bucket = buckets.get(key);
    if (bucket && bucket.count > 0) bucket.count -= 1;
}

/** Clears the counter for `key` (e.g. after a successful sign-in). */
export function clear(key: string) {
    buckets.delete(key);
}

/** Best-effort client address for rate-limit keys. */
export function clientIp(req: Request): string {
    const forwarded = req.headers.get('x-forwarded-for');
    return (forwarded?.split(',')[0] || req.headers.get('x-real-ip') || 'local').trim();
}

/** Standard 429 problem response. */
export function tooMany(retryAfterSeconds: number, correlationId: string, instance: string) {
    return new Response(JSON.stringify({
        type: 'https://classsphere.io/errors/too-many-requests',
        title: 'Too Many Requests',
        status: 429,
        detail: `Too many attempts. Please wait ${Math.ceil(retryAfterSeconds / 60)} minute(s) and try again.`,
        instance,
        correlationId,
    }), {
        status: 429,
        headers: { 'Content-Type': 'application/problem+json', 'X-Correlation-Id': correlationId, 'Retry-After': String(retryAfterSeconds) },
    });
}
