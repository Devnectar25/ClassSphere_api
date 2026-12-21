import { NextRequest } from 'next/server';
import { authorize } from '@/lib/api/context';
import { problem } from '@/lib/api/respond';
import { query } from '@/lib/db/db';

const ALLOWED_TYPES = /^(application\/pdf|image\/(png|jpeg|webp))$/;

/**
 * Preview or download an academy verification document (platform administrators only).
 *
 * Serves only a file that is actually stored on the academy's document record (tenant.organizations.documents[],
 * as a base64 data URL in `dataUrl`, `fileUrl` or `url`). It never generates a stand-in file: before 2026-12-17 this
 * route built a fake "official verification" PDF for any request. When no file is stored the answer is 404.
 *
 * Query: tenantId (required), docId (document id or list index), download=true for an attachment.
 */
export async function GET(req: NextRequest) {
    const context = await authorize(req, 'platform');
    if (context instanceof Response) return context;

    const { searchParams } = req.nextUrl;
    const tenantId = searchParams.get('tenantId')?.trim() ?? '';
    const docId = searchParams.get('docId')?.trim() || searchParams.get('id')?.trim() || '';
    const download = searchParams.get('download') === 'true';
    if (!/^[0-9a-f-]{36}$/i.test(tenantId) || !docId) {
        return problem(context, req, 400, 'Validation Error', 'tenantId and docId are required.');
    }

    try {
        const [org] = await query<{ documents: Array<Record<string, unknown>> | null }>(
            'SELECT documents FROM tenant.organizations WHERE tenant_id = $1', [tenantId]);
        if (!org) return problem(context, req, 404, 'Not Found', 'Academy not found.');

        const documents = Array.isArray(org.documents) ? org.documents : [];
        const doc = documents.find(d => String(d.id ?? '') === docId) ?? (/^\d+$/.test(docId) ? documents[Number(docId)] : undefined);
        if (!doc) return problem(context, req, 404, 'Not Found', 'Document not found.');

        const source = [doc.dataUrl, doc.fileUrl, doc.url].find((v): v is string => typeof v === 'string' && v.startsWith('data:'));
        const match = source?.match(/^data:([^;,]+);base64,(.+)$/);
        if (!match || !ALLOWED_TYPES.test(match[1])) {
            return problem(context, req, 404, 'Not Found', 'No file is stored for this document. Ask the academy to upload it again.');
        }

        const bytes = Buffer.from(match[2], 'base64');
        const ext = match[1] === 'application/pdf' ? 'pdf' : match[1].split('/')[1].replace('jpeg', 'jpg');
        const base = String(doc.title ?? doc.type ?? 'document').replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 60) || 'document';
        return new Response(bytes, {
            status: 200,
            headers: {
                'Content-Type': match[1],
                'Content-Length': String(bytes.length),
                'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${base}.${ext}"`,
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
                'X-Correlation-Id': context.correlationId,
            },
        });
    } catch (err) {
        console.error(`[${context.correlationId}] document download failed:`, err);
        return problem(context, req, 500, 'Internal Server Error', 'Could not load the document.');
    }
}
