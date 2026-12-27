import crypto from 'crypto';
import { query, withTransaction } from '@/lib/db/db';
import { writeAudit } from '@/lib/billing/credit-ledger';

export type IdCardStatus = 'pending' | 'active' | 'expired' | 'suspended' | 'replaced' | 'revoked';

const APPROVED_ENROLLMENT_STATUSES = new Set(['enrolled', 'confirmed', 'active', 'approved']);

interface DbQueryClient {
    query: <T = Record<string, unknown>>(text: string, params?: unknown[]) => Promise<T[]>;
}

export interface AcademyCardBranding {
    tenantId: string;
    academyName: string;
    academySlug: string;
    logoUrl: string | null;
    primaryColor: string;
    secondaryColor: string;
    tagline: string | null;
    academyAddress: string | null;
    academyPhone: string | null;
    signatoryName: string | null;
    signatoryDesignation: string | null;
    signatorySignatureUrl: string | null;
    academicSession: string | null;
}

export interface StudentIdCardRecord {
    cardId: string;
    tenantId: string;
    studentId: string;
    enrollmentId: string | null;
    cardNumber: string;
    verificationToken: string;
    issueDate: string;
    expiryDate: string;
    academicSession: string;
    status: IdCardStatus;
    effectiveStatus: IdCardStatus;
    missingFields: string[];
    version: number;
    replacedByCardId: string | null;
    statusReason: string | null;
    createdAt: string;
    updatedAt: string;
    student: {
        studentId: string;
        fullName: string;
        firstName: string;
        lastName: string;
        enrollmentNumber: string;
        admissionNumber: string;
        photoUrl: string | null;
        status: string;
        branchId: string | null;
        branchName: string | null;
        courseId: string | null;
        courseName: string | null;
        batchId: string | null;
        batchName: string | null;
    };
    branding: AcademyCardBranding;
}

export interface PublicCardVerification {
    valid: boolean;
    cardNumber: string;
    studentName: string;
    studentId: string;
    admissionNumber: string;
    academyName: string;
    academyLogoUrl: string | null;
    primaryColor: string;
    branchName: string | null;
    status: IdCardStatus;
    issueDate: string;
    expiryDate: string;
    academicSession: string;
}

function generateVerificationToken(): string {
    return crypto.randomBytes(24).toString('base64url');
}

function computeAcademicSession(issueDate: Date, orgSession?: string | null): string {
    if (orgSession && orgSession.trim()) return orgSession.trim();
    const year = issueDate.getUTCFullYear();
    const month = issueDate.getUTCMonth() + 1;
    const startYear = month >= 4 ? year : year - 1;
    const endShort = String((startYear + 1) % 100).padStart(2, '0');
    return `${startYear}-${endShort}`;
}

/**
 * An academic session typed by staff: "2026-27", "2026-2027" or "2026", the end year after the start year.
 * Returns undefined when blank (the session is then worked out from the issue date). Throws a 22023 error otherwise.
 */
export function parseAcademicSession(value: unknown): string | undefined {
    const s = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
    if (!s) return undefined;
    const bad = () => Object.assign(new Error('Academic session must look like 2026-27, 2026-2027 or 2026.'), { code: '22023' });
    if (s.length > 40) throw Object.assign(new Error('Academic session must be 40 characters or fewer.'), { code: '22023' });
    const m = /^(\d{4})(?:-(\d{2}|\d{4}))?$/.exec(s);
    if (!m) throw bad();
    const start = Number(m[1]);
    if (start < 2000 || start > 2100) throw bad();
    if (m[2]) {
        // "2099-00" ends in 2100
        let end = Number(m[2]);
        if (m[2].length === 2) {
            end += start - (start % 100);
            if (end <= start) end += 100;
        }
        if (end <= start || end - start > 5) throw bad();
    }
    return s;
}

function computeExpiryDate(issueDate: Date, batchEndDate?: string | null, durationMonths?: number | null): string {
    if (batchEndDate) {
        const parsed = new Date(batchEndDate);
        if (!Number.isNaN(parsed.getTime()) && parsed > issueDate) {
            return parsed.toISOString().slice(0, 10);
        }
    }
    const expiry = new Date(issueDate);
    expiry.setUTCMonth(expiry.getUTCMonth() + Math.max(1, durationMonths || 12));
    return expiry.toISOString().slice(0, 10);
}

