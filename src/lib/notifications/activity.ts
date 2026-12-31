import type { RequestContext } from '@/lib/api/context';
import { query } from '@/lib/db/db';
import type { NotificationModule, NotificationPriority } from '@/lib/notifications/service';
import { notifyStaff } from '@/lib/notifications/staff';

/**
 * Staff notifications for the sports and back-office modules. Each helper is called after the write succeeded, reads
 * the saved record (names, branch, batch) and files one notification under the module whose page shows it.
 * They never throw: a notification problem must not turn a saved change into an error.
 */

type Snapshot = Record<string, string | number | boolean | null>;

async function safe(work: () => Promise<unknown>) {
    try {
        await work();
    } catch (err) {
        console.error('[notifications] activity notification failed', err);
    }
}

function quoted(name: unknown) {
    return `"${String(name ?? '').slice(0, 120)}"`;
}

function dateLabel(date: unknown, time?: unknown) {
    if (!date) return '';
    const d = new Date(`${String(date).slice(0, 10)}T00:00:00Z`);
    const day = Number.isNaN(d.getTime()) ? String(date).slice(0, 10)
        : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
    if (!time) return day;
    const [h, m] = String(time).split(':').map(Number);
    if (!Number.isFinite(h)) return day;
    return `${day}, ${((h + 11) % 12) + 1}:${String(m || 0).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Events: matches, tournaments and the other event kinds
// ---------------------------------------------------------------------------------------------------------------

const EVENT_PAGES: Record<string, { module: NotificationModule; page: string; noun: string }> = {
    match: { module: 'matches', page: '/dashboard/tournaments?view=matches', noun: 'Match' },
    tournament: { module: 'tournaments', page: '/dashboard/tournaments', noun: 'Tournament' },
    performance: { module: 'events', page: '/dashboard/performances', noun: 'Performance' },
    recital: { module: 'events', page: '/dashboard/recitals', noun: 'Performance' },
    exhibition: { module: 'events', page: '/dashboard/exhibitions', noun: 'Exhibition' },
    grading: { module: 'events', page: '/dashboard/belt-grading', noun: 'Grading' },
};

export async function readEvent(tenantId: string, eventId: string): Promise<Snapshot | null> {
    const [row] = await query<Snapshot>(
        `SELECT e.event_id AS "eventId", e.kind, e.title, e.branch_id AS "branchId", e.event_date::text AS "eventDate", e.tournament_id AS "tournamentId",
                to_char(e.start_time, 'HH24:MI') AS "startTime", e.venue, e.opponent, e.status, t.name AS "teamName"
         FROM activities.events e LEFT JOIN activities.teams t ON t.team_id = e.team_id
         WHERE e.tenant_id = $1 AND e.event_id = $2`, [tenantId, eventId]);
    return row ?? null;
}

export type EventChange = 'created' | 'updated' | 'rescheduled' | 'result' | 'result_corrected' | 'cancelled' | 'deleted' | 'entries';

export function notifyEvent(context: RequestContext, eventId: string, change: EventChange, opts: { snapshot?: Snapshot | null; added?: number; removed?: number } = {}) {
    return safe(async () => {
        const ev = opts.snapshot ?? await readEvent(context.tenantId, eventId);
        if (!ev) return;
        const kind = String(ev.kind);
        const meta = EVENT_PAGES[kind] ?? EVENT_PAGES.tournament;
        const isMatch = kind === 'match';
        const name = isMatch && ev.teamName && ev.opponent ? `${ev.teamName} vs ${ev.opponent}` : String(ev.title);
        const when = dateLabel(ev.eventDate, ev.startTime);
        const at = [when, ev.venue].filter(Boolean).join(' at ');
        let title = '';
        let message = '';
        let priority: NotificationPriority = 'normal';
        switch (change) {
            case 'created':
                title = isMatch ? 'Match scheduled' : `${meta.noun} created`;
                message = isMatch ? `A new match ${quoted(name)} has been scheduled${at ? ` for ${at}` : ''}.`
                    : `${String(ev.title)} has been created${when ? ` for ${when}` : ''}.`;
                break;
            case 'updated':
                title = `${meta.noun} updated`;
                message = `The details of ${quoted(name)} have been updated.`;
                break;
            case 'rescheduled':
                title = isMatch ? 'Match rescheduled' : `${meta.noun} schedule changed`;
                message = `${quoted(name)} is now on ${at || 'a new date'}.`;
                priority = 'high';
                break;
            case 'result':
                title = isMatch ? 'Match result published' : `${meta.noun} results published`;
                message = `Results for ${quoted(name)} have been published.`;
                break;
            case 'result_corrected':
                title = isMatch ? 'Match result corrected' : `${meta.noun} results corrected`;
                message = `The result of ${quoted(name)} was corrected.`;
                break;
            case 'cancelled':
                title = `${meta.noun} cancelled`;
                message = `${quoted(name)}${when ? ` on ${when}` : ''} has been cancelled.`;
                priority = 'high';
                break;
            case 'deleted':
                title = `${meta.noun} deleted`;
                message = `${quoted(name)}${when ? ` on ${when}` : ''} has been deleted.`;
                break;
            case 'entries': {
                const parts: string[] = [];
                // Athletes in sports; recitals, performances, exhibitions and gradings have participants (QA E2E-10)
                const who = kind === 'tournament' || isMatch ? 'athlete' : 'participant';
                if (opts.added) parts.push(`${opts.added} ${who}${opts.added === 1 ? '' : 's'} added`);
                if (opts.removed) parts.push(`${opts.removed} removed`);
                title = kind === 'tournament' ? 'Tournament registrations updated' : isMatch ? 'Match squad updated' : `${meta.noun} entries updated`;
                message = `${quoted(name)}: ${parts.join(', ') || 'entries updated'}.`;
                break;
            }
        }
        await notifyStaff(context, {
            module: meta.module, eventType: `${kind}.${change}`, title, message, priority,
            // A tournament (or a match of one) opens its details page; other events their module page
            page: kind === 'tournament' && change !== 'deleted' ? `/dashboard/tournaments/details?id=${eventId}`
                : ev.tournamentId ? `/dashboard/tournaments/details?id=${ev.tournamentId}&tab=matches` : meta.page,
            entityType: 'event', entityId: change === 'deleted' ? null : eventId,
            branchId: (ev.branchId as string | null) ?? null, metadata: { eventId, kind, title: ev.title },
        });
    });
}

// ---------------------------------------------------------------------------------------------------------------
// Teams
// ---------------------------------------------------------------------------------------------------------------

export async function readTeam(tenantId: string, teamId: string): Promise<Snapshot | null> {
    const [row] = await query<Snapshot>(
        `SELECT name, discipline, age_group AS "ageGroup", branch_id AS "branchId" FROM activities.teams WHERE tenant_id = $1 AND team_id = $2`,
        [tenantId, teamId]);
    return row ?? null;
}

export function notifyTeam(context: RequestContext, teamId: string, change: 'created' | 'updated' | 'deleted' | 'players', opts: { snapshot?: Snapshot | null; added?: string[]; removed?: number } = {}) {
    return safe(async () => {
        const team = opts.snapshot ?? await readTeam(context.tenantId, teamId);
        if (!team) return;
        const detail = [team.discipline, team.ageGroup].filter(Boolean).join(' · ');
        let title = '';
        let message = '';
        if (change === 'created') { title = 'Team created'; message = `A new team ${quoted(team.name)}${detail ? ` (${detail})` : ''} has been created.`; }
        if (change === 'updated') { title = 'Team updated'; message = `The details of team ${quoted(team.name)} have been updated.`; }
        if (change === 'deleted') { title = 'Team deleted'; message = `Team ${quoted(team.name)} has been deleted.`; }
        if (change === 'players') {
            const added = opts.added ?? [];
            const names = added.length ? await query<{ name: string }>(
                `SELECT concat_ws(' ', first_name, last_name) AS name FROM academics.students WHERE tenant_id = $1 AND student_id = ANY($2::uuid[]) ORDER BY first_name LIMIT 3`,
                [context.tenantId, added]) : [];
            const list = names.map(n => n.name).join(', ') + (added.length > names.length ? ` and ${added.length - names.length} more` : '');
            title = 'Players assigned';
            message = added.length
                ? `${list} ${added.length === 1 ? 'has' : 'have'} been assigned to team ${quoted(team.name)}.`
                : `The squad of team ${quoted(team.name)} has been updated${opts.removed ? ` (${opts.removed} removed)` : ''}.`;
        }
        await notifyStaff(context, {
            module: 'teams', eventType: `team.${change}`, title, message, page: '/dashboard/tournaments?view=teams',
            entityType: 'team', entityId: change === 'deleted' ? null : teamId, branchId: (team.branchId as string | null) ?? null,
            metadata: { teamId, name: team.name },
        });
    });
}

// ---------------------------------------------------------------------------------------------------------------
// Facilities and bookings
// ---------------------------------------------------------------------------------------------------------------

export function notifyFacility(context: RequestContext, facilityId: string, change: 'added' | 'updated') {
    return safe(async () => {
        const [f] = await query<Snapshot>(
            `SELECT name, facility_type AS "facilityType", branch_id AS "branchId" FROM activities.facilities WHERE tenant_id = $1 AND facility_id = $2`,
            [context.tenantId, facilityId]);
        if (!f) return;
        await notifyStaff(context, {
            module: 'facilities', eventType: `facility.${change}`,
            title: change === 'added' ? 'Facility added' : 'Facility updated',
            message: change === 'added' ? `A new facility ${quoted(f.name)} (${f.facilityType}) has been added.` : `Facility ${quoted(f.name)} has been updated.`,
            page: '/dashboard/facility-booking', entityType: 'facility', entityId: facilityId, branchId: (f.branchId as string | null) ?? null,
        });
    });
}

export function notifyBooking(context: RequestContext, bookingId: string, change: 'created' | 'cancelled') {
    return safe(async () => {
        const [b] = await query<Snapshot>(
            `SELECT f.name AS "facilityName", f.branch_id AS "branchId", b.batch_id AS "batchId", b.booking_date::text AS "bookingDate",
                    to_char(b.start_time, 'HH24:MI') AS "startTime", to_char(b.end_time, 'HH24:MI') AS "endTime", b.booked_for AS "bookedFor"
             FROM activities.facility_bookings b JOIN activities.facilities f ON f.facility_id = b.facility_id
             WHERE b.tenant_id = $1 AND b.booking_id = $2`, [context.tenantId, bookingId]);
        if (!b) return;
        const slot = `${dateLabel(b.bookingDate, b.startTime)}${b.endTime ? `–${dateLabel(b.bookingDate, b.endTime).split(', ')[1] ?? ''}` : ''}`;
        await notifyStaff(context, {
            module: 'facilities', eventType: `booking.${change}`,
            title: change === 'created' ? 'New facility booking' : 'Booking cancelled',
            message: change === 'created'
                ? `A new booking has been created for ${b.facilityName} on ${slot} (${b.bookedFor}).`
                : `The booking of ${b.facilityName} on ${slot} (${b.bookedFor}) has been cancelled.`,
            page: '/dashboard/facility-booking', entityType: 'booking', entityId: bookingId,
            branchId: (b.branchId as string | null) ?? null, batchId: (b.batchId as string | null) ?? null,
        });
    });
}

// ---------------------------------------------------------------------------------------------------------------
// Skill assessments
// ---------------------------------------------------------------------------------------------------------------

export async function readAssessment(tenantId: string, assessmentId: string): Promise<Snapshot | null> {
    const [row] = await query<Snapshot>(
        `SELECT a.title, a.kind, a.result, a.overall_score::text AS "overallScore", a.assessed_on::text AS "assessedOn",
                concat_ws(' ', s.first_name, s.last_name) AS "studentName", s.branch_id AS "branchId"
         FROM activities.assessments a JOIN academics.students s ON s.student_id = a.student_id
         WHERE a.tenant_id = $1 AND a.assessment_id = $2`, [tenantId, assessmentId]);
    return row ?? null;
}

export function notifyAssessment(context: RequestContext, assessmentId: string, change: 'completed' | 'updated' | 'result' | 'deleted', snapshot?: Snapshot | null) {
    return safe(async () => {
        const a = snapshot ?? await readAssessment(context.tenantId, assessmentId);
        if (!a) return;
        const score = a.overallScore ? ` (overall ${Number(a.overallScore)}/10)` : '';
        const result = a.result && a.result !== 'pending' ? String(a.result) : '';
        const copy = {
            completed: ['Assessment completed', `${quoted(a.title)} has been recorded for ${a.studentName}${score}.`],
            updated: ['Assessment updated', `${quoted(a.title)} for ${a.studentName} has been updated${score}.`],
            result: ['Assessment result published', `${a.studentName}'s result for ${quoted(a.title)} is ${result}${score}.`],
            deleted: ['Assessment deleted', `${quoted(a.title)} for ${a.studentName} has been deleted.`],
        }[change];
        await notifyStaff(context, {
            module: 'assessments', eventType: `assessment.${change}`, title: copy[0], message: copy[1],
            page: '/dashboard/skill-assessments', entityType: 'assessment', entityId: change === 'deleted' ? null : assessmentId,
            branchId: (a.branchId as string | null) ?? null,
        });
    });
}

