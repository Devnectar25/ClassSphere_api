import { NextRequest } from 'next/server';
import { callFn, query } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { requireStudentInScope, studentIdsInScope } from '@/lib/api/scope';

let photoColumnEnsured = false;
async function ensurePhotoColumn() {
    if (photoColumnEnsured) return;
    await query('ALTER TABLE engagement.achievements ALTER COLUMN photo_file_key TYPE TEXT');
    photoColumnEnsured = true;
}

/**
 * Achievements & Student Honors API — branch-scoped
 */
export async function GET(req: NextRequest) {
    const context = await authorize(req, 'academics.read');
    if (context instanceof Response) return context;
    try {
        await ensurePhotoColumn();
        const achievements = await callFn<Array<{ achievementId: string; studentId: string; hasPhoto?: boolean }>>('engagement.fn_achievement_list', context.tenantId, context.branchId);
        const photoRows = await query<{ achievement_id: string; photo_file_key: string }>(
            'SELECT achievement_id, photo_file_key FROM engagement.achievements WHERE tenant_id = $1 AND photo_file_key IS NOT NULL',
            [context.tenantId]
        );
        const photoMap = new Map(photoRows.map(r => [r.achievement_id, r.photo_file_key]));
        const enriched = achievements.map(a => {
            const photoUrl = photoMap.get(a.achievementId) ?? null;
            return { ...a, photoUrl, hasPhoto: Boolean(photoUrl || a.hasPhoto) };
        });
        const students = await studentIdsInScope(context);
        return ok(context, students ? enriched.filter(a => students.has(a.studentId)) : enriched);
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function POST(req: NextRequest) {
    const context = await authorize(req, 'students.write');
    if (context instanceof Response) return context;

    try {
        await ensurePhotoColumn();
        const { studentId, title, category, level, visibility, awardDate, issuer, grade, remarks, photoUrl } = await req.json();

        if (!studentId || !title || !category) {
            return problem(context, req, 400, 'Validation Error', 'studentId, title, and category are required.');
        }

        const cleanPhoto = typeof photoUrl === 'string' && photoUrl.trim() ? photoUrl.trim() : null;
        if (cleanPhoto) {
            const validPrefix = cleanPhoto.startsWith('data:image/') || cleanPhoto.startsWith('https://') || cleanPhoto.startsWith('http://');
            if (!validPrefix) {
                return problem(context, req, 400, 'Validation Error', 'Achievement photo must be an image upload or valid URL.');
            }
            if (cleanPhoto.length > 3_000_000) {
                return problem(context, req, 400, 'Validation Error', 'Achievement photo is too large (max ~2 MB).');
            }
        }

        await requireStudentInScope(context, studentId);
        const result = await callFn<{ achievementId?: string }>(
            'engagement.fn_achievement_create',
            context.tenantId,
            studentId,
            title,
            category,
            level || 'Institute',
            visibility || 'public',
            awardDate || null,
            issuer || null,
            grade || null,
            remarks || null,
            context.actorId
        );

        if (cleanPhoto && result?.achievementId) {
            await query(
                'UPDATE engagement.achievements SET photo_file_key = $1 WHERE achievement_id = $2 AND tenant_id = $3',
                [cleanPhoto, result.achievementId, context.tenantId]
            );
        }

        return ok(context, result, 201);
    } catch (err) {
        return fail(err, context, req);
    }
}
