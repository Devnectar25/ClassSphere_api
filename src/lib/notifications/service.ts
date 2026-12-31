import { query } from '@/lib/db/db';
import { readAssignments } from '@/lib/api/scope';

export type NotificationModule =
    | 'branches'
    | 'courses'
    | 'batches'
    | 'students'
    | 'guardians'
    | 'id_cards'
    | 'fees'
    | 'invoices'
    | 'payments'
    | 'attendance'
    | 'tests'
    | 'notices'
    | 'welcome_kits'
    | 'advisory'
    // Sports academy and back-office modules (each has its own page and page bell)
    | 'memberships'
    | 'teams'
    | 'matches'
    | 'tournaments'
    | 'facilities'
    | 'assessments'
    | 'equipment'
    | 'expenses'
    | 'payroll'
    | 'staff'
    | 'achievements'
    | 'events'
    | 'system';

export type NotificationPriority = 'urgent' | 'high' | 'normal' | 'low';

export interface EmitNotificationInput {
    tenantId: string;
    branchId?: string | null;
    courseId?: string | null;
    batchId?: string | null;
    instructorUserId?: string | null;
    module: NotificationModule;
    eventType: string;
    title: string;
    message: string;
    priority?: NotificationPriority;
    entityType?: string | null;
    entityId?: string | null;
    link?: string | null;
    metadata?: Record<string, unknown>;
    dedupeKey?: string | null;
    createdBy?: string | null;
    targetAudience?: string | null;
    excludeActor?: boolean;
    /** Explicit recipients for private notifications such as guardian portal updates. */
    recipientUserIds?: string[];
}

export interface UserNotificationItem {
    notificationId: string;
    module: string;
    eventType: string;
    title: string;
    message: string;
    priority: NotificationPriority;
    entityType: string | null;
    entityId: string | null;
    link: string | null;
    metadata: Record<string, unknown>;
    branchId: string | null;
    branchName: string | null;
    isRead: boolean;
    readAt: string | null;
    createdAt: string;
}

interface MemberRow {
    user_id: string;
    role: string;
    branch_id: string | null;
    title: string | null;
    assignments: unknown;
}

const syncThrottle = new Map<string, number>();
const SYNC_INTERVAL_MS = 3 * 60 * 1000;

function isHrTitle(title: string | null | undefined): boolean {
    if (!title) return false;
    return /\b(hr|human\s*resource|people\s*ops?)\b/i.test(title);
}

function isReceptionTitle(title: string | null | undefined): boolean {
    if (!title) return false;
    return /\b(reception|receptionist|front\s*desk|admission|counselor|counsellor)\b/i.test(title);
}