// ---------------------------------------------------------------------------------------------------------------
// Equipment and the other stock kinds
// ---------------------------------------------------------------------------------------------------------------

const STOCK_PAGES: Record<string, string> = {
    equipment: '/dashboard/equipment', uniform: '/dashboard/uniforms', costume: '/dashboard/costumes',
    instrument: '/dashboard/instrument-rental', kit: '/dashboard/material-kits',
};

export async function readItem(tenantId: string, itemId: string): Promise<Snapshot | null> {
    const [row] = await query<Snapshot>(
        `SELECT kind, name, category, total_quantity AS "totalQuantity", condition, branch_id AS "branchId"
         FROM activities.inventory_items WHERE tenant_id = $1 AND item_id = $2`, [tenantId, itemId]);
    return row ?? null;
}

export function notifyItem(context: RequestContext, itemId: string, change: 'added' | 'updated' | 'deleted' | 'maintenance', snapshot?: Snapshot | null) {
    return safe(async () => {
        const item = snapshot ?? await readItem(context.tenantId, itemId);
        if (!item) return;
        const kind = String(item.kind ?? 'equipment');
        const category = item.category ? `${String(item.category).toLowerCase()} ` : '';
        const noun = kind === 'equipment' ? 'equipment' : kind;
        const copy = {
            added: ['Equipment added', `New ${category}${noun} has been added: ${item.name} (${item.totalQuantity} in stock).`],
            updated: ['Equipment updated', `${item.name} has been updated.`],
            deleted: ['Equipment removed', `${item.name} has been removed from stock.`],
            maintenance: ['Maintenance required', `${item.name} has been marked as damaged and needs maintenance.`],
        }[change];
        await notifyStaff(context, {
            module: 'equipment', eventType: `equipment.${change}`, title: copy[0], message: copy[1],
            priority: change === 'maintenance' ? 'high' : 'normal',
            page: STOCK_PAGES[kind] ?? STOCK_PAGES.equipment, entityType: 'inventory_item', entityId: change === 'deleted' ? null : itemId,
            branchId: (item.branchId as string | null) ?? null, metadata: { kind },
        });
    });
}

