import { NextRequest } from 'next/server';
import { callFn } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { can } from '@/lib/auth';
import { ok, fail, problem } from '@/lib/api/respond';
import { requireStudentInScope } from '@/lib/api/scope';
import { branchForWrite, checkEntries, mergeHiddenEntries, readObject, requireRecordInScope, scopeActivityRows } from '@/lib/activities/scope';
import { query } from '@/lib/db/db';
import { notifyGuardians } from '@/lib/notifications/service';
import { notifyEvent, readEvent } from '@/lib/notifications/activity';
import { writeAudit } from '@/lib/billing/credit-ledger';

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
        if (await managedByTournaments(context.tenantId, body.eventId)) return problem(context, req, 409, 'Conflict', MANAGED);
        if (body.action === 'complete') {
            // Read once, so that every spelling the database accepts as true needs the manager's permission (S6-38)
            const correct = String(body.correct ?? '').trim().toLowerCase() === 'true';
            if (correct && !context.isPlatformAdmin && !can(context.actorRole, 'students.write')) {
                return problem(context, req, 403, 'Forbidden', 'Only a manager can correct a saved result.');
            }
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
                    return problem(context, req, 400, 'Validation Error',
                        `Only athletes of ${outside[0].branch} can be entered. Not in this branch: ${outside.map(o => o.name).join(', ')}.`);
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

            if (evMeta?.kind === 'tournament' && entryFee > 0) {
                const dueDate = evMeta.registration_deadline || evMeta.event_date;
                const dueDt = new Date(`${dueDate}T00:00:00`);
                const yyyymm = `${dueDt.getFullYear()}${String(dueDt.getMonth() + 1).padStart(2, '0')}`;
                const period = dueDt.toLocaleString('en-US', { month: 'short', year: 'numeric' });
                const designation = `Tournament Entry: ${evMeta.title}`.slice(0, 200);

                for (const studentId of added) {
                    const idempKey = `tournament-entry-${body.eventId}-${studentId}`;
                    const [existingInv] = await query<{ invoice_id: string; status: string }>(
                        `SELECT invoice_id, status FROM billing.invoices WHERE tenant_id = $1 AND idempotency_key = $2 LIMIT 1`,
                        [context.tenantId, idempKey]
                    );
                    if (existingInv) {
                        if (existingInv.status === 'void') {
                            await query(
                                `UPDATE billing.invoices
                                 SET status = 'pending', subtotal_amount = $3, total_amount = $3, balance_amount = $3,
                                     due_date = $4, designation = $5, updated_at = NOW()
                                 WHERE tenant_id = $1 AND invoice_id = $2`,
                                [context.tenantId, existingInv.invoice_id, entryFee, dueDate, designation]
                            );
                            await query(
                                `UPDATE billing.invoice_items SET amount = $3, description = $4 WHERE tenant_id = $1 AND invoice_id = $2`,
                                [context.tenantId, existingInv.invoice_id, entryFee, designation]
                            );
                        }
                        continue;
                    }

                    const countRows = await query<{ count: string }>(
                        `SELECT COUNT(*) AS count FROM billing.invoices WHERE tenant_id = $1 AND invoice_number LIKE $2`,
                        [context.tenantId, `INV-${yyyymm}-%`]
                    );
                    let seq = parseInt(countRows[0]?.count || '0', 10) + 1;
                    let invNo = `INV-${yyyymm}-${String(seq).padStart(4, '0')}`;
                    while (true) {
                        const clash = await query<{ invoice_id: string }>(
                            `SELECT invoice_id FROM billing.invoices WHERE tenant_id = $1 AND invoice_number = $2 LIMIT 1`,
                            [context.tenantId, invNo]
                        );
                        if (clash.length === 0) break;
                        seq += 1;
                        invNo = `INV-${yyyymm}-${String(seq).padStart(4, '0')}`;
                    }

                    const [invRow] = await query<{ invoice_id: string }>(
                        `INSERT INTO billing.invoices (
                            tenant_id, invoice_number, student_id, billing_period,
                            subtotal_amount, total_amount, paid_amount, balance_amount,
                            due_date, status, designation, idempotency_key
                        ) VALUES ($1, $2, $3, $4, $5, $5, 0, $5, $6, 'pending', $7, $8)
                        RETURNING invoice_id`,
                        [context.tenantId, invNo, studentId, period, entryFee, dueDate, designation, idempKey]
                    );
                    if (invRow?.invoice_id) {
                        await query(
                            `INSERT INTO billing.invoice_items (tenant_id, invoice_id, item_type, description, amount)
                             VALUES ($1, $2, 'fee_head', $3, $4)`,
                            [context.tenantId, invRow.invoice_id, designation, entryFee]
                        );
                    }
                }

                for (const studentId of removed) {
                    const idempKey = `tournament-entry-${body.eventId}-${studentId}`;
                    await query(
                        `UPDATE billing.invoices
                         SET status = 'void', balance_amount = 0, updated_at = NOW()
                         WHERE tenant_id = $1 AND idempotency_key = $2 AND paid_amount = 0 AND status IN ('pending', 'overdue')`,
                        [context.tenantId, idempKey]
                    );
                }
            }

            if (added.length > 0) {
                const ev = await eventStudents(body.eventId);
                await notifyGuardians({
                    tenantId: context.tenantId, studentIds: added, page: portalPage(ev.kind), module: 'students',
                    eventType: 'event.entered.parent', title: 'Entered for an event',
                    message: evMeta?.kind === 'tournament' && entryFee > 0
                        ? `Your child has been entered for "${ev.title}". An entry fee invoice of ₹${entryFee} has been generated.`
                        : `Your child has been entered for "${ev.title}".`,
                    entityType: 'event', entityId: body.eventId, createdBy: context.actorId,
                });
            }
            return ok(context, result);
        }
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
        if (await managedByTournaments(context.tenantId, eventId)) return problem(context, req, 409, 'Conflict', MANAGED);
        const [ev] = await query<{ title: string; kind: string; status: string; event_date: string }>(
            `SELECT title, kind, status, event_date::text FROM activities.events WHERE tenant_id = $1 AND event_id = $2`, [context.tenantId, eventId]);
        if (!ev) return problem(context, req, 404, 'Not Found', 'Event not found.');
        const snapshot = await readEvent(context.tenantId, eventId as string);
        const entered = ev.status === 'scheduled' ? await eventStudents(eventId as string) : { ids: [] as string[] };
        // Fixtures of a deleted tournament are not played: they are cancelled, their past results stay (S6-41)
        if (ev.kind === 'tournament' && ev.status === 'scheduled') await callFn('activities.fn_event_cancel', context.tenantId, context.actorId, eventId, null);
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