async function resolveEligibleRecipients(input: EmitNotificationInput): Promise<string[]> {
    const members = await query<MemberRow>(
        `SELECT m.user_id, m.role, m.branch_id, m.title, m.profile->'assignments' AS assignments
         FROM tenant.memberships m
         JOIN identity_app.users u ON u.user_id = m.user_id
         WHERE m.tenant_id = $1
           AND m.is_active = TRUE
           AND u.is_active = TRUE
           AND u.is_suspended = FALSE
           AND m.role <> 'Guardian'`,
        [input.tenantId]
    );

    let batchInstructorId = input.instructorUserId ?? null;
    let batchCourseId = input.courseId ?? null;
    // An event created in the consolidated view has no branch; a batch still pins it to the batch's branch, so
    // branch-scoped staff of other branches are not told about it
    let eventBranchId = input.branchId ?? null;
    if (input.batchId) {
        const [batch] = await query<{ instructor_user_id: string | null; course_id: string | null; branch_id: string | null }>(
            `SELECT instructor_user_id, course_id, branch_id FROM academics.batches WHERE tenant_id = $1 AND batch_id = $2`,
            [input.tenantId, input.batchId]
        );
        if (batch) {
            batchInstructorId = batchInstructorId ?? batch.instructor_user_id;
            batchCourseId = batchCourseId ?? batch.course_id;
            eventBranchId = eventBranchId ?? batch.branch_id;
        }
    }
    input = { ...input, branchId: eventBranchId };

    const recipients = new Set<string>();

    for (const m of members) {
        if (input.excludeActor && input.createdBy && m.user_id === input.createdBy) {
            continue;
        }

        // Academy Owner / Admin sees all academy-wide important activities
        if (m.role === 'TenantAdmin' || m.role === 'PlatformAdmin') {
            recipients.add(m.user_id);
            continue;
        }

        // Strict branch isolation for branch-assigned users
        if (m.branch_id && input.branchId && m.branch_id !== input.branchId) {
            continue;
        }

        if (m.role === 'BranchManager') {
            // BranchManager sees activities in their branch (or academy-wide events); salaries are for admins and Finance only
            if (input.module !== 'payroll') recipients.add(m.user_id);
            continue;
        }

        if (m.role === 'Finance') {
            if (input.module === 'fees' || input.module === 'invoices' || input.module === 'payments' || input.module === 'expenses' || input.module === 'payroll') {
                recipients.add(m.user_id);
            } else if (input.module === 'notices' && (!input.targetAudience || input.targetAudience === 'all' || input.targetAudience === 'staff')) {
                recipients.add(m.user_id);
            }
            continue;
        }

        if (m.role === 'Instructor') {
            const assignments = readAssignments(m.assignments);
            const isStaffAttendance = input.entityType === 'staff_attendance' || input.eventType.startsWith('staff.');
            if (isStaffAttendance) continue;

            // Coaches: their teaching and the sports activities of their batches (no money, staff or payroll matters)
            const academicModules: NotificationModule[] = ['attendance', 'tests', 'courses', 'batches', 'notices', 'teams', 'matches', 'tournaments', 'events', 'assessments', 'facilities', 'achievements'];
            if (!academicModules.includes(input.module)) continue;

            if (input.module === 'notices') {
                const audience = input.targetAudience || 'all';
                if (audience === 'all' || audience === 'staff' || audience === 'instructors') {
                    if (!input.batchId || assignments.batchIds.includes(input.batchId) || batchInstructorId === m.user_id) {
                        recipients.add(m.user_id);
                    }
                }
                continue;
            }

            if (input.batchId) {
                const hasBatch = assignments.batchIds.includes(input.batchId) || batchInstructorId === m.user_id;
                const hasCourse = batchCourseId ? assignments.courseIds.includes(batchCourseId) : false;
                if (hasBatch || hasCourse) {
                    recipients.add(m.user_id);
                }
                continue;
            }

            if (batchCourseId) {
                if (assignments.courseIds.includes(batchCourseId)) {
                    recipients.add(m.user_id);
                }
                continue;
            }

            // If no specific batch/course, deliver only if instructor has no narrow restriction or matches branch
            if (assignments.batchIds.length === 0 && assignments.courseIds.length === 0) {
                recipients.add(m.user_id);
            }
            continue;
        }

        if (m.role === 'Staff') {
            const isHr = isHrTitle(m.title);
            const isReception = isReceptionTitle(m.title);
            const isStaffAttendance = input.entityType === 'staff_attendance' || input.eventType.startsWith('staff.');

            if (isHr) {
                if (isStaffAttendance || (input.module === 'notices' && (!input.targetAudience || input.targetAudience === 'all' || input.targetAudience === 'staff'))) {
                    recipients.add(m.user_id);
                }
                continue;
            }

            if (isReception) {
                const receptionModules: NotificationModule[] = ['students', 'guardians', 'id_cards', 'welcome_kits', 'memberships', 'facilities', 'equipment'];
                if (receptionModules.includes(input.module) || (input.module === 'notices' && (!input.targetAudience || input.targetAudience === 'all' || input.targetAudience === 'staff'))) {
                    recipients.add(m.user_id);
                }
                continue;
            }

            // General Staff: student registration, guardians, student attendance, welcome kits, id cards, notices
            if (isStaffAttendance) continue;
            const generalStaffModules: NotificationModule[] = ['students', 'guardians', 'id_cards', 'welcome_kits', 'attendance', 'notices', 'memberships', 'facilities', 'equipment', 'achievements'];
            if (!generalStaffModules.includes(input.module)) continue;

            if (input.module === 'notices') {
                const audience = input.targetAudience || 'all';
                if (audience === 'all' || audience === 'staff') {
                    recipients.add(m.user_id);
                }
                continue;
            }

            const assignments = readAssignments(m.assignments);
            if (input.batchId && assignments.batchIds.length > 0 && !assignments.batchIds.includes(input.batchId)) {
                continue;
            }
            if (batchCourseId && assignments.courseIds.length > 0 && !assignments.courseIds.includes(batchCourseId)) {
                continue;
            }
            recipients.add(m.user_id);
        }
    }

    return [...recipients];
}

export async function emitNotification(input: EmitNotificationInput): Promise<string | null> {
    try {
        const recipientIds = input.recipientUserIds
            ? await resolveExplicitRecipients(input.tenantId, input.recipientUserIds)
            : await resolveEligibleRecipients(input);
        if (recipientIds.length === 0) return null;

        let notificationId: string | null = null;

        if (input.dedupeKey) {
            const [inserted] = await query<{ notification_id: string }>(
                `INSERT INTO engagement.notifications (
                    tenant_id, branch_id, module, event_type, title, message, priority,
                    entity_type, entity_id, link, metadata, dedupe_key, created_by
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13)
                ON CONFLICT (tenant_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
                RETURNING notification_id`,
                [
                    input.tenantId,
                    input.branchId ?? null,
                    input.module,
                    input.eventType,
                    input.title.slice(0, 200),
                    input.message,
                    input.priority ?? 'normal',
                    input.entityType ?? null,
                    input.entityId ?? null,
                    input.link ?? null,
                    JSON.stringify(input.metadata ?? {}),
                    input.dedupeKey,
                    input.createdBy ?? null,
                ]
            );
            if (!inserted?.notification_id) {
                // Already emitted for this dedupe key
                return null;
            }
            notificationId = inserted.notification_id;
        } else {
            const [inserted] = await query<{ notification_id: string }>(
                `INSERT INTO engagement.notifications (
                    tenant_id, branch_id, module, event_type, title, message, priority,
                    entity_type, entity_id, link, metadata, created_by
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12)
                RETURNING notification_id`,
                [
                    input.tenantId,
                    input.branchId ?? null,
                    input.module,
                    input.eventType,
                    input.title.slice(0, 200),
                    input.message,
                    input.priority ?? 'normal',
                    input.entityType ?? null,
                    input.entityId ?? null,
                    input.link ?? null,
                    JSON.stringify(input.metadata ?? {}),
                    input.createdBy ?? null,
                ]
            );
            notificationId = inserted?.notification_id ?? null;
        }

        if (!notificationId) return null;

        await query(
            `INSERT INTO engagement.notification_recipients (notification_id, tenant_id, user_id)
             SELECT $1::uuid, $2::uuid, u_id
             FROM UNNEST($3::uuid[]) AS u_id
             ON CONFLICT (notification_id, user_id) DO NOTHING`,
            [notificationId, input.tenantId, recipientIds]
        );

        return notificationId;
    } catch (err) {
        console.error('[Notifications] emitNotification failed:', err);
        return null;
    }
}

