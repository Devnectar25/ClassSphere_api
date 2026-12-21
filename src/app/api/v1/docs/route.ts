import { NextResponse } from 'next/server';
import { CATALOGUE } from './catalogue';

/**
 * OpenAPI 3.0 catalogue of every endpoint (GET /api/v1/docs, public).
 * Built from ./catalogue.ts, which mirrors the verified endpoint index in Project Root/API_REFERENCE.md §3.
 * Request and response details live in API_REFERENCE.md.
 */
export async function GET() {
    const paths: Record<string, Record<string, unknown>> = {};
    for (const [method, path, auth, summary] of CATALOGUE) {
        const isPublic = auth === 'public';
        paths[path] ??= {};
        paths[path][method.toLowerCase()] = {
            summary,
            // public | token (any signed-in user) | platform (platform administrators) | a permission such as billing.write
            'x-auth': auth,
            ...(isPublic ? { security: [] } : {}),
            responses: {
                '200': { description: 'Success: { success: true, data, correlationId }' },
                ...(isPublic ? {} : { '401': { description: 'Not signed in' }, '403': { description: 'Role, scope or account status does not allow it' } }),
                '400': { description: 'Validation error (RFC 7807 problem details)' },
            },
        };
    }

    return NextResponse.json({
        openapi: '3.0.3',
        info: {
            title: 'ClassSphere API',
            version: '1.0.0',
            description: 'Multi-tenant class management and fee collection API. Errors use RFC 7807 problem details. '
                + 'Send Authorization: Bearer <token> from POST /auth/login; X-Branch-Id narrows a request to one branch.',
        },
        servers: [{ url: '/api/v1', description: 'API v1' }],
        components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } },
        security: [{ bearer: [] }],
        paths,
    });
}