export function notifyIssue(context: RequestContext, issueId: string, change: 'issued' | 'returned' | 'lost' | 'damaged') {
    return safe(async () => {
        const [row] = await query<Snapshot>(
            `SELECT it.item_id AS "itemId", it.kind, it.name, it.branch_id AS "branchId", i.quantity,
                    COALESCE(concat_ws(' ', s.first_name, s.last_name), u.full_name) AS "holder"
             FROM activities.inventory_issues i JOIN activities.inventory_items it ON it.item_id = i.item_id
             LEFT JOIN academics.students s ON s.student_id = i.student_id
             LEFT JOIN identity_app.users u ON u.user_id = i.staff_user_id
             WHERE i.tenant_id = $1 AND i.issue_id = $2`, [context.tenantId, issueId]);
        if (!row) return;
        const qty = `${row.quantity} × ${row.name}`;
        const copy = {
            issued: ['Equipment issued', `${qty} issued to ${row.holder}.`],
            returned: ['Equipment returned', `${row.holder} returned ${row.name}.`],
            lost: ['Equipment lost', `${row.name} issued to ${row.holder} has been marked as lost.`],
            damaged: ['Maintenance required', `${row.name} returned by ${row.holder} is damaged and needs maintenance.`],
        }[change];
        await notifyStaff(context, {
            module: 'equipment', eventType: `equipment.${change}`, title: copy[0], message: copy[1],
            priority: change === 'damaged' || change === 'lost' ? 'high' : 'normal',
            page: STOCK_PAGES[String(row.kind)] ?? STOCK_PAGES.equipment, entityType: 'inventory_item', entityId: row.itemId as string,
            branchId: (row.branchId as string | null) ?? null,
        });
    });
}