async function resolveExplicitRecipients(tenantId: string, userIds: string[]): Promise<string[]> {
    const uniqueIds = [...new Set(userIds.filter(Boolean))];
    if (uniqueIds.length === 0) return [];
    const rows = await query<{ user_id: string }>(
        `SELECT DISTINCT u.user_id
         FROM identity_app.users u
         WHERE u.user_id = ANY($2::uuid[]) AND u.is_active = TRUE AND u.is_suspended = FALSE
           AND (
               EXISTS (SELECT 1 FROM academics.guardians g WHERE g.tenant_id = $1 AND g.user_id = u.user_id)
               OR EXISTS (SELECT 1 FROM tenant.memberships m WHERE m.tenant_id = $1 AND m.user_id = u.user_id AND m.is_active = TRUE)
           )`,
        [tenantId, uniqueIds]
    );
    return rows.map(row => row.user_id);
}

export async function syncScheduledReminders(tenantId: string, force = false): Promise<void> {
    const now = Date.now();
    const last = syncThrottle.get(tenantId) ?? 0;
    if (!force && now - last < SYNC_INTERVAL_MS) return;
    syncThrottle.set(tenantId, now);

    const today = new Date().toISOString().slice(0, 10);

    try {
        // 1. Overdue Invoices
        const overdueInvoices = await query<{
            invoice_id: string;
            invoice_number: string | null;
            student_id: string;
            student_name: string;
            branch_id: string | null;
            balance_amount: string;
            due_date: string;
        }>(
            `SELECT i.invoice_id, i.invoice_number, i.student_id,
                    TRIM(CONCAT(s.first_name, ' ', s.last_name)) AS student_name,
                    s.branch_id,
                    i.balance_amount::text, i.due_date::text
             FROM billing.invoices i
             JOIN academics.students s ON s.student_id = i.student_id
             WHERE i.tenant_id = $1
               AND i.status IN ('overdue', 'pending', 'partially_paid')
               AND i.balance_amount > 0
               AND i.due_date < CURRENT_DATE
             ORDER BY i.due_date ASC
             LIMIT 15`,
            [tenantId]
        );

        for (const inv of overdueInvoices) {
            await emitNotification({
                tenantId,
                branchId: inv.branch_id,
                module: 'invoices',
                eventType: 'invoice.overdue',
                title: 'Overdue Fee Installment',
                message: `${inv.student_name} has an overdue balance of ₹${Number(inv.balance_amount).toLocaleString('en-IN')} (${inv.invoice_number || 'Invoice'}) due on ${String(inv.due_date).slice(0, 10)}.`,
                priority: 'high',
                entityType: 'invoice',
                entityId: inv.invoice_id,
                link: '/dashboard/invoices',
                metadata: { studentId: inv.student_id, invoiceNumber: inv.invoice_number, balanceAmount: Number(inv.balance_amount) },
                dedupeKey: `reminder:invoice_overdue:${inv.invoice_id}:${today}`,
            });
        }

        // 2. Upcoming Due Installments (next 3 days)
        const dueSoonInvoices = await query<{
            invoice_id: string;
            invoice_number: string | null;
            student_id: string;
            student_name: string;
            branch_id: string | null;
            balance_amount: string;
            due_date: string;
        }>(
            `SELECT i.invoice_id, i.invoice_number, i.student_id,
                    TRIM(CONCAT(s.first_name, ' ', s.last_name)) AS student_name,
                    s.branch_id,
                    i.balance_amount::text, i.due_date::text
             FROM billing.invoices i
             JOIN academics.students s ON s.student_id = i.student_id
             WHERE i.tenant_id = $1
               AND i.status IN ('pending', 'partially_paid')
               AND i.balance_amount > 0
               AND i.due_date BETWEEN CURRENT_DATE AND (CURRENT_DATE + 3)
             ORDER BY i.due_date ASC
             LIMIT 15`,
            [tenantId]
        );

        for (const inv of dueSoonInvoices) {
            const dueStr = String(inv.due_date).slice(0, 10);
            await emitNotification({
                tenantId,
                branchId: inv.branch_id,
                module: 'fees',
                eventType: 'invoice.due_soon',
                title: 'Fee Installment Due Soon',
                message: `Installment of ₹${Number(inv.balance_amount).toLocaleString('en-IN')} for ${inv.student_name} is due on ${dueStr}.`,
                priority: 'normal',
                entityType: 'invoice',
                entityId: inv.invoice_id,
                link: '/dashboard/fees',
                metadata: { studentId: inv.student_id, dueDate: dueStr, balanceAmount: Number(inv.balance_amount) },
                dedupeKey: `reminder:invoice_due:${inv.invoice_id}:${dueStr}`,
            });
        }

        // 3. Expiring / Expired Student ID Cards (next 14 days)
        const expiringCards = await query<{
            card_id: string;
            card_number: string;
            student_id: string;
            student_name: string;
            branch_id: string | null;
            expiry_date: string;
        }>(
            `SELECT c.card_id, c.card_number, c.student_id,
                    TRIM(CONCAT(s.first_name, ' ', s.last_name)) AS student_name,
                    s.branch_id, c.expiry_date::text
             FROM academics.student_id_cards c
             JOIN academics.students s ON s.student_id = c.student_id
             WHERE c.tenant_id = $1
               AND c.status = 'active'
               AND c.expiry_date <= (CURRENT_DATE + 14)
             ORDER BY c.expiry_date ASC
             LIMIT 15`,
            [tenantId]
        );

        for (const card of expiringCards) {
            const expStr = String(card.expiry_date).slice(0, 10);
            const isExpired = expStr < today;
            await emitNotification({
                tenantId,
                branchId: card.branch_id,
                module: 'id_cards',
                eventType: isExpired ? 'id_card.expired' : 'id_card.expiring',
                title: isExpired ? 'Student ID Card Expired' : 'Student ID Card Expiring Soon',
                message: `ID card ${card.card_number} for ${card.student_name} ${isExpired ? 'expired on' : 'expires on'} ${expStr}.`,
                priority: isExpired ? 'high' : 'normal',
                entityType: 'id_card',
                entityId: card.card_id,
                link: '/dashboard/id-cards',
                metadata: { studentId: card.student_id, cardNumber: card.card_number, expiryDate: expStr },
                dedupeKey: `reminder:id_card_expiry:${card.card_id}:${today}`,
            });
        }

        // 4. Pending / Unsubmitted Student Attendance for Today's Scheduled Batches
        const pendingBatches = await query<{
            batch_id: string;
            batch_name: string;
            course_id: string;
            branch_id: string | null;
            instructor_user_id: string | null;
            enrolled_count: number;
        }>(
            `SELECT b.batch_id, b.name AS batch_name, b.course_id, b.branch_id, b.instructor_user_id,
                    COUNT(DISTINCT e.student_id)::int AS enrolled_count
             FROM academics.batches b
             JOIN academics.batch_schedules bs ON bs.batch_id = b.batch_id
             JOIN academics.enrollments e ON e.batch_id = b.batch_id AND e.status IN ('enrolled', 'confirmed', 'active', 'approved')
             WHERE b.tenant_id = $1
               AND b.status = 'active'
               AND bs.weekday = EXTRACT(ISODOW FROM CURRENT_DATE)::int
               AND NOT EXISTS (
                   SELECT 1 FROM academics.attendance_records ar
                   WHERE ar.tenant_id = b.tenant_id
                     AND ar.batch_id = b.batch_id
                     AND ar.session_date = CURRENT_DATE
               )
             GROUP BY b.batch_id, b.name, b.course_id, b.branch_id, b.instructor_user_id
             LIMIT 15`,
            [tenantId]
        );

        for (const batch of pendingBatches) {
            await emitNotification({
                tenantId,
                branchId: batch.branch_id,
                courseId: batch.course_id,
                batchId: batch.batch_id,
                instructorUserId: batch.instructor_user_id,
                module: 'attendance',
                eventType: 'attendance.student_pending',
                title: 'Pending Student Attendance',
                message: `Attendance for batch "${batch.batch_name}" (${batch.enrolled_count} students) has not been submitted for today.`,
                priority: 'normal',
                entityType: 'student_attendance',
                entityId: batch.batch_id,
                link: '/dashboard/attendance',
                metadata: { batchId: batch.batch_id, batchName: batch.batch_name, date: today },
                dedupeKey: `reminder:student_attendance_pending:${batch.batch_id}:${today}`,
            });
        }

        // 5. Pending Staff Attendance for Today (Mon-Sat)
        const dow = new Date().getDay();
        if (dow !== 0) {
            try {
                const pendingStaffBranches = await query<{
                    branch_id: string | null;
                    branch_name: string | null;
                    pending_count: number;
                }>(
                    `SELECT m.branch_id, b.name AS branch_name, COUNT(DISTINCT m.user_id)::int AS pending_count
                     FROM tenant.memberships m
                     JOIN identity_app.users u ON u.user_id = m.user_id
                     LEFT JOIN tenant.branches b ON b.branch_id = m.branch_id
                     WHERE m.tenant_id = $1
                       AND m.is_active = TRUE
                       AND u.is_active = TRUE
                       AND m.role IN ('BranchManager', 'Finance', 'Instructor', 'Staff')
                       AND NOT EXISTS (
                           SELECT 1 FROM tenant.staff_attendance_records sar
                           WHERE sar.tenant_id = m.tenant_id
                             AND sar.user_id = m.user_id
                             AND sar.attendance_date = CURRENT_DATE
                       )
                     GROUP BY m.branch_id, b.name`,
                    [tenantId]
                );

                for (const row of pendingStaffBranches) {
                    if (row.pending_count <= 0) continue;
                    await emitNotification({
                        tenantId,
                        branchId: row.branch_id,
                        module: 'attendance',
                        eventType: 'attendance.staff_pending',
                        title: 'Pending Staff Attendance',
                        message: `${row.pending_count} staff member${row.pending_count === 1 ? '' : 's'} ${row.branch_name ? `in ${row.branch_name} ` : ''}have unmarked attendance for today.`,
                        priority: 'normal',
                        entityType: 'staff_attendance',
                        entityId: row.branch_id ?? tenantId,
                        link: '/dashboard/attendance',
                        metadata: { branchId: row.branch_id, pendingCount: row.pending_count, date: today },
                        dedupeKey: `reminder:staff_attendance_pending:${row.branch_id || 'academy'}:${today}`,
                    });
                }
            } catch {
                // staff_attendance_records may not exist on unmigrated DBs
            }
        }

        // 6. Upcoming Meetings & Events (within next 24 hours)
        const upcomingMeetings = await query<{
            notice_id: string;
            title: string;
            notice_type: string;
            branch_id: string | null;
            target_audience: string | null;
            target_batch_id: string | null;
            event_start_at: string;
        }>(
            `SELECT notice_id, title, notice_type, branch_id, target_audience, target_batch_id, event_start_at::text
             FROM engagement.notices
             WHERE tenant_id = $1
               AND status = 'published'
               AND notice_type IN ('meeting', 'event')
               AND event_start_at BETWEEN NOW() AND (NOW() + INTERVAL '24 hours')
             LIMIT 10`,
            [tenantId]
        );

        for (const m of upcomingMeetings) {
            await emitNotification({
                tenantId,
                branchId: m.branch_id,
                batchId: m.target_batch_id,
                module: 'notices',
                eventType: 'meeting.upcoming',
                title: m.notice_type === 'meeting' ? 'Upcoming Meeting Reminder' : 'Upcoming Event Reminder',
                message: `"${m.title}" is scheduled to start soon.`,
                priority: 'high',
                entityType: 'notice',
                entityId: m.notice_id,
                link: '/dashboard/notices',
                targetAudience: m.target_audience,
                metadata: { noticeId: m.notice_id, noticeType: m.notice_type, startsAt: m.event_start_at },
                dedupeKey: `reminder:upcoming_notice:${m.notice_id}:${today}`,
            });
        }

        // 6b. Notices about to expire: a reminder to the same people as the notice, once, when the chosen number
        // of days before expiry is reached (migration 041). A notice published inside that window gets none.
        try {
            const expiring = await query<{
                notice_id: string; title: string; content: string; notice_type: string; priority: string;
                branch_id: string | null; target_batch_id: string | null; target_audience: string | null;
                expires_label: string; expires_key: string;
            }>(
                `SELECT n.notice_id, n.title, n.content, n.notice_type, n.priority, n.branch_id, n.target_batch_id, n.target_audience,
                        to_char(n.expires_at AT TIME ZONE o.timezone, 'DD Mon YYYY, HH12:MI AM') AS expires_label,
                        (extract(epoch FROM n.expires_at))::bigint::text AS expires_key
                 FROM engagement.notices n
                 JOIN tenant.organizations o ON o.tenant_id = n.tenant_id
                 WHERE n.tenant_id = $1 AND (n.status = 'published' OR (n.status = 'scheduled' AND n.published_at <= now()))
                   AND n.expiry_reminder_days IS NOT NULL
                   AND n.expires_at > now()
                   AND n.expires_at - make_interval(days => n.expiry_reminder_days) <= now()
                   AND n.published_at < n.expires_at - make_interval(days => n.expiry_reminder_days)
                 ORDER BY n.expires_at
                 LIMIT 20`,
                [tenantId]
            );
            for (const n of expiring) {
                const kind = n.notice_type === 'meeting' ? 'Meeting' : n.notice_type === 'event' ? 'Event' : n.notice_type === 'alert' ? 'Alert' : n.notice_type === 'announcement' ? 'Announcement' : 'Notice';
                const title = `Reminder: ${kind.toLowerCase()} "${n.title.slice(0, 120)}" expires soon`;
                const message = `This ${kind.toLowerCase()} expires on ${n.expires_label}. ${String(n.content ?? '').slice(0, 140)}`;
                const priority = n.priority === 'urgent' ? 'urgent' : n.priority === 'high' ? 'high' : 'normal';
                const metadata = { noticeId: n.notice_id, noticeType: n.notice_type, reminder: 'expiry' };
                // The staff copy follows the notice's audience, as when it was published
                await emitNotification({
                    tenantId, branchId: n.branch_id, batchId: n.target_batch_id, module: 'notices', eventType: 'notice.expiring',
                    title, message, priority, entityType: 'notice', entityId: n.notice_id, link: '/dashboard/notices',
                    targetAudience: n.target_audience || 'all', metadata,
                    dedupeKey: `reminder:notice_expiry:${n.notice_id}:${n.expires_key}:staff`,
                });
                const parents = await guardianUserIdsForNotice(tenantId, n.notice_id).catch(() => []);
                if (parents.length > 0) {
                    await notifyGuardians({
                        tenantId, userIds: parents, page: 'notices', module: 'notices', eventType: 'notice.expiring.parent',
                        title, message, priority, entityType: 'notice', entityId: n.notice_id, metadata,
                        dedupeKey: `reminder:notice_expiry:${n.notice_id}:${n.expires_key}:parents`,
                    });
                }
            }
        } catch (err) {
            // expiry_reminder_days does not exist before migration 041
            if ((err as { code?: string }).code !== '42703') console.error('[Notifications] notice expiry reminders failed:', err);
        }

        // 7. Selected Welcome Kits Pending Issue
        try {
            const pendingKits = await query<{
                student_id: string;
                full_name: string;
                branch_id: string | null;
                welcome_kit_template_name: string | null;
            }>(
                `SELECT student_id, TRIM(CONCAT(first_name, ' ', last_name)) AS full_name, branch_id, welcome_kit_template_name
                 FROM academics.students
                 WHERE tenant_id = $1
                   AND welcome_kit_selected = TRUE
                   AND welcome_kit_issue_status = 'pending'
                   AND status NOT IN ('withdrawn', 'inactive')
                 ORDER BY created_at DESC
                 LIMIT 15`,
                [tenantId]
            );

            for (const kit of pendingKits) {
                await emitNotification({
                    tenantId,
                    branchId: kit.branch_id,
                    module: 'welcome_kits',
                    eventType: 'welcome_kit.pending',
                    title: 'Welcome Kit Pending Issue',
                    message: `Welcome kit${kit.welcome_kit_template_name ? ` (${kit.welcome_kit_template_name})` : ''} is pending physical issue for ${kit.full_name}.`,
                    priority: 'normal',
                    entityType: 'welcome_kit',
                    entityId: kit.student_id,
                    link: '/dashboard/welcome-kits',
                    metadata: { studentId: kit.student_id, kitName: kit.welcome_kit_template_name },
                    dedupeKey: `reminder:welcome_kit_pending:${kit.student_id}:${today}`,
                });
            }
        } catch {
            // welcome_kit_* columns might not exist yet if students route hasn't created them
        }

        // 8. Memberships that ran out (an active membership past its end date) or end within 7 days: once each per end
        //    date, so a renewal (new end date) can warn again
        try {
            const memberships = await query<{ membership_id: string; plan_name: string; end_date: string; student_name: string; branch_id: string | null; expired: boolean }>(
                `SELECT m.membership_id, m.plan_name, m.end_date::text AS end_date, concat_ws(' ', s.first_name, s.last_name) AS student_name,
                        s.branch_id, m.end_date < CURRENT_DATE AS expired
                 FROM activities.memberships m JOIN academics.students s ON s.student_id = m.student_id
                 WHERE m.tenant_id = $1 AND m.status = 'active'
                   AND m.end_date BETWEEN CURRENT_DATE - 30 AND CURRENT_DATE + 7
                 ORDER BY m.end_date LIMIT 50`,
                [tenantId]
            );
            for (const m of memberships) {
                const end = new Date(`${m.end_date}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
                await emitNotification({
                    tenantId, branchId: m.branch_id, module: 'memberships',
                    eventType: m.expired ? 'membership.expired' : 'membership.expiring',
                    title: m.expired ? 'Membership expired' : 'Membership ending soon',
                    message: m.expired
                        ? `${m.student_name}'s "${m.plan_name}" membership expired on ${end}. Renew it to keep access.`
                        : `${m.student_name}'s "${m.plan_name}" membership ends on ${end}.`,
                    priority: m.expired ? 'high' : 'normal',
                    entityType: 'membership', entityId: m.membership_id,
                    link: `/dashboard/memberships?focus=${m.membership_id}`,
                    dedupeKey: `reminder:membership_${m.expired ? 'expired' : 'expiring'}:${m.membership_id}:${m.end_date}`,
                });
            }
        } catch (err) {
            console.error('[Notifications] membership expiry reminders failed:', err);
        }
    } catch (err) {
        console.error('[Notifications] syncScheduledReminders failed:', err);
    }
}

