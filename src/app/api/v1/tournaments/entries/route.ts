import { requireModuleInAcademy } from '@/lib/activities/academy-type';
import { NextRequest } from 'next/server';
import { query, withTransaction } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import * as v from '@/lib/api/validate';
import { studentIdsVisible } from '@/lib/api/scope';
import { writeAudit } from '@/lib/billing/credit-ledger';
import { joinUpcomingMatches, leaveUpcomingMatches, listCandidates } from '@/lib/activities/tournament-setup';
import { emitNotification, notifyGuardians } from '@/lib/notifications/service';
import {
    LIVE_ENTRY, academyNow, checkEligibility, ensureEntryInvoice, entryPayments, loadTournament, placesTaken, requireOpen, requireTournamentManager, requireTournamentSchema, today, voidEntryInvoice,
} from '@/lib/activities/tournaments';

/**
 * Tournament entries (registrations): event_participants rows of the tournament, one per existing student.
 * GET  ?tournamentId=                      entries with payment status
 * GET  ?tournamentId=&candidates=1&search=&branchId=&batchId=   students that can be registered (eligibility shown)
 * POST { tournamentId, studentIds: [], teamId?, approve? }      register (pending; approve: true approves at once)
 * PUT  { tournamentId, studentIds: [], action: 'approve'|'reject'|'cancel'|'assign_team', teamId?, note? }
 * Reads academics.read; changes students.write (branch users: their own branch's tournaments).
 */

export async function GET(req: NextRequest) {
    const context = await authorize(req, 'academics.read');
    if (context instanceof Response) return context;
    try {
        await requireModuleInAcademy(context, 'tournaments');
        await requireTournamentSchema();
        const sp = req.nextUrl.searchParams;
        const t = await loadTournament(context, sp.get('tournamentId'));
        const visible = await studentIdsVisible(context);

        if (sp.get('candidates') === '1') {
            return ok(context, await listCandidates(context, t, {
                search: sp.get('search') ?? '', batchId: v.uuid(sp.get('batchId') || null, 'Batch', { optional: true }), branchId: v.uuid(sp.get('branchId') || null, 'Branch', { optional: true }),
            }));
        }

        const rows = await query<{ studentId: string; entryNo: number | null; name: string; enrollmentNumber: string; branchName: string | null; teamId: string | null; teamName: string | null;
            entryStatus: string; registeredAt: string; reviewedAt: string | null; reviewNote: string | null; result: string | null }>(
            `SELECT p.student_id AS "studentId", p.entry_no AS "entryNo", concat_ws(' ', s.first_name, s.last_name) AS name, s.enrollment_number AS "enrollmentNumber",
                    br.name AS "branchName", p.team_id AS "teamId", tm.name AS "teamName", p.entry_status AS "entryStatus", p.registered_at::text AS "registeredAt",
                    p.reviewed_at::text AS "reviewedAt", p.review_note AS "reviewNote", p.result
             FROM activities.event_participants p JOIN academics.students s ON s.student_id = p.student_id
             LEFT JOIN tenant.branches br ON br.branch_id = s.branch_id LEFT JOIN activities.teams tm ON tm.team_id = p.team_id
             WHERE p.event_id = $1 ORDER BY p.entry_no NULLS LAST, p.registered_at`, [t.tournamentId]);
        const pay = await entryPayments({ query }, context.tenantId, t.tournamentId);
        return ok(context, rows.filter(r => !visible || visible.has(r.studentId)).map(r => ({
            ...r,
            entryId: r.entryNo ? `${t.code ?? 'ENT'}-${String(r.entryNo).padStart(3, '0')}` : null,
            sport: t.discipline,
            payment: !(t.entryFee > 0) ? { status: 'not_required' } : pay.get(r.studentId) ?? { status: r.entryStatus === 'approved' ? 'pending' : 'not_invoiced' },
        })));
    } catch (err) {
        return fail(err, context, req);
    }
}