function computeEffectiveStatus(status: string, expiryDate: string): IdCardStatus {
    const normalized = status as IdCardStatus;
    if (normalized === 'active' && expiryDate) {
        const today = new Date().toISOString().slice(0, 10);
        if (expiryDate < today) return 'expired';
    }
    return normalized;
}

async function fetchPrimaryStudentContext(db: DbQueryClient, tenantId: string, studentId: string) {
    const [student] = await db.query<{
        student_id: string;
        first_name: string;
        last_name: string;
        enrollment_number: string;
        status: string;
        branch_id: string | null;
        branch_name: string | null;
        profile: Record<string, unknown> | null;
        org_slug: string;
        org_settings: Record<string, unknown> | null;
    }>(
        `SELECT s.student_id, s.first_name, s.last_name, s.enrollment_number, s.status,
                s.branch_id, br.name AS branch_name, s.profile,
                o.slug AS org_slug, o.settings AS org_settings
         FROM academics.students s
         JOIN tenant.organizations o ON o.tenant_id = s.tenant_id
         LEFT JOIN tenant.branches br ON br.branch_id = s.branch_id
         WHERE s.tenant_id = $1 AND s.student_id = $2`,
        [tenantId, studentId]
    );
    if (!student) return null;

    const enrollments = await db.query<{
        enrollment_id: string;
        batch_id: string;
        status: string;
        enrolled_at: string;
        batch_name: string;
        batch_end_date: string | null;
        batch_branch_id: string | null;
        batch_branch_name: string | null;
        course_id: string;
        course_title: string;
        duration_months: number | null;
    }>(
        `SELECT e.enrollment_id, e.batch_id, e.status, e.enrolled_at,
                b.name AS batch_name, b.end_date::text AS batch_end_date,
                b.branch_id AS batch_branch_id, br.name AS batch_branch_name,
                c.course_id, c.title AS course_title, c.duration_months
         FROM academics.enrollments e
         JOIN academics.batches b ON b.batch_id = e.batch_id
         JOIN academics.courses c ON c.course_id = b.course_id
         LEFT JOIN tenant.branches br ON br.branch_id = b.branch_id
         WHERE e.tenant_id = $1 AND e.student_id = $2
         ORDER BY
           CASE WHEN e.status IN ('enrolled', 'confirmed', 'active', 'approved') THEN 0 ELSE 1 END,
           e.enrolled_at DESC`,
        [tenantId, studentId]
    );

    const primaryEnrollment = enrollments[0] ?? null;
    const isApproved = Boolean(primaryEnrollment && APPROVED_ENROLLMENT_STATUSES.has(primaryEnrollment.status.toLowerCase()));
    const photoUrl = typeof student.profile?.photo === 'string' && student.profile.photo.trim()
        ? student.profile.photo.trim()
        : null;

    const missingFields: string[] = [];
    if (!photoUrl) missingFields.push('Student photograph');
    if (!student.first_name?.trim() || !student.last_name?.trim()) missingFields.push('Student full name');
    if (!student.enrollment_number?.trim()) missingFields.push('Student ID');
    if (!primaryEnrollment) {
        missingFields.push('Batch & course enrollment');
    } else if (!isApproved) {
        missingFields.push('Approved enrollment');
    }
    const effectiveBranchName = primaryEnrollment?.batch_branch_name || student.branch_name;
    if (!effectiveBranchName) missingFields.push('Branch assignment');

    return {
        student,
        primaryEnrollment,
        isApproved,
        photoUrl,
        missingFields,
    };
}

function buildCardNumber(slug: string, enrollmentNumber: string, version: number): string {
    const cleanSlug = (slug || 'CLS').replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 4) || 'CLS';
    const cleanEnr = (enrollmentNumber || 'STU').replace(/[^a-zA-Z0-9-]/g, '').toUpperCase();
    return version > 1 ? `IDC-${cleanSlug}-${cleanEnr}-V${version}` : `IDC-${cleanSlug}-${cleanEnr}`;
}