// ---------------------------------------------------------------------------------------------------------------
// Memberships
// ---------------------------------------------------------------------------------------------------------------

export function notifyMembership(context: RequestContext, membershipId: string, change: 'created' | 'renewed' | 'paused' | 'resumed' | 'cancelled' | 'updated') {
    return safe(async () => {
        const [m] = await query<Snapshot>(
            `SELECT m.plan_name AS "planName", m.end_date::text AS "endDate", concat_ws(' ', s.first_name, s.last_name) AS "studentName", s.branch_id AS "branchId"
             FROM activities.memberships m JOIN academics.students s ON s.student_id = m.student_id
             WHERE m.tenant_id = $1 AND m.membership_id = $2`, [context.tenantId, membershipId]);
        if (!m) return;
        const copy = {
            created: ['Membership created', `A ${quoted(m.planName)} membership has been created for ${m.studentName} (valid until ${dateLabel(m.endDate)}).`],
            renewed: ['Membership renewed', `A membership has been renewed successfully: ${m.studentName}'s ${quoted(m.planName)} now runs until ${dateLabel(m.endDate)}.`],
            paused: ['Membership paused', `${m.studentName}'s ${quoted(m.planName)} membership has been paused.`],
            resumed: ['Membership resumed', `${m.studentName}'s ${quoted(m.planName)} membership has been resumed.`],
            cancelled: ['Membership cancelled', `${m.studentName}'s ${quoted(m.planName)} membership has been cancelled.`],
            updated: ['Membership updated', `${m.studentName}'s ${quoted(m.planName)} membership has been updated.`],
        }[change];
        await notifyStaff(context, {
            module: 'memberships', eventType: `membership.${change}`, title: copy[0], message: copy[1],
            page: '/dashboard/memberships', entityType: 'membership', entityId: membershipId, branchId: (m.branchId as string | null) ?? null,
        });
    });
}