export async function listUserNotifications(params: {
    tenantId: string;
    userId: string;
    page?: number;
    limit?: number;
    /** One module, or several separated by commas (a page's own notifications); 'all' or empty for every module */
    module?: string | null;
    unreadOnly?: boolean;
}) {
    const page = Math.max(1, params.page ?? 1);
    const limit = Math.min(50, Math.max(1, params.limit ?? 15));
    const offset = (page - 1) * limit;

    const where: string[] = ['nr.tenant_id = $1', 'nr.user_id = $2'];
    const args: unknown[] = [params.tenantId, params.userId];

    const modules = (params.module ?? '').split(',').map(m => m.trim()).filter(m => m && m !== 'all');
    if (modules.length > 0) {
        args.push(modules);
        where.push(`n.module = ANY($${args.length}::text[])`);
    }
    if (params.unreadOnly) {
        where.push('nr.is_read = FALSE');
    }

    const whereSql = where.join(' AND ');

    const [countRow] = await query<{ total: number }>(
        `SELECT COUNT(*)::int AS total
         FROM engagement.notification_recipients nr
         JOIN engagement.notifications n ON n.notification_id = nr.notification_id
         WHERE ${whereSql}`,
        args
    );

    // Unread count of the same modules (the page bell's badge); totalUnread is every module
    const [unreadRow] = await query<{ unread_count: number; total_unread: number }>(
        `SELECT COUNT(*) FILTER (WHERE $3::text[] IS NULL OR n.module = ANY($3::text[]))::int AS unread_count, COUNT(*)::int AS total_unread
         FROM engagement.notification_recipients nr
         JOIN engagement.notifications n ON n.notification_id = nr.notification_id
         WHERE nr.tenant_id = $1 AND nr.user_id = $2 AND nr.is_read = FALSE`,
        [params.tenantId, params.userId, modules.length > 0 ? modules : null]
    );

    const rows = await query<{
        notification_id: string;
        module: string;
        event_type: string;
        title: string;
        message: string;
        priority: NotificationPriority;
        entity_type: string | null;
        entity_id: string | null;
        link: string | null;
        metadata: Record<string, unknown>;
        branch_id: string | null;
        branch_name: string | null;
        is_read: boolean;
        read_at: string | null;
        created_at: string;
    }>(
        `SELECT n.notification_id, n.module, n.event_type, n.title, n.message, n.priority,
                n.entity_type, n.entity_id, n.link, n.metadata, n.branch_id,
                b.name AS branch_name,
                nr.is_read, nr.read_at::text, n.created_at::text
         FROM engagement.notification_recipients nr
         JOIN engagement.notifications n ON n.notification_id = nr.notification_id
         LEFT JOIN tenant.branches b ON b.branch_id = n.branch_id
         WHERE ${whereSql}
         ORDER BY n.created_at DESC
         LIMIT $${args.length + 1} OFFSET $${args.length + 2}`,
        [...args, limit, offset]
    );

    const total = countRow?.total ?? 0;
    const items: UserNotificationItem[] = rows.map(r => ({
        notificationId: r.notification_id,
        module: r.module,
        eventType: r.event_type,
        title: r.title,
        message: r.message,
        priority: r.priority,
        entityType: r.entity_type,
        entityId: r.entity_id,
        link: r.link,
        metadata: r.metadata ?? {},
        branchId: r.branch_id,
        branchName: r.branch_name,
        isRead: r.is_read,
        readAt: r.read_at,
        createdAt: r.created_at,
    }));

    return {
        items,
        total,
        unreadCount: unreadRow?.unread_count ?? 0,
        totalUnread: unreadRow?.total_unread ?? 0,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
    };
}