/**
 * Automatically or manually creates/updates the student's primary Digital ID Card.
 * Prevents duplicate active cards and keeps cards Pending if required details (like photo) are missing.
 */
export async function ensureStudentIdCard(
    tenantId: string,
    studentId: string,
    actorId: string | null,
    options: { mode?: 'auto' | 'manual' | 'replace'; reason?: string; customExpiryDate?: string; academicSession?: string } = {}
): Promise<{ card: StudentIdCardRecord | null; created: boolean; skippedReason?: string }> {
    const mode = options.mode ?? 'auto';

    const cardId = await withTransaction(async tx => {
        const ctx = await fetchPrimaryStudentContext(tx, tenantId, studentId);
        if (!ctx) throw Object.assign(new Error('Student not found.'), { code: 'P0002' });

        if (mode === 'auto' && !ctx.isApproved) {
            return { cardId: null, created: false, skippedReason: 'Enrollment is not approved yet.' };
        }

        if (ctx.student.status === 'withdrawn' || ctx.student.status === 'inactive') {
            if (mode === 'auto') {
                return { cardId: null, created: false, skippedReason: `Student status is ${ctx.student.status}.` };
            }
        }

        const existingCards = await tx.query<{
            card_id: string;
            status: string;
            version: number;
            issue_date: string;
            expiry_date: string;
        }>(
            `SELECT card_id, status, version, issue_date::text, expiry_date::text
             FROM academics.student_id_cards
             WHERE tenant_id = $1 AND student_id = $2
             ORDER BY version DESC, created_at DESC`,
            [tenantId, studentId]
        );

        const currentCard = existingCards.find(c => c.status !== 'replaced' && c.status !== 'revoked');
        const maxVersion = existingCards.reduce((m, c) => Math.max(m, c.version), 0);

        const now = new Date();
        const issueDate = now.toISOString().slice(0, 10);
        const orgSession = typeof ctx.student.org_settings?.academicSession === 'string'
            ? ctx.student.org_settings.academicSession
            : null;
        const academicSession = options.academicSession?.trim() || computeAcademicSession(now, orgSession);
        const expiryDate = options.customExpiryDate?.trim()
            || computeExpiryDate(now, ctx.primaryEnrollment?.batch_end_date, ctx.primaryEnrollment?.duration_months);

        const nextStatus: IdCardStatus = ctx.missingFields.length === 0 ? 'active' : 'pending';

        if (mode !== 'replace' && currentCard) {
            // Update existing card in place (prevent duplicate active/pending cards)
            const preservedStatus = currentCard.status === 'suspended' ? 'suspended' : nextStatus;
            await tx.query(
                `UPDATE academics.student_id_cards
                 SET enrollment_id = $3,
                     academic_session = $4,
                     expiry_date = COALESCE($5::date, expiry_date),
                     status = $6,
                     missing_fields = $7::jsonb,
                     status_reason = COALESCE($8, status_reason),
                     updated_at = clock_timestamp()
                 WHERE card_id = $1 AND tenant_id = $2`,
                [
                    currentCard.card_id,
                    tenantId,
                    ctx.primaryEnrollment?.enrollment_id ?? null,
                    academicSession,
                    options.customExpiryDate?.trim() || null,
                    preservedStatus,
                    JSON.stringify(ctx.missingFields),
                    options.reason ?? null,
                ]
            );
            return { cardId: currentCard.card_id, created: false };
        }

        const nextVersion = maxVersion + 1;
        const cardNumber = buildCardNumber(ctx.student.org_slug, ctx.student.enrollment_number, nextVersion);
        const token = generateVerificationToken();

        const [inserted] = await tx.query<{ card_id: string }>(
            `INSERT INTO academics.student_id_cards (
                tenant_id, student_id, enrollment_id, card_number, verification_token,
                issue_date, expiry_date, academic_session, status, missing_fields,
                version, status_reason, created_by
            ) VALUES ($1, $2, $3, $4, $5, $6::date, $7::date, $8, $9, $10::jsonb, $11, $12, $13)
            RETURNING card_id`,
            [
                tenantId,
                studentId,
                ctx.primaryEnrollment?.enrollment_id ?? null,
                cardNumber,
                token,
                issueDate,
                expiryDate,
                academicSession,
                nextStatus,
                JSON.stringify(ctx.missingFields),
                nextVersion,
                options.reason ?? (mode === 'replace' ? 'Replaced lost/damaged card' : null),
                actorId,
            ]
        );

        if (mode === 'replace' && existingCards.length > 0) {
            await tx.query(
                `UPDATE academics.student_id_cards
                 SET status = 'replaced',
                     replaced_by_card_id = $3,
                     status_reason = COALESCE($4, 'Replaced by newer card version'),
                     updated_at = clock_timestamp()
                 WHERE tenant_id = $1 AND student_id = $2 AND card_id <> $3 AND status IN ('active', 'pending', 'suspended', 'expired')`,
                [tenantId, studentId, inserted.card_id, options.reason ?? null]
            );
        }

        await writeAudit(tx, {
            tenantId,
            actorId: actorId ?? studentId,
            action: mode === 'replace' ? 'id_card.replaced' : 'id_card.generated',
            entityType: 'student_id_card',
            entityId: inserted.card_id,
            details: { studentId, cardNumber, version: nextVersion, status: nextStatus, missingFields: ctx.missingFields },
        });

        return { cardId: inserted.card_id, created: true };
    });

    if (!cardId.cardId) {
        return { card: null, created: false, skippedReason: cardId.skippedReason };
    }

    const cards = await listStudentIdCards(tenantId, { cardId: cardId.cardId });
    return { card: cards[0] ?? null, created: cardId.created };
}

