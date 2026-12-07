import { NextRequest } from 'next/server';
import { query } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { signToken, verifyToken } from '@/lib/auth';

const GOOGLE_SCOPE = 'https://www.googleapis.com/auth/calendar.events';

function getGoogleConfig() {
    const clientId = process.env.GOOGLE_CLIENT_ID?.trim() || '';
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim() || '';
    const redirectUri = process.env.GOOGLE_REDIRECT_URI?.trim() || 'http://localhost:3000/api/auth/google/callback';
    return {
        clientId,
        clientSecret,
        redirectUri,
        configured: Boolean(clientId && clientSecret && !clientSecret.includes('PASTE_')),
    };
}

interface StoredGoogleTokens {
    refreshToken?: string;
    accessToken?: string;
    expiresAt?: number;
}

async function getStoredTokens(tenantId: string): Promise<StoredGoogleTokens> {
    const [row] = await query<{ google_meet: StoredGoogleTokens | null }>(
        `SELECT settings->'googleMeet' AS google_meet FROM tenant.organizations WHERE tenant_id = $1`,
        [tenantId]
    );
    return row?.google_meet ?? {};
}

async function saveStoredTokens(tenantId: string, tokens: StoredGoogleTokens) {
    await query(
        `UPDATE tenant.organizations
         SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{googleMeet}', $2::jsonb)
         WHERE tenant_id = $1`,
        [tenantId, JSON.stringify(tokens)]
    );
}

/**
 * Google Meet (Google Calendar API) OAuth status, auth URL, token exchange, and meeting link creation.
 */
export async function GET(req: NextRequest) {
    const context = await authorize(req, 'notices.write');
    if (context instanceof Response) return context;
    try {
        const cfg = getGoogleConfig();
        const stored = await getStoredTokens(context.tenantId);
        let authUrl: string | null = null;
        if (cfg.configured) {
            const state = signToken({
                sub: context.actorId,
                name: 'google_oauth',
                tid: context.tenantId,
                role: context.actorRole,
                bid: context.branchId,
                pa: context.isPlatformAdmin,
            });
            const params = new URLSearchParams({
                client_id: cfg.clientId,
                redirect_uri: cfg.redirectUri,
                response_type: 'code',
                scope: GOOGLE_SCOPE,
                access_type: 'offline',
                prompt: 'consent',
                state,
            });
            authUrl = `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
        }
        return ok(context, {
            configured: cfg.configured,
            connected: Boolean(stored.refreshToken),
            authUrl,
        });
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function POST(req: NextRequest) {
    const body = await req.json();
    const cfg = getGoogleConfig();

    // 1. OAuth code exchange (called by UI callback route with signed state)
    if (body.action === 'exchange') {
        const correlationId = crypto.randomUUID();
        try {
            if (!cfg.configured) {
                return problem({ correlationId }, req, 400, 'Configuration Error', 'GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set in backend .env.');
            }
            const claims = body.state ? verifyToken(String(body.state)) : null;
            if (!claims?.tid) {
                return problem({ correlationId }, req, 401, 'Unauthorized', 'Invalid OAuth state.');
            }
            const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({
                    code: String(body.code || ''),
                    client_id: cfg.clientId,
                    client_secret: cfg.clientSecret,
                    redirect_uri: cfg.redirectUri,
                    grant_type: 'authorization_code',
                }),
            });
            const tokenJson = await tokenRes.json() as {
                access_token?: string;
                refresh_token?: string;
                expires_in?: number;
                error_description?: string;
                error?: string;
            };
            if (!tokenRes.ok || !tokenJson.access_token) {
                return problem({ correlationId }, req, 400, 'Google OAuth Error', tokenJson.error_description || tokenJson.error || 'Failed to exchange Google code.');
            }
            const existing = await getStoredTokens(claims.tid);
            await saveStoredTokens(claims.tid, {
                refreshToken: tokenJson.refresh_token || existing.refreshToken,
                accessToken: tokenJson.access_token,
                expiresAt: Date.now() + ((tokenJson.expires_in ?? 3600) - 60) * 1000,
            });
            return ok({ correlationId }, { connected: true });
        } catch (err) {
            return fail(err, { correlationId }, req);
        }
    }

    // 2. Create Google Meet event via Google Calendar API
    const context = await authorize(req, 'notices.write');
    if (context instanceof Response) return context;
    try {
        if (!cfg.configured) {
            return problem(context, req, 400, 'Configuration Error', 'Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to ClassSphere_api/.env first.');
        }
        const stored = await getStoredTokens(context.tenantId);
        if (!stored.refreshToken && !stored.accessToken) {
            return problem(context, req, 400, 'Not Connected', 'Connect your Google account first to generate Google Meet links.');
        }

        let accessToken = stored.accessToken || '';
        if (!accessToken || !stored.expiresAt || Date.now() >= stored.expiresAt) {
            if (!stored.refreshToken) {
                return problem(context, req, 400, 'Not Connected', 'Reconnect your Google account to refresh access.');
            }
            const refreshRes = await fetch('https://oauth2.googleapis.com/token', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({
                    client_id: cfg.clientId,
                    client_secret: cfg.clientSecret,
                    refresh_token: stored.refreshToken,
                    grant_type: 'refresh_token',
                }),
            });
            const refreshJson = await refreshRes.json() as { access_token?: string; expires_in?: number; error_description?: string };
            if (!refreshRes.ok || !refreshJson.access_token) {
                return problem(context, req, 400, 'Google OAuth Error', refreshJson.error_description || 'Could not refresh Google access token.');
            }
            accessToken = refreshJson.access_token;
            await saveStoredTokens(context.tenantId, {
                ...stored,
                accessToken,
                expiresAt: Date.now() + ((refreshJson.expires_in ?? 3600) - 60) * 1000,
            });
        }

        const startDate = body.startAt ? new Date(body.startAt) : new Date(Date.now() + 3600000);
        const endDate = body.endAt ? new Date(body.endAt) : new Date(startDate.getTime() + 3600000);

        const eventRes = await fetch('https://www.googleapis.com/calendar/v3/calendars/primary/events?conferenceDataVersion=1', {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                summary: String(body.title || 'ClassSphere Meeting').trim(),
                start: { dateTime: startDate.toISOString() },
                end: { dateTime: endDate.toISOString() },
                conferenceData: {
                    createRequest: {
                        requestId: crypto.randomUUID(),
                        conferenceSolutionKey: { type: 'hangoutsMeet' },
                    },
                },
            }),
        });
        const eventJson = await eventRes.json() as { hangoutLink?: string; error?: { message?: string } };
        if (!eventRes.ok || !eventJson.hangoutLink) {
            return problem(context, req, 400, 'Google Calendar Error', eventJson.error?.message || 'Failed to create Google Meet link.');
        }

        return ok(context, { meetingLink: eventJson.hangoutLink });
    } catch (err) {
        return fail(err, context, req);
    }
}