// ---------------------------------------------------------------------------------------------------------------
// Expenses
// ---------------------------------------------------------------------------------------------------------------

export function notifyExpense(context: RequestContext, expenseId: string, change: 'added' | 'updated' | 'voided' | 'deleted', snapshot?: Snapshot | null) {
    return safe(async () => {
        const [row] = snapshot ? [snapshot] : await query<Snapshot>(
            `SELECT title AS description, category, amount::text AS amount, branch_id AS "branchId" FROM billing.expenses WHERE tenant_id = $1 AND expense_id = $2`,
            [context.tenantId, expenseId]);
        if (!row) return;
        const amount = `₹${Number(row.amount ?? 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
        const copy = {
            added: ['Expense added', `A new ${String(row.category ?? '').toLowerCase()} expense of ${amount} has been added: ${row.description}.`],
            updated: ['Expense updated', `The expense ${quoted(row.description)} (${amount}) has been updated.`],
            voided: ['Expense voided', `The expense ${quoted(row.description)} (${amount}) has been voided.`],
            deleted: ['Expense deleted', `The expense ${quoted(row.description)} (${amount}) has been deleted.`],
        }[change];
        await notifyStaff(context, {
            module: 'expenses', eventType: `expense.${change}`, title: copy[0], message: copy[1],
            page: '/dashboard/expenses', entityType: 'expense', entityId: change === 'deleted' ? null : expenseId,
            branchId: (row.branchId as string | null) ?? null,
        });
    });
}

// ---------------------------------------------------------------------------------------------------------------
// Programs (courses) and batches: names for the messages
// ---------------------------------------------------------------------------------------------------------------

/** The batch's name, its program's title and its coach's name, for messages such as "Coach X has been assigned to Y". */
export async function batchLabels(tenantId: string, batchId: string | null | undefined) {
    if (!batchId) return null;
    const [row] = await query<{ batchName: string; programName: string | null; coachName: string | null }>(
        `SELECT b.name AS "batchName", c.title AS "programName", u.full_name AS "coachName"
         FROM academics.batches b LEFT JOIN academics.courses c ON c.course_id = b.course_id
         LEFT JOIN identity_app.users u ON u.user_id = b.instructor_user_id
         WHERE b.tenant_id = $1 AND b.batch_id = $2`, [tenantId, batchId]);
    return row ?? null;
}