/**
 * Syncs existing ID card when student profile, photo, transfer, or withdrawal status changes.
 */
export async function syncIdCardOnStudentChange(tenantId: string, studentId: string, actorId: string | null) {
    const [existing] = await query<{ card_id: string; status: string }>(
        `SELECT card_id, status FROM academics.student_id_cards
         WHERE tenant_id = $1 AND student_id = $2 AND status NOT IN ('replaced', 'revoked')
         ORDER BY version DESC LIMIT 1`,
        [tenantId, studentId]
    );
    if (!existing) return;

    const ctx = await fetchPrimaryStudentContext({ query }, tenantId, studentId);
    if (!ctx) return;

    if (ctx.student.status === 'withdrawn' || ctx.student.status === 'inactive') {
        await query(
            `UPDATE academics.student_id_cards
             SET status = 'suspended', status_reason = $3, updated_at = clock_timestamp()
             WHERE card_id = $1 AND tenant_id = $2 AND status IN ('active', 'pending')`,
            [existing.card_id, tenantId, `Student marked ${ctx.student.status}`]
        );
        return;
    }

    const nextStatus = existing.status === 'suspended' ? 'suspended' : (ctx.missingFields.length === 0 ? 'active' : 'pending');
    await query(
        `UPDATE academics.student_id_cards
         SET enrollment_id = $3,
             status = $4,
             missing_fields = $5::jsonb,
             updated_at = clock_timestamp()
         WHERE card_id = $1 AND tenant_id = $2`,
        [existing.card_id, tenantId, ctx.primaryEnrollment?.enrollment_id ?? null, nextStatus, JSON.stringify(ctx.missingFields)]
    );
}

