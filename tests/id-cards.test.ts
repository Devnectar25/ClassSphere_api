import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';

delete process.env.DATABASE_URL;
process.env.DATABASE_DIR = 'memory://';
process.env.AUTH_SECRET = 'test-secret-for-session-tokens-0123456789';

const { NextRequest } = await import('next/server');
const { query, closeDb } = await import('@/lib/db/db');
const { applyScripts } = await import('../database/migrate.ts');
const { signToken, hashPassword } = await import('@/lib/auth');
const studentsApi = await import('@/app/api/v1/students/route');
const idCardsApi = await import('@/app/api/v1/id-cards/route');
const verifyApi = await import('@/app/api/v1/id-cards/verify/route');
const portalApi = await import('@/app/api/v1/portal/route');
const achievementsApi = await import('@/app/api/v1/achievements/route');

before(async () => {
    await applyScripts(['migrations', 'functions']);
});

after(async () => {
    await closeDb();
});

type Json = Record<string, any>;
const PHOTO_1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const LOGO_A = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mP8z8BQzwAEjFAMAAJGAf8B1g==';
const LOGO_B = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mNk+M9QDwAEfQEA';

async function must(res: Response) {
    const body = await res.json();
    assert.ok(res.ok, `${res.status}: ${body.detail || body.message || JSON.stringify(body)}`);
    return body.data ?? body;
}