async function readIds(raw: unknown) {
    if (!Array.isArray(raw) || raw.length === 0) v.invalid('Choose at least one student.');
    if ((raw as unknown[]).length > 200) v.invalid('At most 200 students at a time.');
    const ids = (raw as unknown[]).map(id => v.uuid(id, 'Student') as string);
    if (new Set(ids).size !== ids.length) v.invalid('The same student was selected twice.');
    return ids;
}

export async function POST(req: NextRequest) {
    const context = await authorize(req, 'students.write');
    if (context instanceof Response) return context;
    try {
        await requireModuleInAcademy(context, 'tournaments');
        await requireTournamentSchema();
        const body = await req.json();
        const t = await loadTournament(context, body?.tournamentId, { write: true });
        requireOpen(t);
        if (t.isDraft) return problem(context, req, 409, 'Conflict', 'Publish the tournament before registering students.');
        const day = await today(context.tenantId);
        const closes = t.registrationDeadline ?? t.startDate;
        if (day > closes) return problem(context, req, 409, 'Conflict', `Registration closed on ${closes}.`);
        if (t.registrationStart && day < t.registrationStart) return problem(context, req, 409, 'Conflict', `Registration opens on ${t.registrationStart}.`);
        const ids = await readIds(body.studentIds);
        // Front desk registers; only a manager approves (QA retest T-15)
        const approve = body.approve === true;
        if (approve) requireTournamentManager(context);

        // Team tournaments: every entry plays for a team taking part in the tournament
        let teamId: string | null = null;
        if (t.tournamentType === 'team') {
            teamId = v.uuid(body.teamId, 'Team') as string;
            const [reg] = await query(`SELECT 1 FROM activities.tournament_teams WHERE tournament_id = $1 AND team_id = $2`, [t.tournamentId, teamId]);
            if (!reg) return problem(context, req, 400, 'Validation Error', 'Add the team to the tournament (Teams tab) before registering its players.');
        } else if (body.teamId) {
            return problem(context, req, 400, 'Validation Error', 'Individual tournaments have no teams.');
        }

        const existing = await query<{ student_id: string; entry_status: string }>(`SELECT student_id, entry_status FROM activities.event_participants WHERE event_id = $1 AND student_id = ANY($2::uuid[])`, [t.tournamentId, ids]);
        const live = new Set(existing.filter(e => LIVE_ENTRY.includes(e.entry_status)).map(e => e.student_id));
        const fresh = ids.filter(id => !live.has(id));
        if (fresh.length === 0) return problem(context, req, 409, 'Conflict', 'These students are already registered.');
        for (const id of fresh) {
            // Branch and batch scope of the user
            const visible = await studentIdsVisible(context);
            if (visible && !visible.has(id)) return problem(context, req, 403, 'Forbidden', 'One of the students is outside your branch or batches.');
        }
        const { problems, warnings } = await checkEligibility(context, t, fresh);
        if (problems.length) return problem(context, req, 400, 'Validation Error', `Not eligible: ${problems.map(p => p.reason).join(' ')}`);
        if (t.tournamentType !== 'team' && t.capacity) {
            const taken = await placesTaken({ query }, t);
            if (taken + fresh.length > t.capacity) return problem(context, req, 409, 'Conflict', `Only ${Math.max(0, t.capacity - taken)} place(s) left of ${t.capacity}.`);
        }

        const now = await academyNow(context.tenantId);
        const saved = await withTransaction(async tx => {
            const [max] = await tx.query<{ n: number }>(`SELECT COALESCE(max(entry_no), 0)::int AS n FROM activities.event_participants WHERE event_id = $1`, [t.tournamentId]);
            let no = max?.n ?? 0;
            for (const id of fresh) {
                no++;
                await tx.query(
                    `INSERT INTO activities.event_participants (event_id, student_id, entry_status, entry_no, team_id, registered_at, reviewed_by, reviewed_at)
                     VALUES ($1, $2, $3::varchar, $4, $5, clock_timestamp(), $6, CASE WHEN $3::varchar = 'approved' THEN clock_timestamp() END)
                     ON CONFLICT (event_id, student_id) DO UPDATE SET entry_status = EXCLUDED.entry_status, team_id = EXCLUDED.team_id, registered_at = clock_timestamp(),
                         reviewed_by = EXCLUDED.reviewed_by, reviewed_at = EXCLUDED.reviewed_at, review_note = NULL,
                         entry_no = COALESCE(activities.event_participants.entry_no, EXCLUDED.entry_no)`,
                    [t.tournamentId, id, approve ? 'approved' : 'pending', no, teamId, approve ? context.actorId : null]);
                if (approve) await ensureEntryInvoice(tx, context.tenantId, t, id);
            }
            if (approve && teamId) await joinUpcomingMatches(tx, now, t.tournamentId, teamId, fresh);
            await writeAudit(tx, { tenantId: context.tenantId, actorId: context.actorId, action: 'tournament.entries_registered', entityType: 'event', entityId: t.tournamentId, details: { studentIds: fresh, approve, teamId } });
            return fresh.length;
        });
        await emitNotification({
            tenantId: context.tenantId, branchId: t.branchId, module: 'tournaments', eventType: approve ? 'tournament.entries' : 'tournament.entries_pending',
            title: approve ? 'Tournament registrations updated' : 'Registrations pending approval',
            message: `${saved} ${saved === 1 ? 'student' : 'students'} registered for "${t.title}"${approve ? '' : ' (pending approval)'}.`,
            entityType: 'event', entityId: t.tournamentId, link: `/dashboard/tournaments/details?id=${t.tournamentId}&tab=entries`, createdBy: context.actorId,
        }).catch(() => undefined);
        if (approve) await notifyGuardians({ tenantId: context.tenantId, studentIds: fresh, page: 'tournaments', module: 'students', eventType: 'event.entered.parent', title: 'Entered for a tournament', message: `Your child has been entered for "${t.title}"${t.entryFee > 0 ? `. An entry fee invoice of ₹${t.entryFee} has been generated.` : '.'}`, entityType: 'event', entityId: t.tournamentId, createdBy: context.actorId });
        return ok(context, { registered: saved, skippedDuplicates: ids.length - fresh.length, status: approve ? 'approved' : 'pending', warnings }, 201);
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function PUT(req: NextRequest) {
    const context = await authorize(req, 'students.write');
    if (context instanceof Response) return context;
    try {
        await requireModuleInAcademy(context, 'tournaments');
        await requireTournamentSchema();
        requireTournamentManager(context);
        const body = await req.json();
        const t = await loadTournament(context, body?.tournamentId, { write: true });
        requireOpen(t);
        const ids = await readIds(body.studentIds);
        const action = String(body.action ?? '');
        if (!['approve', 'reject', 'cancel', 'assign_team'].includes(action)) return problem(context, req, 400, 'Validation Error', 'action must be approve, reject, cancel or assign_team.');
        const note = v.text(body.note, 'Note', { max: 200, optional: true });
        const rows = await query<{ student_id: string; entry_status: string; team_id: string | null }>(`SELECT student_id, entry_status, team_id FROM activities.event_participants WHERE event_id = $1 AND student_id = ANY($2::uuid[])`, [t.tournamentId, ids]);
        if (rows.length !== ids.length) return problem(context, req, 404, 'Not Found', 'Some of these students are not registered.');
        const allowedFrom: Record<string, string[]> = { approve: ['pending'], reject: ['pending'], cancel: ['pending', 'approved'], assign_team: ['pending', 'approved'] };
        const wrong = rows.find(r => !allowedFrom[action].includes(r.entry_status));
        if (wrong) return problem(context, req, 409, 'Conflict', `An entry that is ${wrong.entry_status} cannot be ${action === 'assign_team' ? 'moved to a team' : action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'cancelled'}.`);

        if (action === 'approve' && t.tournamentType !== 'team' && t.capacity) {
            const [approved] = await query<{ n: number }>(`SELECT count(*)::int AS n FROM activities.event_participants WHERE event_id = $1 AND entry_status = 'approved'`, [t.tournamentId]);
            if ((approved?.n ?? 0) + ids.length > t.capacity) return problem(context, req, 409, 'Conflict', `Approving these would exceed the ${t.capacity} places.`);
        }
        let teamId: string | null = null;
        if (action === 'assign_team') {
            if (t.tournamentType !== 'team') return problem(context, req, 400, 'Validation Error', 'Individual tournaments have no teams.');
            teamId = v.uuid(body.teamId, 'Team') as string;
            const [reg] = await query(`SELECT 1 FROM activities.tournament_teams WHERE tournament_id = $1 AND team_id = $2`, [t.tournamentId, teamId]);
            if (!reg) return problem(context, req, 400, 'Validation Error', 'That team is not in this tournament.');
        }

        let refundNeeded = 0;
        const now = await academyNow(context.tenantId);
        await withTransaction(async tx => {
            for (const id of ids) {
                if (action === 'approve') {
                    const [approved] = await tx.query<{ team_id: string | null }>(`UPDATE activities.event_participants SET entry_status = 'approved', reviewed_by = $3, reviewed_at = clock_timestamp(), review_note = $4 WHERE event_id = $1 AND student_id = $2 RETURNING team_id`, [t.tournamentId, id, context.actorId, note]);
                    await ensureEntryInvoice(tx, context.tenantId, t, id);
                    if (approved?.team_id) await joinUpcomingMatches(tx, now, t.tournamentId, approved.team_id, [id]);
                } else if (action === 'reject' || action === 'cancel') {
                    await tx.query(`UPDATE activities.event_participants SET entry_status = $3, reviewed_by = $4, reviewed_at = clock_timestamp(), review_note = $5 WHERE event_id = $1 AND student_id = $2`, [t.tournamentId, id, action === 'reject' ? 'rejected' : 'cancelled', context.actorId, note]);
                    if (!(await voidEntryInvoice(tx, context.tenantId, t.tournamentId, id))) refundNeeded++;
                    // Off every match that has not been played yet
                    await tx.query(`DELETE FROM activities.event_participants p USING activities.events m WHERE p.event_id = m.event_id AND m.tournament_id = $1 AND m.status = 'scheduled' AND p.student_id = $2`, [t.tournamentId, id]);
                } else {
                    const [moved] = await tx.query<{ entry_status: string }>(`UPDATE activities.event_participants SET team_id = $3 WHERE event_id = $1 AND student_id = $2 RETURNING entry_status`, [t.tournamentId, id, teamId]);
                    // Off the old team's upcoming matches, onto the new team's
                    await leaveUpcomingMatches(tx, now, t.tournamentId, [id]);
                    if (teamId && moved?.entry_status === 'approved') await joinUpcomingMatches(tx, now, t.tournamentId, teamId, [id]);
                }
            }
            await writeAudit(tx, { tenantId: context.tenantId, actorId: context.actorId, action: `tournament.entry_${action}`, entityType: 'event', entityId: t.tournamentId, details: { studentIds: ids, note, teamId } });
        });
        if (action === 'approve' || action === 'reject') {
            await notifyGuardians({
                tenantId: context.tenantId, studentIds: ids, page: 'tournaments', module: 'students', eventType: action === 'approve' ? 'event.entered.parent' : 'event.entry_rejected.parent',
                title: action === 'approve' ? 'Tournament entry approved' : 'Tournament entry not approved',
                message: action === 'approve'
                    ? `Your child's entry for "${t.title}" is approved${t.entryFee > 0 ? `. An entry fee invoice of ₹${t.entryFee} has been generated.` : '.'}`
                    : `Your child's entry for "${t.title}" was not approved${note ? `: ${note}` : '.'}`,
                entityType: 'event', entityId: t.tournamentId, createdBy: context.actorId,
            });
        }
        return ok(context, { updated: ids.length, action, paidEntriesNeedingRefund: refundNeeded });
    } catch (err) {
        return fail(err, context, req);
    }
}