export async function updateIdCardStatus(
    tenantId: string,
    cardId: string,
    status: 'active' | 'suspended' | 'revoked' | 'expired',
    actorId: string,
    reason?: string
): Promise<StudentIdCardRecord | null> {
    await withTransaction(async tx => {
        const [card] = await tx.query<{ card_id: string; student_id: string; status: string }>(
            `SELECT card_id, student_id, status FROM academics.student_id_cards WHERE card_id = $1 AND tenant_id = $2 FOR UPDATE`,
            [cardId, tenantId]
        );
        if (!card) throw Object.assign(new Error('ID card not found.'), { code: 'P0002' });
        if (card.status === 'replaced') {
            throw Object.assign(new Error('Replaced cards cannot change status.'), { code: '22023' });
        }

        if (status === 'active') {
            const ctx = await fetchPrimaryStudentContext(tx, tenantId, card.student_id);
            if (ctx && ctx.missingFields.length > 0) {
                throw Object.assign(
                    new Error(`Cannot activate ID card. Missing: ${ctx.missingFields.join(', ')}.`),
                    { code: '22023' }
                );
            }
        }

        await tx.query(
            `UPDATE academics.student_id_cards
             SET status = $3, status_reason = COALESCE($4, status_reason), updated_at = clock_timestamp()
             WHERE card_id = $1 AND tenant_id = $2`,
            [cardId, tenantId, status, reason ?? null]
        );

        await writeAudit(tx, {
            tenantId,
            actorId,
            action: `id_card.${status}`,
            entityType: 'student_id_card',
            entityId: cardId,
            details: { previousStatus: card.status, nextStatus: status, reason: reason ?? null },
        });
    });

    const cards = await listStudentIdCards(tenantId, { cardId });
    return cards[0] ?? null;
}