export async function markNotificationRead(tenantId: string, userId: string, notificationId: string) {
    await query(
        `UPDATE engagement.notification_recipients
         SET is_read = TRUE, read_at = COALESCE(read_at, clock_timestamp())
         WHERE tenant_id = $1 AND user_id = $2 AND notification_id = $3`,
        [tenantId, userId, notificationId]
    );
    const [unreadRow] = await query<{ unread_count: number }>(
        `SELECT COUNT(*)::int AS unread_count
         FROM engagement.notification_recipients
         WHERE tenant_id = $1 AND user_id = $2 AND is_read = FALSE`,
        [tenantId, userId]
    );
    return { unreadCount: unreadRow?.unread_count ?? 0 };
}

/** Marks every unread notification read, or only those of the given modules (a page bell's "Mark all as read"). */
export async function markAllNotificationsRead(tenantId: string, userId: string, modules: string[] = []) {
    await query(
        `UPDATE engagement.notification_recipients nr
         SET is_read = TRUE, read_at = COALESCE(nr.read_at, clock_timestamp())
         FROM engagement.notifications n
         WHERE n.notification_id = nr.notification_id AND nr.tenant_id = $1 AND nr.user_id = $2 AND nr.is_read = FALSE
           AND ($3::text[] IS NULL OR n.module = ANY($3::text[]))`,
        [tenantId, userId, modules.length > 0 ? modules : null]
    );
    const [left] = await query<{ n: number }>(
        `SELECT COUNT(*)::int AS n FROM engagement.notification_recipients WHERE tenant_id = $1 AND user_id = $2 AND is_read = FALSE`, [tenantId, userId]);
    return { unreadCount: 0, totalUnread: left?.n ?? 0 };
}