function call(
    handler: (req: InstanceType<typeof NextRequest>) => Promise<Response>,
    path: string,
    method: string,
    actor: { id: string; role: string; tenantId?: string; branchId?: string | null } | null,
    body?: unknown
) {
    const headers: Record<string, string> = {};
    if (actor) {
        headers.authorization = `Bearer ${signToken({
            sub: actor.id,
            name: 'Test Actor',
            tid: actor.tenantId ?? null,
            role: actor.role as never,
            bid: actor.branchId ?? null,
            pa: false,
        })}`;
    }
    if (body !== undefined) headers['content-type'] = 'application/json';
    return handler(new NextRequest(`http://localhost:4000/api/v1/${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
    }));
}

async function seedAcademy(slug: string, name: string, logoUrl: string | null, primaryColor: string) {
    const [{ tenant_id: tenantId }] = await query<{ tenant_id: string }>(
        `INSERT INTO tenant.organizations (name, slug, status, branding, settings)
         VALUES ($1, $2, 'active', $3::jsonb, $4::jsonb)
         RETURNING tenant_id`,
        [
            name,
            slug,
            JSON.stringify({
                logoUrl,
                primaryColor,
                secondaryColor: '#0F172A',
                academyAddress: `${name} Campus`,
                academyPhone: '+91 9876500000',
                signatoryName: 'Dr. Director',
                signatoryDesignation: 'Principal',
            }),
            JSON.stringify({ academicSession: '2026-27' }),
        ]
    );

    await query(
        `INSERT INTO platform.subscriptions (tenant_id, plan_tier, max_seats, max_branches, status)
         VALUES ($1, (SELECT plan_tier FROM platform.plans ORDER BY plan_tier LIMIT 1), 100, 10, 'active')`,
        [tenantId]
    );

    const [{ user_id: adminId }] = await query<{ user_id: string }>(
        `INSERT INTO identity_app.users (email, password_hash, full_name, is_active)
         VALUES ($1, $2, $3, true) RETURNING user_id`,
        [`admin-${slug}@test.com`, hashPassword('Password123!'), `${name} Admin`]
    );

    await query(
        `INSERT INTO tenant.memberships (tenant_id, user_id, role, is_active)
         VALUES ($1, $2, 'TenantAdmin', true)`,
        [tenantId, adminId]
    );

    const [{ branch_id: branchId }] = await query<{ branch_id: string }>(
        `INSERT INTO tenant.branches (tenant_id, name, code, is_primary, is_active)
         VALUES ($1, 'Main Campus', 'MAIN', true, true) RETURNING branch_id`,
        [tenantId]
    );

    const [{ course_id: course1Id }] = await query<{ course_id: string }>(
        `INSERT INTO academics.courses (tenant_id, branch_id, title, code, category, duration_months, tuition_amount)
         VALUES ($1, $2, 'Computer Science', 'CS101', 'Technology', 12, 10000) RETURNING course_id`,
        [tenantId, branchId]
    );

    const [{ course_id: course2Id }] = await query<{ course_id: string }>(
        `INSERT INTO academics.courses (tenant_id, branch_id, title, code, category, duration_months, tuition_amount)
         VALUES ($1, $2, 'Data Science', 'DS201', 'Technology', 12, 12000) RETURNING course_id`,
        [tenantId, branchId]
    );

    const [{ batch_id: batch1Id }] = await query<{ batch_id: string }>(
        `INSERT INTO academics.batches (tenant_id, course_id, branch_id, name, start_date, end_date, capacity, status)
         VALUES ($1, $2, $3, 'Morning Batch', CURRENT_DATE, CURRENT_DATE + INTERVAL '1 year', 30, 'active') RETURNING batch_id`,
        [tenantId, course1Id, branchId]
    );

    const [{ batch_id: batch2Id }] = await query<{ batch_id: string }>(
        `INSERT INTO academics.batches (tenant_id, course_id, branch_id, name, start_date, end_date, capacity, status)
         VALUES ($1, $2, $3, 'Evening Batch', CURRENT_DATE, CURRENT_DATE + INTERVAL '1 year', 30, 'active') RETURNING batch_id`,
        [tenantId, course2Id, branchId]
    );

    return { tenantId, adminId, branchId, course1Id, course2Id, batch1Id, batch2Id };
}

test('Digital Student ID Card lifecycle across 3 academies', async () => {
    const acadA = await seedAcademy('alpha-acad', 'Alpha Academy', LOGO_A, '#1E3A8A');
    const acadB = await seedAcademy('beta-acad', 'Beta Academy', LOGO_B, '#047857');
    const acadC = await seedAcademy('gamma-acad', 'Gamma Academy', null, '#7C3AED');

    const adminA = { id: acadA.adminId, role: 'TenantAdmin', tenantId: acadA.tenantId };
    const adminB = { id: acadB.adminId, role: 'TenantAdmin', tenantId: acadB.tenantId };
    const adminC = { id: acadC.adminId, role: 'TenantAdmin', tenantId: acadC.tenantId };

    // 1. Create student with photo + approved enrollment in Academy A -> auto-generates Active card with Academy A logo
    const createdA1 = await must(await call(studentsApi.POST, 'students', 'POST', adminA, {
        firstName: 'Aarav',
        lastName: 'Sharma',
        email: 'aarav@alpha.test',
        phone: '+919876543210',
        branchId: acadA.branchId,
        courseId: acadA.course1Id,
        batchId: acadA.batch1Id,
        photo: PHOTO_1,
        guardian: {
            mode: 'new',
            firstName: 'Ramesh',
            lastName: 'Sharma',
            email: 'ramesh@alpha.test',
            phone: '+919876543211',
            createLogin: true,
        },
    }));

    const listA = await must(await call(idCardsApi.GET, 'id-cards', 'GET', adminA));
    assert.equal(listA.cards.length, 1);
    const cardA1 = listA.cards[0];
    assert.equal(cardA1.effectiveStatus, 'active');
    assert.equal(cardA1.branding.academyName, 'Alpha Academy');
    assert.equal(cardA1.branding.logoUrl, LOGO_A);
    assert.equal(cardA1.student.fullName, 'Aarav Sharma');
    assert.equal(cardA1.student.courseName, 'Computer Science');
    assert.equal(cardA1.student.batchName, 'Morning Batch');
    assert.equal(cardA1.student.branchName, 'Main Campus');

    // 2. Duplicate prevention: triggering generate again does not create duplicate active card
    await must(await call(idCardsApi.POST, 'id-cards', 'POST', adminA, {
        action: 'generate',
        studentId: createdA1.studentId,
    }));
    const listAAfterDup = await must(await call(idCardsApi.GET, 'id-cards', 'GET', adminA));
    assert.equal(listAAfterDup.cards.length, 1);

    // 3. Missing photograph -> Pending card, then upload photo -> promotes to Active
    const createdA2 = await must(await call(studentsApi.POST, 'students', 'POST', adminA, {
        firstName: 'Meera',
        lastName: 'Patel',
        email: 'meera@alpha.test',
        phone: '+919876543212',
        branchId: acadA.branchId,
        courseId: acadA.course1Id,
        batchId: acadA.batch1Id,
    }));
    const listA2 = await must(await call(idCardsApi.GET, `id-cards?studentId=${createdA2.studentId}`, 'GET', adminA));
    assert.equal(listA2.cards[0].effectiveStatus, 'pending');
    assert.ok(listA2.cards[0].missingFields.includes('Student photograph'));

    await must(await call(studentsApi.PUT, 'students', 'PUT', adminA, {
        studentId: createdA2.studentId,
        firstName: 'Meera',
        lastName: 'Patel',
        email: 'meera@alpha.test',
        phone: '+919876543212',
        status: 'active',
        photo: PHOTO_1,
    }));
    const listA2Active = await must(await call(idCardsApi.GET, `id-cards?studentId=${createdA2.studentId}`, 'GET', adminA));
    assert.equal(listA2Active.cards[0].effectiveStatus, 'active');

    // 4. Bulk generation for Academy B (1 with photo, 1 without photo)
    const createdB1 = await must(await call(studentsApi.POST, 'students', 'POST', adminB, {
        firstName: 'Kabir',
        lastName: 'Verma',
        email: 'kabir@beta.test',
        phone: '+919876543213',
        branchId: acadB.branchId,
        courseId: acadB.course1Id,
        batchId: acadB.batch1Id,
        photo: PHOTO_1,
    }));
    const createdB2 = await must(await call(studentsApi.POST, 'students', 'POST', adminB, {
        firstName: 'Zoya',
        lastName: 'Khan',
        email: 'zoya@beta.test',
        phone: '+919876543214',
        branchId: acadB.branchId,
        courseId: acadB.course1Id,
        batchId: acadB.batch1Id,
    }));
    // Remove active card for B1 briefly to test bulk generation
    await query(`DELETE FROM academics.student_id_cards WHERE tenant_id = $1 AND student_id = $2`, [acadB.tenantId, createdB1.studentId]);

    const bulkB = await must(await call(idCardsApi.POST, 'id-cards', 'POST', adminB, {
        action: 'bulk',
        branchId: acadB.branchId,
        courseId: acadB.course1Id,
        batchId: acadB.batch1Id,
    }));
    assert.equal(bulkB.generatedCount, 1);
    assert.equal(bulkB.skippedCount, 1);
    assert.equal(bulkB.skippedStudents[0].studentId, createdB2.studentId);
    assert.equal(bulkB.cards[0].branding.logoUrl, LOGO_B);

    // 5. Academy C without logo uses null logo fallback cleanly
    await must(await call(studentsApi.POST, 'students', 'POST', adminC, {
        firstName: 'Riya',
        lastName: 'Nair',
        email: 'riya@gamma.test',
        phone: '+919876543215',
        branchId: acadC.branchId,
        courseId: acadC.course1Id,
        batchId: acadC.batch1Id,
        photo: PHOTO_1,
    }));
    const listC = await must(await call(idCardsApi.GET, 'id-cards', 'GET', adminC));
    assert.equal(listC.cards[0].branding.academyName, 'Gamma Academy');
    assert.equal(listC.cards[0].branding.logoUrl, null);

    // 6. Multi-academy tenant isolation
    assert.ok(listA.cards.every((c: Json) => c.tenantId === acadA.tenantId));
    assert.equal((await call(idCardsApi.GET, `id-cards?studentId=${createdB1.studentId}`, 'GET', adminA)).status, 200);
    const crossList = await must(await call(idCardsApi.GET, `id-cards?studentId=${createdB1.studentId}`, 'GET', adminA));
    assert.equal(crossList.cards.length, 0);

    // 7. QR verification + Replacement invalidates old token + Suspension/Revocation
    const verifyOk = await must(await call(verifyApi.GET, `id-cards/verify?token=${encodeURIComponent(cardA1.verificationToken)}`, 'GET', null));
    assert.equal(verifyOk.valid, true);
    assert.equal(verifyOk.studentName, 'Aarav Sharma');
    assert.equal(verifyOk.academyName, 'Alpha Academy');

    const replaced = await must(await call(idCardsApi.POST, 'id-cards', 'POST', adminA, {
        action: 'replace',
        studentId: createdA1.studentId,
        reason: 'Lost card',
    }));
    assert.equal(replaced.card.version, 2);
    assert.notEqual(replaced.card.verificationToken, cardA1.verificationToken);

    const verifyOldAfterReplace = await must(await call(verifyApi.GET, `id-cards/verify?token=${encodeURIComponent(cardA1.verificationToken)}`, 'GET', null));
    assert.equal(verifyOldAfterReplace.valid, false);
    assert.equal(verifyOldAfterReplace.status, 'replaced');

    const verifyNew = await must(await call(verifyApi.GET, `id-cards/verify?token=${encodeURIComponent(replaced.card.verificationToken)}`, 'GET', null));
    assert.equal(verifyNew.valid, true);

    // Suspend & Revoke
    const suspended = await must(await call(idCardsApi.PATCH, 'id-cards', 'PATCH', adminA, {
        cardId: replaced.card.cardId,
        status: 'suspended',
        reason: 'Fee hold',
    }));
    assert.equal(suspended.card.effectiveStatus, 'suspended');
    const verifySuspended = await must(await call(verifyApi.GET, `id-cards/verify?token=${encodeURIComponent(replaced.card.verificationToken)}`, 'GET', null));
    assert.equal(verifySuspended.valid, false);
    assert.equal(verifySuspended.status, 'suspended');

    const reactivated = await must(await call(idCardsApi.PATCH, 'id-cards', 'PATCH', adminA, {
        cardId: replaced.card.cardId,
        status: 'active',
    }));
    assert.equal(reactivated.card.effectiveStatus, 'active');

    // 8. Guardian Portal access & authorization
    const [{ user_id: guardianUserId }] = await query<{ user_id: string }>(
        `SELECT user_id FROM academics.guardians WHERE tenant_id = $1 AND email = 'ramesh@alpha.test'`,
        [acadA.tenantId]
    );
    const guardianActor = { id: guardianUserId, role: 'Guardian', tenantId: acadA.tenantId };
    const guardianCards = await must(await call(idCardsApi.GET, 'id-cards', 'GET', guardianActor));
    assert.equal(guardianCards.cards.length, 1);
    assert.equal(guardianCards.cards[0].studentId, createdA1.studentId);
    assert.equal((await call(idCardsApi.GET, `id-cards?studentId=${createdA2.studentId}`, 'GET', guardianActor)).status, 403);

    // An achievement photo uploaded by the academy is shown in the portal; private ones are not sent at all
    await query(
        `INSERT INTO engagement.achievements (tenant_id, student_id, title, category, level, visibility, award_date, issuer, photo_file_key, banner_file_key)
         VALUES ($1, $2, 'Football Champion', 'Competition', 'National', 'public', CURRENT_DATE, 'VIP Member', $3, $4),
                ($1, $2, 'Hidden Award', 'Competition', 'Institute', 'private', CURRENT_DATE, 'Coach', $3, NULL)`,
        [acadA.tenantId, createdA1.studentId, PHOTO_1, LOGO_A]);

    const portalRes = await must(await call(portalApi.GET, 'portal', 'GET', guardianActor));
    assert.equal(portalRes.wards[0].idCard.cardNumber, replaced.card.cardNumber);
    const champion = portalRes.wards[0].distinctions.find((d: Json) => d.title === 'Football Champion');
    assert.equal(champion?.photoUrl, PHOTO_1, 'the photo is returned with the achievement');
    assert.equal(champion?.bannerUrl, LOGO_A, 'and its banner');
    assert.ok(!portalRes.wards[0].distinctions.some((d: Json) => d.title === 'Hidden Award'), 'private achievements stay hidden');
    const onBoard = portalRes.achievementBoard.find((b: Json) => b.title === 'Football Champion');
    if (onBoard) assert.equal(onBoard.photoUrl, PHOTO_1);

    // Editing an achievement: fields, banner set / removed, photo kept when left out; checks and scope
    const [{ achievement_id: champId }] = await query<{ achievement_id: string }>(
        `SELECT achievement_id FROM engagement.achievements WHERE tenant_id = $1 AND title = 'Football Champion'`, [acadA.tenantId]);
    const edit = (body: Json, actor: { id: string; role: string; tenantId?: string } = adminA) => call(achievementsApi.PUT, 'achievements', 'PUT', actor, {
        achievementId: champId, title: 'Football Champion 2026', category: 'Competition', level: 'State', visibility: 'public',
        awardDate: '2026-01-15', issuer: 'District FA', grade: 'Gold', remarks: 'Captain', ...body });
    await must(await edit({ bannerUrl: LOGO_B }));
    let [row] = await query<{ title: string; level: string; banner_file_key: string | null; photo_file_key: string | null }>(
        'SELECT title, level, banner_file_key, photo_file_key FROM engagement.achievements WHERE achievement_id = $1', [champId]);
    assert.deepEqual([row.title, row.level, row.banner_file_key, row.photo_file_key], ['Football Champion 2026', 'State', LOGO_B, PHOTO_1]);
    await must(await edit({ bannerUrl: '' }));
    [row] = await query('SELECT title, level, banner_file_key, photo_file_key FROM engagement.achievements WHERE achievement_id = $1', [champId]);
    assert.equal(row.banner_file_key, null, 'banner removed');
    assert.equal(row.photo_file_key, PHOTO_1, 'photo kept when not sent');
    assert.equal((await edit({ bannerUrl: 'data:image/svg+xml;base64,PHN2Zz4=' })).status, 400, 'only PNG/JPG/WebP/GIF');
    assert.equal((await edit({ awardDate: '2099-01-01' })).status, 400, 'no future award date');
    assert.equal((await edit({ level: 'Galactic' })).status, 400, 'known levels only');
    assert.equal((await edit({ achievementId: '00000000-0000-4000-8000-000000000000' })).status, 404);
    assert.equal((await edit({}, guardianActor)).status, 403, 'parents cannot edit');

    // Deleting: parents cannot, an unknown id is 404, the owner can and it is gone from the portal
    const del = (id: string, actor: { id: string; role: string; tenantId?: string } = adminA) =>
        call(achievementsApi.DELETE, `achievements?achievementId=${id}`, 'DELETE', actor);
    assert.equal((await del(champId, guardianActor)).status, 403, 'parents cannot delete');
    assert.equal((await del('00000000-0000-4000-8000-000000000000')).status, 404);
    await must(await del(champId));
    const afterDelete = await must(await call(portalApi.GET, 'portal', 'GET', guardianActor));
    assert.ok(!afterDelete.wards[0].distinctions.some((d: Json) => d.id === champId), 'deleted achievement is gone');
    const [audit] = await query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM audit.compliance_logs WHERE action = 'achievement.deleted' AND entity_id = $1`, [champId]);
    assert.equal(audit.c, '1', 'the deletion is audited');
});
