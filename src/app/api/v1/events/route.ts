import { NextRequest } from 'next/server';
import { callFn } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { can } from '@/lib/auth';
import { ok, fail, problem } from '@/lib/api/respond';
import { requireStudentInScope, studentIdsInScope } from '@/lib/api/scope';
import { branchForWrite, checkEntries, mergeHiddenEntries, readObject, requireRecordInScope, scopeActivityRows } from '@/lib/activities/scope';
import { query } from '@/lib/db/db';
import { notifyGuardians } from '@/lib/notifications/service';
import { notifyEvent, readEvent } from '@/lib/notifications/activity';
import { writeAudit } from '@/lib/billing/credit-ledger';
import { academyCategory, requireKindInAcademy, requireRecordKindInAcademy } from '@/lib/activities/academy-type';
import { invalid } from '@/lib/api/validate';
import { raiseChargeInvoice, voidUnpaidCharge } from '@/lib/billing/charge-invoice';

/** What an event's entry fee is called on its invoice; matches have no entry fee. */
// A music academy's recital is invoiced as a "Performance Entry" (simple names); older "Recital Entry" invoices are still recognised
const ENTRY_NOUN: Record<string, string> = { tournament: 'Tournament', recital: 'Performance', performance: 'Performance', exhibition: 'Exhibition', grading: 'Grading' };
/** Invoice key of one entrant's entry fee (tournaments keep their original key, so older invoices are still found). */
const entryKey = (kind: string, eventId: string, studentId: string) => `${kind === 'tournament' ? 'tournament' : 'event'}-entry-${eventId}-${studentId}`;

/** An event that will not take place bills nobody: the entrants' unpaid entry-fee invoices are voided, paid ones are kept (QA NEW-C1). */
async function voidEntryCharges(tenantId: string, eventId: string, kind: string) {
    if (!ENTRY_NOUN[kind]) return;
    const entrants = await query<{ student_id: string }>(`SELECT student_id FROM activities.event_participants WHERE event_id = $1`, [eventId]);
    for (const e of entrants) await voidUnpaidCharge(tenantId, entryKey(kind, eventId, e.student_id));
}

/**
 * Clear messages for the fields the database words for sports (QA BUG-C08) or with an older limit (QA BUG-C16):
 * the discipline of a recital or performance, and the entry fee (0 to 10,00,000).
 */
function checkEventFields(body: Record<string, unknown>) {
    if (typeof body.discipline === 'string' && body.discipline.trim().length > 80) invalid('Discipline must be at most 80 characters.');
    const fee = body.entryFee;
    if (fee !== undefined && fee !== null && fee !== '') {
        const n = Number(fee);
        if (!Number.isFinite(n) || n < 0 || n > 1_000_000) invalid('Entry fee must be between 0 and 10,00,000.');
        if (Math.round(n * 100) !== n * 100) invalid('Entry fee can have at most 2 decimals.');
    }
}

/** Students taking part in an event: its entrants, the roster of the team playing a match, and the teams in a tournament's fixtures. */
async function eventStudents(eventId: string): Promise<{ title: string; kind: string; ids: string[] }> {
    const [e] = await query<{ title: string; kind: string; team_id: string | null }>(`SELECT title, kind, team_id FROM activities.events WHERE event_id = $1`, [eventId]);
    if (!e) return { title: '', kind: '', ids: [] };
    const rows = await query<{ student_id: string }>(
        `SELECT student_id FROM activities.event_participants WHERE event_id = $1
         UNION SELECT student_id FROM activities.team_members WHERE team_id = $2
         UNION SELECT tm.student_id FROM activities.events f JOIN activities.team_members tm ON tm.team_id = f.team_id
               WHERE to_jsonb(f) ->> 'tournament_id' = $1::text AND f.status <> 'completed' AND f.tenant_id = (SELECT tenant_id FROM activities.events WHERE event_id = $1::uuid)`,
        [eventId, e.team_id]);
    return { title: e.title, kind: e.kind, ids: rows.map(r => r.student_id) };
}

/**
 * Instructors and Staff limited to their batches record results only of their own events: a match of the team they coach,
 * or an event whose entrants (and every learner named in the results) are all in their batches (or that has none). A branch-wide check let any
 * instructor of the branch publish another instructor's recital results, which only a manager can correct (QA E2E-1).
 * Returns the refusal message, or null when the user may record the results.
 */