// ───────────────────────────── Parent (guardian) portal notifications ─────────────────────────────
// Staff notifications above never reach guardians. These helpers address parents explicitly, with links into
// the parent portal (/portal?page=…), so both panels show the same event to the right people.

export type PortalPage = 'overview' | 'attendance' | 'fees' | 'results' | 'notices' | 'achievements' | 'advisory' | 'activities' | 'timetable'
    | 'matches' | 'tournaments' | 'membership' | 'progress' | 'equipment';

/** Portal sign-ins of the guardians (parents) of the given students. */
export async function guardianUserIdsForStudents(tenantId: string, studentIds: string[]): Promise<string[]> {
    const ids = [...new Set(studentIds.filter(Boolean).map(String))];
    if (ids.length === 0) return [];
    const rows = await query<{ user_id: string }>(
        `SELECT DISTINCT g.user_id
         FROM academics.student_guardian_links gl
         JOIN academics.guardians g ON g.guardian_id = gl.guardian_id AND g.tenant_id = gl.tenant_id
         WHERE gl.tenant_id = $1 AND gl.student_id::text = ANY($2::text[]) AND g.user_id IS NOT NULL`,
        [tenantId, ids]);
    return rows.map(r => r.user_id);
}

/** Guardians who can see a published notice in the portal: the same rule as reporting.fn_guardian_household. */
export async function guardianUserIdsForNotice(tenantId: string, noticeId: string): Promise<string[]> {
    const rows = await query<{ user_id: string }>(
        `SELECT DISTINCT g.user_id
         FROM engagement.notices n
         JOIN academics.guardians g ON g.tenant_id = n.tenant_id AND g.user_id IS NOT NULL
         WHERE n.tenant_id = $1 AND n.notice_id = $2 AND (n.status = 'published' OR (n.status = 'scheduled' AND n.published_at <= now()))
           AND EXISTS (SELECT 1 FROM academics.student_guardian_links gl0 WHERE gl0.guardian_id = g.guardian_id)
           AND (
               n.target_audience IN ('all', 'guardians')
               OR (n.target_audience = 'students' AND (n.target_batch_id IS NULL OR EXISTS (
                   SELECT 1 FROM academics.enrollments e
                   JOIN academics.student_guardian_links gl ON gl.student_id = e.student_id
                   WHERE gl.guardian_id = g.guardian_id AND e.batch_id = n.target_batch_id
                     AND e.status IN ('enrolled', 'confirmed', 'active', 'approved'))))
               OR (n.target_audience = 'individual' AND n.target_student_ids && ARRAY(
                   SELECT gl.student_id FROM academics.student_guardian_links gl WHERE gl.guardian_id = g.guardian_id))
           )
           AND (n.branch_id IS NULL OR EXISTS (
               SELECT 1 FROM academics.students st
               JOIN academics.student_guardian_links gl ON gl.student_id = st.student_id
               WHERE gl.guardian_id = g.guardian_id AND st.branch_id = n.branch_id))`,
        [tenantId, noticeId]);
    return rows.map(r => r.user_id);
}