export async function listStudentIdCards(
    tenantId: string,
    filters: {
        cardId?: string;
        studentId?: string;
        studentIds?: string[];
        branchId?: string;
        courseId?: string;
        batchId?: string;
        academicSession?: string;
        status?: string;
        q?: string;
        includeHistory?: boolean;
    } = {}
): Promise<StudentIdCardRecord[]> {
    const params: unknown[] = [tenantId];
    const where: string[] = ['c.tenant_id = $1'];

    if (!filters.includeHistory && !filters.cardId && !filters.studentId) {
        where.push(`c.status <> 'replaced'`);
    }
    if (filters.cardId) {
        params.push(filters.cardId);
        where.push(`c.card_id = $${params.length}`);
    }
    if (filters.studentId) {
        params.push(filters.studentId);
        where.push(`c.student_id = $${params.length}`);
    }
    if (filters.studentIds) {
        if (filters.studentIds.length === 0) return [];
        params.push(filters.studentIds);
        where.push(`c.student_id = ANY($${params.length}::uuid[])`);
    }
    if (filters.branchId && filters.branchId !== 'all') {
        params.push(filters.branchId);
        where.push(`COALESCE(b.branch_id, s.branch_id) = $${params.length}`);
    }
    if (filters.courseId && filters.courseId !== 'all') {
        params.push(filters.courseId);
        where.push(`co.course_id = $${params.length}`);
    }
    if (filters.batchId && filters.batchId !== 'all') {
        params.push(filters.batchId);
        where.push(`b.batch_id = $${params.length}`);
    }
    if (filters.academicSession && filters.academicSession !== 'all') {
        params.push(filters.academicSession);
        where.push(`c.academic_session = $${params.length}`);
    }
    if (filters.q && filters.q.trim()) {
        params.push(`%${filters.q.trim()}%`);
        const p = `$${params.length}`;
        where.push(`(s.first_name ILIKE ${p} OR s.last_name ILIKE ${p} OR (s.first_name || ' ' || s.last_name) ILIKE ${p} OR s.enrollment_number ILIKE ${p} OR COALESCE(s.profile->>'admissionNumber', '') ILIKE ${p} OR c.card_number ILIKE ${p})`);
    }

    const rows = await query<{
        card_id: string;
        tenant_id: string;
        student_id: string;
        enrollment_id: string | null;
        card_number: string;
        verification_token: string;
        issue_date: string;
        expiry_date: string;
        academic_session: string | null;
        status: IdCardStatus;
        missing_fields: string[] | null;
        version: number;
        replaced_by_card_id: string | null;
        status_reason: string | null;
        created_at: string;
        updated_at: string;
        first_name: string;
        last_name: string;
        enrollment_number: string;
        student_status: string;
        student_profile: Record<string, unknown> | null;
        effective_branch_id: string | null;
        branch_name: string | null;
        course_id: string | null;
        course_name: string | null;
        batch_id: string | null;
        batch_name: string | null;
        org_name: string;
        org_slug: string;
        org_branding: Record<string, unknown> | null;
        org_settings: Record<string, unknown> | null;
        primary_branch_address: string | null;
        primary_branch_phone: string | null;
    }>(
        `SELECT c.card_id, c.tenant_id, c.student_id, c.enrollment_id, c.card_number, c.verification_token,
                c.issue_date::text, c.expiry_date::text, c.academic_session, c.status, c.missing_fields,
                c.version, c.replaced_by_card_id, c.status_reason, c.created_at::text, c.updated_at::text,
                s.first_name, s.last_name, s.enrollment_number, s.status AS student_status, s.profile AS student_profile,
                COALESCE(b.branch_id, s.branch_id) AS effective_branch_id,
                COALESCE(br_b.name, br_s.name) AS branch_name,
                co.course_id, co.title AS course_name,
                b.batch_id, b.name AS batch_name,
                o.name AS org_name, o.slug AS org_slug, o.branding AS org_branding, o.settings AS org_settings,
                pb.address AS primary_branch_address, pb.phone AS primary_branch_phone
         FROM academics.student_id_cards c
         JOIN academics.students s ON s.student_id = c.student_id
         JOIN tenant.organizations o ON o.tenant_id = c.tenant_id
         LEFT JOIN academics.enrollments e ON e.enrollment_id = c.enrollment_id
         LEFT JOIN academics.batches b ON b.batch_id = e.batch_id
         LEFT JOIN academics.courses co ON co.course_id = b.course_id
         LEFT JOIN tenant.branches br_b ON br_b.branch_id = b.branch_id
         LEFT JOIN tenant.branches br_s ON br_s.branch_id = s.branch_id
         LEFT JOIN LATERAL (
             SELECT address, phone FROM tenant.branches
             WHERE tenant_id = o.tenant_id AND is_active = true
             ORDER BY is_primary DESC, created_at ASC LIMIT 1
         ) pb ON true
         WHERE ${where.join(' AND ')}
         ORDER BY c.updated_at DESC, c.version DESC`,
        params
    );

    const mapped: StudentIdCardRecord[] = rows.map(r => {
        const b = r.org_branding ?? {};
        const set = r.org_settings ?? {};
        const sp = r.student_profile ?? {};
        const effectiveStatus = computeEffectiveStatus(r.status, r.expiry_date);
        const admissionNumber = typeof sp.admissionNumber === 'string' && sp.admissionNumber.trim()
            ? sp.admissionNumber.trim()
            : r.enrollment_number;

        return {
            cardId: r.card_id,
            tenantId: r.tenant_id,
            studentId: r.student_id,
            enrollmentId: r.enrollment_id,
            cardNumber: r.card_number,
            verificationToken: r.verification_token,
            issueDate: r.issue_date,
            expiryDate: r.expiry_date,
            academicSession: r.academic_session || computeAcademicSession(new Date(r.issue_date)),
            status: r.status,
            effectiveStatus,
            missingFields: Array.isArray(r.missing_fields) ? r.missing_fields : [],
            version: r.version,
            replacedByCardId: r.replaced_by_card_id,
            statusReason: r.status_reason,
            createdAt: r.created_at,
            updatedAt: r.updated_at,
            student: {
                studentId: r.student_id,
                fullName: `${r.first_name} ${r.last_name}`.trim(),
                firstName: r.first_name,
                lastName: r.last_name,
                enrollmentNumber: r.enrollment_number,
                admissionNumber,
                photoUrl: typeof sp.photo === 'string' && sp.photo.trim() ? sp.photo.trim() : null,
                status: r.student_status,
                branchId: r.effective_branch_id,
                branchName: r.branch_name,
                courseId: r.course_id,
                courseName: r.course_name,
                batchId: r.batch_id,
                batchName: r.batch_name,
            },
            branding: {
                tenantId: r.tenant_id,
                academyName: r.org_name,
                academySlug: r.org_slug,
                logoUrl: typeof b.logoUrl === 'string' && b.logoUrl.trim() ? b.logoUrl.trim() : null,
                primaryColor: typeof b.primaryColor === 'string' && b.primaryColor.trim() ? b.primaryColor.trim() : '#1E3A8A',
                secondaryColor: typeof b.secondaryColor === 'string' && b.secondaryColor.trim() ? b.secondaryColor.trim() : '#0F172A',
                tagline: typeof b.tagline === 'string' && b.tagline.trim() ? b.tagline.trim() : null,
                academyAddress: (typeof b.academyAddress === 'string' && b.academyAddress.trim())
                    || r.primary_branch_address
                    || (typeof set.city === 'string' && set.city.trim() ? set.city.trim() : null),
                academyPhone: (typeof b.academyPhone === 'string' && b.academyPhone.trim())
                    || (typeof set.phone === 'string' && set.phone.trim() ? set.phone.trim() : null)
                    || r.primary_branch_phone,
                signatoryName: typeof b.signatoryName === 'string' && b.signatoryName.trim() ? b.signatoryName.trim() : null,
                signatoryDesignation: typeof b.signatoryDesignation === 'string' && b.signatoryDesignation.trim() ? b.signatoryDesignation.trim() : null,
                signatorySignatureUrl: typeof b.signatorySignatureUrl === 'string' && b.signatorySignatureUrl.trim() ? b.signatorySignatureUrl.trim() : null,
                academicSession: typeof set.academicSession === 'string' && set.academicSession.trim() ? set.academicSession.trim() : null,
            },
        };
    });

    if (filters.status && filters.status !== 'all') {
        return mapped.filter(c => c.effectiveStatus === filters.status);
    }
    return mapped;
}

