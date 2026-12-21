import { NextRequest } from 'next/server';
import { callFn, query } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { requireStudentInScope, studentIdsInScope } from '@/lib/api/scope';
import { notifyGuardians } from '@/lib/notifications/service';
import * as v from '@/lib/api/validate';
import { academyToday } from '@/lib/billing/course-period';
import { writeAudit } from '@/lib/billing/credit-ledger';

// photo_file_key became TEXT in migration 034 (it was altered on every start before)

/**
 * Achievements & Student Honors API — branch-scoped
 */
/** Photo (the student) or banner (wide image across the card): an image upload or an http(s) URL, up to ~2 MB. Empty → null. */
function image(value: unknown, label: string) {
    const clean = typeof value === 'string' && value.trim() ? value.trim() : null;
    if (!clean) return null;
    if (!/^(data:image\/(png|jpe?g|webp|gif);base64,|https?:\/\/)/i.test(clean)) v.invalid(`${label} must be an image upload (PNG, JPG, WebP or GIF) or a valid URL.`);
    if (clean.length > 3_000_000) v.invalid(`${label} is too large (max ~2 MB).`);
    return clean;
}

const LEVELS = ['Institute', 'City', 'District', 'State', 'National', 'International'];
const VISIBILITY = ['public', 'batch', 'guardian', 'private'];