async function resultsOutOfScope(context: { tenantId: string; actorId: string }, scoped: Set<string>, eventId: string, body: Record<string, unknown>) {
    const [ev] = await query<{ coach: string | null }>(
        `SELECT t.coach_user_id AS coach FROM activities.events e LEFT JOIN activities.teams t ON t.team_id = e.team_id
         WHERE e.tenant_id = $1 AND e.event_id = $2`, [context.tenantId, eventId]);
    if (ev?.coach && ev.coach === context.actorId) return null;
    const entrants = (await eventStudents(eventId)).ids;
    const named = Array.isArray(body.results) ? body.results.map(r => String((r as { studentId?: unknown })?.studentId ?? '')).filter(Boolean) : [];
    const others = [...new Set([...entrants, ...named])].filter(id => !scoped.has(id));
    // An event without entrants (a team with no players yet, a tournament with no entries) names no one else's learners
    if (others.length > 0) {
        return 'You can record results only for an event whose entrants are all in your batches (or a match of the team you coach). Ask a manager to record these results.';
    }
    return null;
}

const KINDS = ['match', 'tournament', 'performance', 'recital', 'exhibition', 'grading'];

/**
 * Tournaments created in Tournament Management (a type is set), and their matches, are changed only there, where entries,
 * fees, results (draft → confirm) and knockout progression follow their rules (QA retest NEW-1). Older tournaments keep this API.
 */
async function managedByTournaments(tenantId: string, eventId: unknown) {
    const [row] = await query<{ found: number }>(
        `SELECT 1 AS found FROM activities.events e LEFT JOIN activities.events t ON t.event_id = e.tournament_id
         WHERE e.tenant_id = $1 AND e.event_id::text = $2
           AND ((e.kind = 'tournament' AND e.tournament_type IS NOT NULL) OR (t.event_id IS NOT NULL AND t.tournament_type IS NOT NULL))`,
        [tenantId, String(eventId ?? '')]).catch(() => []);
    return Boolean(row);
}
const MANAGED = 'This tournament is managed on the Tournaments page (open the tournament to change it or its matches).';
/** The parent-portal page a notification about this kind of event opens */
const portalPage = (kind: string) => kind === 'tournament' ? 'tournaments' as const : kind === 'match' ? 'matches' as const : 'activities' as const;

/**
 * Events API — matches, tournaments, performances, recitals, exhibitions and gradings.
 * GET  → ?kind=match|tournament|…
 * POST → { kind, title, eventDate, … }   (match: teamId and opponent required; tournamentId makes it a fixture of that tournament)
 * PUT  → { eventId, ...fields }                                   edit a scheduled event (branchId / tournamentId left out keep their value)
 *        { eventId, action: 'participants', participants: [{ studentId, entryCategory? }] }
 *        { eventId, action: 'complete', ourScore?, opponentScore?, result?, results?: [{ studentId, result }] }
 *          other events also take winner?; correct: true replaces the result of a completed event (needs students.write)
 *        { eventId, action: 'cancel', reason? }                    a tournament's scheduled fixtures are cancelled with it
 */