export async function verifyIdCardByToken(token: string): Promise<PublicCardVerification | null> {
    const clean = token.trim();
    if (!clean) return null;

    const [row] = await query<{
        card_number: string;
        issue_date: string;
        expiry_date: string;
        academic_session: string | null;
        status: IdCardStatus;
        first_name: string;
        last_name: string;
        enrollment_number: string;
        student_profile: Record<string, unknown> | null;
        branch_name: string | null;
        org_name: string;
        org_branding: Record<string, unknown> | null;
    }>(
        `SELECT c.card_number, c.issue_date::text, c.expiry_date::text, c.academic_session, c.status,
                s.first_name, s.last_name, s.enrollment_number, s.profile AS student_profile,
                COALESCE(br_b.name, br_s.name) AS branch_name,
                o.name AS org_name, o.branding AS org_branding
         FROM academics.student_id_cards c
         JOIN academics.students s ON s.student_id = c.student_id
         JOIN tenant.organizations o ON o.tenant_id = c.tenant_id
         LEFT JOIN academics.enrollments e ON e.enrollment_id = c.enrollment_id
         LEFT JOIN academics.batches b ON b.batch_id = e.batch_id
         LEFT JOIN tenant.branches br_b ON br_b.branch_id = b.branch_id
         LEFT JOIN tenant.branches br_s ON br_s.branch_id = s.branch_id
         WHERE c.verification_token = $1
         LIMIT 1`,
        [clean]
    );
    if (!row) return null;

    const effectiveStatus = computeEffectiveStatus(row.status, row.expiry_date);
    const sp = row.student_profile ?? {};
    const b = row.org_branding ?? {};
    const admissionNumber = typeof sp.admissionNumber === 'string' && sp.admissionNumber.trim()
        ? sp.admissionNumber.trim()
        : row.enrollment_number;

    return {
        valid: effectiveStatus === 'active',
        cardNumber: row.card_number,
        studentName: `${row.first_name} ${row.last_name}`.trim(),
        studentId: row.enrollment_number,
        admissionNumber,
        academyName: row.org_name,
        academyLogoUrl: typeof b.logoUrl === 'string' && b.logoUrl.trim() ? b.logoUrl.trim() : null,
        primaryColor: typeof b.primaryColor === 'string' && b.primaryColor.trim() ? b.primaryColor.trim() : '#1E3A8A',
        branchName: row.branch_name,
        status: effectiveStatus,
        issueDate: row.issue_date,
        expiryDate: row.expiry_date,
        academicSession: row.academic_session || computeAcademicSession(new Date(row.issue_date)),
    };
}