/**
 * Notifies parents in their portal. Pass the students concerned (their guardians are resolved) or explicit user ids.
 * Never throws: a failed notification must not fail the action that caused it.
 */
const YOUR_CHILD = /\byour child\b/i;
/** "Your child's team" → "Aarav's team", "a review for your child" → "a review for Aarav". */
function nameChild(message: string, name: string) {
    return message.replace(/\byour child('s)?\b/gi, (_, s: string | undefined) => `${name}${s ? "'s" : ''}`);
}

export async function notifyGuardians(input: Omit<EmitNotificationInput, 'recipientUserIds' | 'link'> & {
    studentIds?: string[];
    userIds?: string[];
    page: PortalPage;
}): Promise<string | null> {
    try {
        const { studentIds, userIds, page, ...rest } = input;
        // "Your child" is ambiguous for a parent of several children (QA E2E-9): a message about one child names them, and a
        // "your child" message about several children goes out once per child, so each parent reads their own child's name
        const children = [...new Set((studentIds ?? []).map(String))];
        if (!userIds && YOUR_CHILD.test(rest.message)) {
            if (children.length > 1) {
                let last: string | null = null;
                for (const id of children) {
                    last = (await notifyGuardians({ ...input, studentIds: [id], dedupeKey: input.dedupeKey ? `${input.dedupeKey}:${id}` : input.dedupeKey })) ?? last;
                }
                return last;
            }
            if (children.length === 1) {
                const [child] = await query<{ name: string }>(
                    `SELECT COALESCE(NULLIF(btrim(first_name), ''), 'Your child') AS name FROM academics.students WHERE tenant_id = $1 AND student_id = $2`,
                    [input.tenantId, children[0]]);
                if (child) rest.message = nameChild(rest.message, child.name);
            }
        }
        const candidates = userIds ?? await guardianUserIdsForStudents(input.tenantId, studentIds ?? []);
        if (candidates.length === 0) return null;
        // A parent who is also staff here works in the dashboard (and gets the staff copy there): no portal duplicate
        const staff = await query<{ user_id: string }>(
            `SELECT DISTINCT user_id FROM tenant.memberships
             WHERE tenant_id = $1 AND is_active AND role <> 'Guardian' AND user_id::text = ANY($2::text[])`,
            [input.tenantId, candidates]);
        const staffIds = new Set(staff.map(r => r.user_id));
        const recipients = candidates.filter(id => !staffIds.has(id));
        if (recipients.length === 0) return null;
        // The record the notification is about is in the link, so the portal can open and highlight that one item
        const focus = rest.entityId ? `&focus=${encodeURIComponent(String(rest.entityId))}` : '';
        // About one child: the portal opens on that child (a parent of several otherwise lands on whoever was selected)
        const ward = studentIds && new Set(studentIds.map(String)).size === 1 ? `&ward=${encodeURIComponent(String(studentIds[0]))}` : '';
        return await emitNotification({ ...rest, link: `/portal?page=${page}${focus}${ward}`, recipientUserIds: recipients });
    } catch (err) {
        console.error('[Notifications] notifyGuardians failed:', err);
        return null;
    }
}

/**
 * Academy admins who should hear about a parent's action: every TenantAdmin, Branch Managers of the child's branch
 * (or all of them when the branch is unknown) and, with `includeFinance`, Finance users of that branch.
 */
export async function academyManagerIds(tenantId: string, branchId: string | null, opts: { includeFinance?: boolean } = {}): Promise<string[]> {
    const rows = await query<{ user_id: string }>(
        `SELECT DISTINCT m.user_id
         FROM tenant.memberships m JOIN identity_app.users u ON u.user_id = m.user_id
         WHERE m.tenant_id = $1 AND m.is_active AND u.is_active AND NOT u.is_suspended
           AND (m.role = 'TenantAdmin'
                OR ((m.role = 'BranchManager' OR ($3 AND m.role = 'Finance'))
                    AND ($2::uuid IS NULL OR m.branch_id IS NULL OR m.branch_id = $2::uuid)))`,
        [tenantId, branchId, Boolean(opts.includeFinance)]);
    return rows.map(r => r.user_id);
}