export async function GET(req: NextRequest) {
    const context = await authorize(req, 'academics.read');
    if (context instanceof Response) return context;
    try {
        const achievements = await callFn<Array<{ achievementId: string; studentId: string; hasPhoto?: boolean }>>('engagement.fn_achievement_list', context.tenantId, context.branchId);
        const imageRows = await query<{ achievement_id: string; photo_file_key: string | null; banner_file_key: string | null }>(
            'SELECT achievement_id, photo_file_key, banner_file_key FROM engagement.achievements WHERE tenant_id = $1 AND (photo_file_key IS NOT NULL OR banner_file_key IS NOT NULL)',
            [context.tenantId]
        );
        const images = new Map(imageRows.map(r => [r.achievement_id, r]));
        const enriched = achievements.map(a => {
            const img = images.get(a.achievementId);
            const photoUrl = img?.photo_file_key ?? null;
            return { ...a, photoUrl, bannerUrl: img?.banner_file_key ?? null, hasPhoto: Boolean(photoUrl || a.hasPhoto) };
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
        const { studentId, title, category, level, visibility, awardDate, issuer, grade, remarks, photoUrl, bannerUrl } = await req.json();

        if (!studentId || !title || !category) {
            return problem(context, req, 400, 'Validation Error', 'studentId, title, and category are required.');
        }
        // An award is given on or before today (academy timezone) (QA S-027)
        if (awardDate) {
            const day = v.date(awardDate, 'Award date') as string;
            if (day > await academyToday({ query }, context.tenantId)) {
                return problem(context, req, 400, 'Validation Error', "Award date can't be in the future.");
            }
        }

        const cleanPhoto = image(photoUrl, 'Achievement photo');
        const cleanBanner = image(bannerUrl, 'Banner image');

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

        if ((cleanPhoto || cleanBanner) && result?.achievementId) {
            await query(
                'UPDATE engagement.achievements SET photo_file_key = $1, banner_file_key = $2 WHERE achievement_id = $3 AND tenant_id = $4',
                [cleanPhoto, cleanBanner, result.achievementId, context.tenantId]
            );
        }
        await notifyGuardians({
            tenantId: context.tenantId, studentIds: [String(studentId)], page: 'achievements',
            module: 'students', eventType: 'achievement.awarded.parent',
            title: 'New achievement 🏆',
            message: `Congratulations! "${String(title).slice(0, 120)}" has been added to your child's achievements.`,
            entityType: 'achievement', entityId: result?.achievementId ?? null, createdBy: context.actorId,
        });

        return ok(context, result, 201);
    } catch (err) {
        return fail(err, context, req);
    }
}

/**
 * Edits an achievement: title, category, level, visibility, award date, awarding body, grade, remarks, photo and banner.
 * The student stays the same. photoUrl / bannerUrl: left out = unchanged, '' or null = removed, an image = replaced.
 */
export async function PUT(req: NextRequest) {
    const context = await authorize(req, 'students.write');
    if (context instanceof Response) return context;
    try {
        const body = await req.json();
        const achievementId = v.uuid(body.achievementId, 'Achievement') as string;
        const [current] = await query<{ student_id: string; title: string }>(
            'SELECT student_id, title FROM engagement.achievements WHERE tenant_id = $1 AND achievement_id = $2', [context.tenantId, achievementId]);
        if (!current) return problem(context, req, 404, 'Not Found', 'Achievement not found.');
        await requireStudentInScope(context, current.student_id);

        const title = v.requiredText(body.title, 'Achievement title', { min: 2, max: 200 });
        const category = v.requiredText(body.category, 'Category', { max: 100 });
        const level = v.requiredText(body.level ?? 'Institute', 'Level', { max: 50 });
        if (!LEVELS.includes(level)) v.invalid(`Level must be one of: ${LEVELS.join(', ')}.`);
        const visibility = v.requiredText(body.visibility ?? 'public', 'Visibility', { max: 20 });
        if (!VISIBILITY.includes(visibility)) v.invalid(`Visibility must be one of: ${VISIBILITY.join(', ')}.`);
        const awardDate = v.date(body.awardDate, 'Award date') as string;
        if (awardDate > await academyToday({ query }, context.tenantId)) v.invalid("Award date can't be in the future.");
        const issuer = v.requiredText(body.issuer, 'Awarding body', { max: 150 });
        const grade = v.text(body.grade, 'Grade', { max: 50, optional: true });
        const remarks = v.text(body.remarks, 'Remarks', { max: 2000, optional: true });
        const photo = body.photoUrl === undefined ? undefined : image(body.photoUrl, 'Achievement photo');
        const banner = body.bannerUrl === undefined ? undefined : image(body.bannerUrl, 'Banner image');

        await query(
            `UPDATE engagement.achievements SET title = $3, category = $4, level = $5, visibility = $6, award_date = $7, issuer = $8, grade = $9, remarks = $10,
                    photo_file_key = CASE WHEN $11 THEN $12 ELSE photo_file_key END,
                    banner_file_key = CASE WHEN $13 THEN $14 ELSE banner_file_key END
             WHERE tenant_id = $1 AND achievement_id = $2`,
            [context.tenantId, achievementId, title, category, level, visibility, awardDate, issuer, grade, remarks,
                photo !== undefined, photo ?? null, banner !== undefined, banner ?? null]);
        await writeAudit({ query }, {
            tenantId: context.tenantId, actorId: context.actorId, action: 'achievement.updated', entityType: 'achievement', entityId: achievementId,
            details: { title, category, level, visibility, awardDate, photo: photo === undefined ? 'unchanged' : photo ? 'set' : 'removed', banner: banner === undefined ? 'unchanged' : banner ? 'set' : 'removed' },
        });
        return ok(context, { achievementId, updated: true });
    } catch (err) {
        return fail(err, context, req);
    }
}

/** Deletes an achievement (?achievementId=). Its title, student and level are kept in the audit log. */
export async function DELETE(req: NextRequest) {
    const context = await authorize(req, 'students.write');
    if (context instanceof Response) return context;
    try {
        const achievementId = v.uuid(req.nextUrl.searchParams.get('achievementId'), 'Achievement') as string;
        const [current] = await query<{ student_id: string; title: string; level: string; category: string }>(
            'SELECT student_id, title, level, category FROM engagement.achievements WHERE tenant_id = $1 AND achievement_id = $2', [context.tenantId, achievementId]);
        if (!current) return problem(context, req, 404, 'Not Found', 'Achievement not found.');
        await requireStudentInScope(context, current.student_id);
        await query('DELETE FROM engagement.achievements WHERE tenant_id = $1 AND achievement_id = $2', [context.tenantId, achievementId]);
        await writeAudit({ query }, {
            tenantId: context.tenantId, actorId: context.actorId, action: 'achievement.deleted', entityType: 'achievement', entityId: achievementId,
            details: { title: current.title, studentId: current.student_id, level: current.level, category: current.category },
        });
        return ok(context, { achievementId, deleted: true });
    } catch (err) {
        return fail(err, context, req);
    }
}