export async function GET(req: NextRequest) {
    const context = await authorize(req, 'academics.read');
    if (context instanceof Response) return context;
    try {
        const kind = req.nextUrl.searchParams.get('kind');
        if (kind && !KINDS.includes(kind)) return problem(context, req, 400, 'Validation Error', 'Unknown event type.');
        await requireKindInAcademy(context, 'event', kind);
        let rows = await callFn<Array<Record<string, unknown>>>('activities.fn_event_list', context.tenantId, context.branchId, kind || null);
        // Tournament Management (migration 043): drafts are flagged, and matches of individual tournaments (no team) are
        // managed on the tournament's page, not in Teams & Matches
        const extra = await query<{ event_id: string; is_draft: boolean; code: string | null; tournament_type: string | null; managed: boolean }>(
            `SELECT e.event_id, e.is_draft, e.code, e.tournament_type, (e.tournament_type IS NOT NULL OR t.tournament_type IS NOT NULL) AS managed
             FROM activities.events e LEFT JOIN activities.events t ON t.event_id = e.tournament_id WHERE e.tenant_id = $1 AND e.event_id = ANY($2::uuid[])`,
            [context.tenantId, rows.map(r => String(r.eventId))]).catch(() => []);
        const byId = new Map(extra.map(x => [x.event_id, x]));
        rows = rows.filter(r => !(r.kind === 'match' && r.tournamentId && !r.teamId))
            .map(r => { const x = byId.get(String(r.eventId)); return x ? { ...r, isDraft: x.is_draft, code: x.code, tournamentType: x.tournament_type, managed: x.managed } : r; });
        return ok(context, await scopeActivityRows(context, rows));
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function POST(req: NextRequest) {
    const context = await authorize(req, 'students.write');
    if (context instanceof Response) return context;
    try {
        const body = await readObject(req);
        await requireKindInAcademy(context, 'event', body.kind);
        checkEventFields(body);
        const payload = { ...body, eventId: null, branchId: branchForWrite(context, body?.branchId) };
        const result = await callFn<{ eventId: string }>('activities.fn_event_save', context.tenantId, context.actorId, payload);
        await notifyEvent(context, result.eventId, 'created');
        const ev = await eventStudents(result.eventId);
        if (ev.kind === 'match' && ev.ids.length > 0) {
            await notifyGuardians({
                tenantId: context.tenantId, studentIds: ev.ids, page: portalPage(ev.kind), module: 'students',
                eventType: 'event.scheduled.parent', title: 'Match scheduled',
                message: `"${ev.title}" is scheduled for your child's team on ${String(body.eventDate).slice(0, 10)}.`, entityType: 'event', entityId: result.eventId, createdBy: context.actorId,
            });
        }
        return ok(context, result, 201);
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function PUT(req: NextRequest) {
    // Coaches and instructors may record results; editing and entries need students.write
    const context = await authorize(req, 'attendance.write');
    if (context instanceof Response) return context;
    try {
        const body = await readObject(req);
        await requireRecordInScope(context, 'event', body?.eventId);
        await requireRecordKindInAcademy(context, 'event', body.eventId);
        if (await managedByTournaments(context.tenantId, body.eventId)) return problem(context, req, 409, 'Conflict', MANAGED);
        if (body.action === 'complete') {
            // Read once, so that every spelling the database accepts as true needs the manager's permission (S6-38)
            const correct = String(body.correct ?? '').trim().toLowerCase() === 'true';
            if (correct && !context.isPlatformAdmin && !can(context.actorRole, 'students.write')) {
                return problem(context, req, 403, 'Forbidden', 'Only a manager can correct a saved result.');
            }
            const scoped = await studentIdsInScope(context);
            const refusal = scoped ? await resultsOutOfScope(context, scoped, body.eventId, body) : null;
            if (refusal) return problem(context, req, 403, 'Forbidden', refusal);
            const result = await callFn('activities.fn_event_complete', context.tenantId, context.actorId, body.eventId, { ...body, correct });
            await notifyEvent(context, body.eventId, correct ? 'result_corrected' : 'result');
            const ev = await eventStudents(body.eventId);
            await notifyGuardians({
                tenantId: context.tenantId, studentIds: ev.ids, page: portalPage(ev.kind), module: 'students',
                eventType: 'event.result.parent', title: correct ? 'Result corrected' : ev.kind === 'match' ? 'Match result' : 'Results published',
                message: correct ? `The result of "${ev.title}" was corrected.` : `Results for "${ev.title}" are in.`, entityType: 'event', entityId: body.eventId, createdBy: context.actorId,
            });
            return ok(context, result);
        }
        if (!context.isPlatformAdmin && !can(context.actorRole, 'students.write')) {
            return problem(context, req, 403, 'Forbidden', `Your role (${context.actorRole}) does not allow this action.`);
        }
        if (body.action === 'cancel') {
            const result = await callFn('activities.fn_event_cancel', context.tenantId, context.actorId, body.eventId, body.reason ?? null);
            await notifyEvent(context, body.eventId, 'cancelled');
            const ev = await eventStudents(body.eventId);
            await voidEntryCharges(context.tenantId, body.eventId, ev.kind);
            await notifyGuardians({
                tenantId: context.tenantId, studentIds: ev.ids, page: portalPage(ev.kind), module: 'students',
                eventType: 'event.cancelled.parent', title: ev.kind === 'match' ? 'Match cancelled' : 'Event cancelled',
                message: `"${ev.title}" has been cancelled by the academy.`, entityType: 'event', entityId: body.eventId, createdBy: context.actorId,
            });
            return ok(context, result);
        }
        if (body.action === 'participants') {
            // Tournament entries are managed by Tournament Management (eligibility, approval, capacity, fees) (QA BUG-T-05)
            // Only tournaments managed there (a type set, or entries it created); older tournaments keep this path
            const [managed] = await query<{ found: number }>(
                `SELECT 1 AS found FROM activities.events e WHERE e.tenant_id = $1 AND e.event_id = $2 AND e.kind = 'tournament'
                   AND (e.tournament_type IS NOT NULL OR EXISTS (SELECT 1 FROM activities.event_participants p WHERE p.event_id = e.event_id AND (p.entry_no IS NOT NULL OR p.entry_status <> 'approved')))`,
                [context.tenantId, body.eventId]).catch(() => []);
            if (managed) return problem(context, req, 409, 'Conflict', 'Register tournament entries on the tournament\'s Entries tab.');
            if (!Array.isArray(body.participants)) return problem(context, req, 400, 'Validation Error', 'participants must be a list.');
            checkEntries(body.participants, 'entry');
            for (const p of body.participants) {
                if (typeof p?.studentId === 'string') await requireStudentInScope(context, p.studentId);
            }
            const current = await query<{ studentId: string; entryCategory: string | null }>(
                `SELECT student_id AS "studentId", entry_category AS "entryCategory" FROM activities.event_participants WHERE event_id = $1`, [body.eventId]);
            // Entrants the user cannot see stay entered untouched (QA S-013)
            const participants = await mergeHiddenEntries(context, body.participants, current);
            // An event of one branch takes only that branch's students; people already entered may stay
            const before = new Set(current.map(c => c.studentId));
            const added = participants.map((p: { studentId?: unknown }) => String(p.studentId)).filter(id => !before.has(id));
            if (added.length > 0) {
                const outside = await query<{ name: string; branch: string }>(
                    `SELECT s.first_name || ' ' || s.last_name AS name, br.name AS branch
                     FROM activities.events e JOIN tenant.branches br ON br.branch_id = e.branch_id
                     JOIN academics.students s ON s.tenant_id = e.tenant_id AND s.student_id = ANY($3::uuid[])
                     WHERE e.tenant_id = $1 AND e.event_id = $2 AND NOT activities.student_in_branch(s.student_id, s.branch_id, e.branch_id)
                     ORDER BY 1`, [context.tenantId, body.eventId, added]);
                if (outside.length > 0) {
                    const category = await academyCategory(context.tenantId);
                    const who = category === 'sports' ? 'athletes' : 'students';
                    return problem(context, req, 400, 'Validation Error',
                        `Only ${who} of ${outside[0].branch} can be entered. Not in this branch: ${outside.map(o => o.name).join(', ')}.`);
                }
            }
            const result = await callFn('activities.fn_event_participants_set', context.tenantId, context.actorId, body.eventId, JSON.stringify(participants));
            const [evMeta] = await query<{ title: string; kind: string; entry_fee: string; event_date: string; registration_deadline: string | null }>(
                `SELECT title, kind, COALESCE(entry_fee, 0)::text AS entry_fee, event_date::text AS event_date, registration_deadline::text AS registration_deadline
                 FROM activities.events WHERE tenant_id = $1 AND event_id = $2`,
                [context.tenantId, body.eventId]
            );
            const entryFee = Number(evMeta?.entry_fee ?? 0);
            const afterIds = new Set(participants.map((p: { studentId?: unknown }) => String(p.studentId)));
            const removed = Array.from(before).filter(id => !afterIds.has(id));
            if (added.length > 0 || removed.length > 0) await notifyEvent(context, body.eventId, 'entries', { added: added.length, removed: removed.length });

            // Every event with an entry fee (tournament, recital, performance, exhibition) bills each new entrant (QA BUG-C05)
            const billed = Boolean(evMeta && ENTRY_NOUN[evMeta.kind]);
            if (billed && entryFee > 0) {
                const dueDate = evMeta.registration_deadline || evMeta.event_date;
                const designation = `${ENTRY_NOUN[evMeta.kind]} Entry: ${evMeta.title}`;
                for (const studentId of added) {
                    await raiseChargeInvoice({ tenantId: context.tenantId, studentId, amount: entryFee, designation, dueDate, key: entryKey(evMeta.kind, body.eventId, studentId) });
                }
                for (const studentId of removed) await voidUnpaidCharge(context.tenantId, entryKey(evMeta.kind, body.eventId, studentId));
            }

            if (added.length > 0) {
                const ev = await eventStudents(body.eventId);
                await notifyGuardians({
                    tenantId: context.tenantId, studentIds: added, page: portalPage(ev.kind), module: 'students',
                    eventType: 'event.entered.parent', title: 'Entered for an event',
                    message: billed && entryFee > 0
                        ? `Your child has been entered for "${ev.title}". An entry fee invoice of ₹${entryFee} has been generated.`
                        : `Your child has been entered for "${ev.title}".`,
                    entityType: 'event', entityId: body.eventId, createdBy: context.actorId,
                });
            }
            return ok(context, result);
        }
        checkEventFields(body);
        const payload: Record<string, unknown> = { ...body };
        if (context.restrictedBranchId || 'branchId' in body) payload.branchId = branchForWrite(context, body.branchId);
        const when = () => query<{ at: string; label: string }>(
            `SELECT concat_ws('|', event_date, start_time, venue) AS at, concat_ws(', ', to_char(event_date, 'DD Mon YYYY'), to_char(start_time, 'HH24:MI'), venue) AS label
             FROM activities.events WHERE event_id = $1`, [body.eventId]);
        const [before] = await when();
        const result = await callFn('activities.fn_event_save', context.tenantId, context.actorId, payload);
        const [after] = await when();
        await notifyEvent(context, body.eventId, before && after && before.at !== after.at ? 'rescheduled' : 'updated');
        // Families plan around the date, time and place: tell them when one of these changes
        if (before && after && before.at !== after.at) {
            const ev = await eventStudents(body.eventId);
            await notifyGuardians({
                tenantId: context.tenantId, studentIds: ev.ids, page: portalPage(ev.kind), module: 'students',
                eventType: 'event.moved.parent', title: ev.kind === 'match' ? 'Match rescheduled' : 'Event rescheduled',
                message: `"${ev.title}" is now on ${after.label}.`, entityType: 'event', entityId: body.eventId, createdBy: context.actorId,
            });
        }
        return ok(context, result);
    } catch (err) {
        return fail(err, context, req);
    }
}

/**
 * Deletes an event, match or tournament (?eventId=) with its entries. Needs students.write and the event's branch
 * (branch users cannot delete academy-wide events). Parents of entered students are told when an upcoming one is removed.
 */
export async function DELETE(req: NextRequest) {
    const context = await authorize(req, 'students.write');
    if (context instanceof Response) return context;
    try {
        const eventId = req.nextUrl.searchParams.get('eventId');
        await requireRecordInScope(context, 'event', eventId);
        await requireRecordKindInAcademy(context, 'event', eventId);
        if (await managedByTournaments(context.tenantId, eventId)) return problem(context, req, 409, 'Conflict', MANAGED);
        const [ev] = await query<{ title: string; kind: string; status: string; event_date: string }>(
            `SELECT title, kind, status, event_date::text FROM activities.events WHERE tenant_id = $1 AND event_id = $2`, [context.tenantId, eventId]);
        if (!ev) return problem(context, req, 404, 'Not Found', 'Event not found.');
        const snapshot = await readEvent(context.tenantId, eventId as string);
        const entered = ev.status === 'scheduled' ? await eventStudents(eventId as string) : { ids: [] as string[] };
        // Fixtures of a deleted tournament are not played: they are cancelled, their past results stay (S6-41)
        if (ev.kind === 'tournament' && ev.status === 'scheduled') await callFn('activities.fn_event_cancel', context.tenantId, context.actorId, eventId, null);
        // A deleted upcoming event bills nobody (QA NEW-C1); a completed one keeps its invoices
        if (ev.status === 'scheduled') await voidEntryCharges(context.tenantId, eventId as string, ev.kind);
        await query('DELETE FROM activities.events WHERE tenant_id = $1 AND event_id = $2', [context.tenantId, eventId]);
        await writeAudit({ query }, {
            tenantId: context.tenantId, actorId: context.actorId, action: 'event.deleted', entityType: 'event', entityId: eventId as string,
            details: { title: ev.title, kind: ev.kind, status: ev.status, eventDate: ev.event_date },
        });
        await notifyEvent(context, eventId as string, 'deleted', { snapshot });
        if (entered.ids.length > 0) {
            await notifyGuardians({
                tenantId: context.tenantId, studentIds: entered.ids, page: portalPage(ev.kind), module: 'students',
                eventType: 'event.removed.parent', title: ev.kind === 'match' ? 'Match removed' : 'Event removed',
                message: `"${ev.title}" on ${ev.event_date} has been removed by the academy.`, entityType: 'event', entityId: eventId as string, createdBy: context.actorId,
            });
        }
        return ok(context, { eventId, deleted: true });
    } catch (err) {
        return fail(err, context, req);
    }
}

