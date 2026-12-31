import { requireModuleInAcademy } from '@/lib/activities/academy-type';
import { NextRequest } from 'next/server';
import { query, withTransaction } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import * as v from '@/lib/api/validate';
import { writeAudit } from '@/lib/billing/credit-ledger';
import { notifyGuardians } from '@/lib/notifications/service';
import { notifyEvent, readEvent } from '@/lib/notifications/activity';
import { readCode, readFields } from '@/lib/activities/tournament-setup';
import {
    TOURNAMENT_SELECT, type TournamentRow, displayStatus, entryPayments, loadTournament,
    placesTaken, releaseBooking, requireOpen, requireTournamentManager, requireTournamentSchema, today, voidEntryInvoice, LIVE_ENTRY, entryKey, ensureEntryInvoice,
} from '@/lib/activities/tournaments';

/**
 * Tournament Management API (migration 043).
 * GET    ?tournamentId=            one tournament with its figures; without it the list (search, status, branchId, sport, page, pageSize)
 * POST   { title, code?, branchId?, discipline, tournamentType, ageGroup?, skillLevel?, startDate, endDate, registrationStart?,
 *          registrationDeadline?, venue?, capacity?, entryFee?, description?, notes?, status: 'draft'|'published' }
 * PUT    { tournamentId, ...fields }                 edit (open tournaments only)
 *        { tournamentId, action: 'publish' | 'cancel' (reason?) | 'complete' (winner?) }
 * DELETE ?tournamentId=&confirm=true                 removes it with its matches and unpaid entries (refused once fees were paid)
 * Reads: any staff role (academics.read), branch users their branch and academy-wide tournaments. Changes: students.write,
 * branch users only their own branch's tournaments.
 */

const STATUS_FILTERS = ['draft', 'upcoming', 'registration_open', 'ongoing', 'completed', 'cancelled'];

async function figures(tournamentIds: string[]) {
    if (tournamentIds.length === 0) return new Map<string, { matches: number; completedMatches: number; entries: number; pending: number; teams: number }>();
    const rows = await query<{ id: string; matches: number; completed_matches: number; entries: number; pending: number; teams: number }>(
        `SELECT t.id,
                (SELECT count(*)::int FROM activities.events m WHERE m.tournament_id = t.id AND m.status <> 'cancelled') AS matches,
                (SELECT count(*)::int FROM activities.events m WHERE m.tournament_id = t.id AND m.status = 'completed') AS completed_matches,
                (SELECT count(*)::int FROM activities.event_participants p WHERE p.event_id = t.id AND p.entry_status = ANY($2::text[])) AS entries,
                (SELECT count(*)::int FROM activities.event_participants p WHERE p.event_id = t.id AND p.entry_status = 'pending') AS pending,
                (SELECT count(*)::int FROM activities.tournament_teams tt WHERE tt.tournament_id = t.id) AS teams
         FROM unnest($1::uuid[]) AS t(id)`, [tournamentIds, LIVE_ENTRY]);
    return new Map(rows.map(r => [r.id, { matches: r.matches, completedMatches: r.completed_matches, entries: r.entries, pending: r.pending, teams: r.teams }]));
}

export async function GET(req: NextRequest) {
    const context = await authorize(req, 'academics.read');
    if (context instanceof Response) return context;
    try {
        await requireModuleInAcademy(context, 'tournaments');
        await requireTournamentSchema();
        const sp = req.nextUrl.searchParams;
        const day = await today(context.tenantId);
        const id = sp.get('tournamentId');
        if (id) {
            const t = await loadTournament(context, id);
            const f = (await figures([t.tournamentId])).get(t.tournamentId)!;
            const pay = await entryPayments({ query }, context.tenantId, t.tournamentId);
            const fees = [...pay.values()].filter(p => p.status !== 'void');
            const [exp] = await query<{ total: string }>(`SELECT COALESCE(sum(amount), 0)::text AS total FROM billing.expenses WHERE tenant_id = $1 AND event_id = $2 AND NOT is_void`, [context.tenantId, t.tournamentId]);
            return ok(context, {
                ...t, displayStatus: displayStatus(t, day), today: day, ...f,
                placesTaken: t.tournamentType === 'team' ? f.teams : f.entries,
                fees: { invoiced: fees.reduce((s, p) => s + p.total, 0), collected: fees.reduce((s, p) => s + p.paid, 0), outstanding: fees.reduce((s, p) => s + Math.max(p.balance, 0), 0) },
                expensesTotal: Number(exp?.total ?? 0),
                canEdit: !(context.restrictedBranchId && t.branchId !== context.restrictedBranchId),
            });
        }

        const search = (sp.get('search') ?? '').trim().toLowerCase().slice(0, 100);
        const status = sp.get('status');
        if (status && status !== 'all' && !STATUS_FILTERS.includes(status)) return problem(context, req, 400, 'Validation Error', `status must be one of: ${STATUS_FILTERS.join(', ')}.`);
        const branchParam = sp.get('branchId');
        const branch = context.restrictedBranchId ?? (branchParam && branchParam !== 'all' && v.UUID.test(branchParam) ? branchParam : null);
        const sport = (sp.get('sport') ?? '').trim().toLowerCase();
        const page = Math.max(1, Math.min(10_000, Number(sp.get('page')) || 1));
        const pageSize = Math.max(1, Math.min(100, Number(sp.get('pageSize')) || 10));

        const rows = await query<TournamentRow>(
            `SELECT ${TOURNAMENT_SELECT} FROM activities.events e LEFT JOIN tenant.branches br ON br.branch_id = e.branch_id
             WHERE e.tenant_id = $1 AND e.kind = 'tournament'
               AND ($2::uuid IS NULL OR e.branch_id IS NULL OR e.branch_id = $2::uuid)
             ORDER BY e.event_date DESC, e.title`, [context.tenantId, branch]);
        const withStatus = rows.map(r => ({ ...r, displayStatus: displayStatus(r, day) }))
            .filter(r => !search || `${r.title} ${r.code ?? ''} ${r.venue ?? ''} ${r.discipline ?? ''}`.toLowerCase().includes(search))
            .filter(r => !sport || (r.discipline ?? '').toLowerCase() === sport);
        const counts: Record<string, number> = { all: withStatus.length };
        for (const s of STATUS_FILTERS) counts[s] = withStatus.filter(r => r.displayStatus === s).length;
        // Upcoming first (soonest), then ongoing, then the rest most recent first
        const rank: Record<string, number> = { ongoing: 0, registration_open: 1, upcoming: 2, draft: 3, completed: 4, cancelled: 5 };
        const filtered = withStatus.filter(r => !status || status === 'all' || r.displayStatus === status)
            .sort((a, b) => rank[a.displayStatus] - rank[b.displayStatus] || (rank[a.displayStatus] <= 3 ? a.startDate.localeCompare(b.startDate) : b.startDate.localeCompare(a.startDate)));
        const pageRows = filtered.slice((page - 1) * pageSize, page * pageSize);
        const f = await figures(pageRows.map(r => r.tournamentId));
        const sports = [...new Set(rows.map(r => r.discipline).filter(Boolean))].sort();
        return ok(context, {
            total: filtered.length, page, pageSize, counts, sports,
            items: pageRows.map(r => {
                const x = f.get(r.tournamentId)!;
                return { ...r, ...x, placesTaken: r.tournamentType === 'team' ? x.teams : x.entries, canEdit: !(context.restrictedBranchId && r.branchId !== context.restrictedBranchId) };
            }),
        });
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function POST(req: NextRequest) {
    const context = await authorize(req, 'students.write');
    if (context instanceof Response) return context;
    try {
        await requireModuleInAcademy(context, 'tournaments');
        await requireTournamentSchema();
        requireTournamentManager(context);
        const body = await req.json();
        if (!body || typeof body !== 'object') return problem(context, req, 400, 'Validation Error', 'A tournament is required.');
        const day = await today(context.tenantId);
        const f = await readFields(context, body, day);
        const code = await readCode(context.tenantId, body.code, f.startDate);
        const status = body.status === undefined || body.status === null || body.status === '' ? 'published' : String(body.status);
        if (status !== 'draft' && status !== 'published') return problem(context, req, 400, 'Validation Error', 'Status must be Draft or Published.');
        const [dup] = await query(`SELECT 1 FROM activities.events WHERE tenant_id = $1 AND kind = 'tournament' AND lower(title) = lower($2) AND event_date = $3::date AND status = 'scheduled' AND branch_id IS NOT DISTINCT FROM $4::uuid`,
            [context.tenantId, f.title, f.startDate, f.branchId]);
        if (dup) return problem(context, req, 409, 'Conflict', `"${f.title}" is already scheduled on ${f.startDate}.`);
        const [row] = await query<{ event_id: string }>(
            `INSERT INTO activities.events (tenant_id, branch_id, kind, title, code, discipline, tournament_type, age_group, skill_level, event_date, end_date,
                                            registration_start, registration_deadline, venue, capacity, entry_fee, description, notes, is_draft, created_by)
             VALUES ($1, $2, 'tournament', $3, $4, $5, $6, $7, $8, $9::date, $10::date, $11::date, $12::date, $13, $14, $15, $16, $17, $18, $19) RETURNING event_id`,
            [context.tenantId, f.branchId, f.title, code, f.discipline, f.tournamentType, f.ageGroup, f.skillLevel, f.startDate, f.endDate,
                f.registrationStart, f.registrationDeadline, f.venue, f.capacity, f.entryFee, f.description,
                v.text(body.notes, 'Notes', { max: 2000, optional: true }), status === 'draft', context.actorId]);
        await writeAudit({ query }, { tenantId: context.tenantId, actorId: context.actorId, action: 'tournament.created', entityType: 'event', entityId: row.event_id, details: { title: f.title, code, status } });
        if (status === 'published') await notifyEvent(context, row.event_id, 'created');
        return ok(context, { tournamentId: row.event_id, code }, 201);
    } catch (err) {
        return fail(err, context, req);
    }
}

async function enteredStudents(tournamentId: string) {
    return (await query<{ student_id: string }>(`SELECT student_id FROM activities.event_participants WHERE event_id = $1 AND entry_status = ANY($2::text[])`, [tournamentId, LIVE_ENTRY])).map(r => r.student_id);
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
        const day = await today(context.tenantId);

        if (body.action === 'publish') {
            requireOpen(t);
            if (!t.isDraft) return problem(context, req, 409, 'Conflict', 'This tournament is already published.');
            await query(`UPDATE activities.events SET is_draft = FALSE, updated_at = clock_timestamp() WHERE event_id = $1`, [t.tournamentId]);
            await notifyEvent(context, t.tournamentId, 'created');
            return ok(context, { tournamentId: t.tournamentId, published: true });
        }

        if (body.action === 'cancel') {
            requireOpen(t);
            const reason = v.text(body.reason, 'Reason', { max: 200, optional: true });
            const students = await enteredStudents(t.tournamentId);
            const kept = await withTransaction(async tx => {
                // Scheduled matches are cancelled and their facility bookings released; unpaid entry invoices are voided
                const matches = await tx.query<{ event_id: string; booking_id: string | null }>(
                    `UPDATE activities.events SET status = 'cancelled', updated_at = clock_timestamp() WHERE tournament_id = $1 AND status = 'scheduled' RETURNING event_id, booking_id`, [t.tournamentId]);
                for (const m of matches) await releaseBooking(tx, m.booking_id);
                let paid = 0;
                for (const s of students) if (!(await voidEntryInvoice(tx, context.tenantId, t.tournamentId, s))) paid++;
                // The entries end with the tournament (QA BUG-T-16)
                await tx.query(`UPDATE activities.event_participants SET entry_status = 'cancelled', reviewed_by = $2, reviewed_at = clock_timestamp(), review_note = 'Tournament cancelled' WHERE event_id = $1 AND entry_status IN ('pending', 'approved')`, [t.tournamentId, context.actorId]);
                await tx.query(`UPDATE activities.events SET status = 'cancelled', notes = CASE WHEN $2::text IS NULL THEN notes ELSE concat_ws(E'\n', notes, 'Cancelled: ' || $2) END, updated_at = clock_timestamp() WHERE event_id = $1`, [t.tournamentId, reason]);
                await writeAudit(tx, { tenantId: context.tenantId, actorId: context.actorId, action: 'tournament.cancelled', entityType: 'event', entityId: t.tournamentId, details: { reason, matchesCancelled: matches.length } });
                return paid;
            });
            await notifyEvent(context, t.tournamentId, 'cancelled');
            if (students.length) await notifyGuardians({ tenantId: context.tenantId, studentIds: students, page: 'tournaments', module: 'students', eventType: 'event.cancelled.parent', title: 'Tournament cancelled', message: `"${t.title}" has been cancelled by the academy.${reason ? ` Reason: ${reason}` : ''}`, entityType: 'event', entityId: t.tournamentId, createdBy: context.actorId });
            return ok(context, { tournamentId: t.tournamentId, cancelled: true, paidEntriesNeedingRefund: kept });
        }

        if (body.action === 'complete') {
            requireOpen(t);
            if (t.isDraft) return problem(context, req, 409, 'Conflict', 'Publish the tournament before completing it.');
            if (t.startDate > day) return problem(context, req, 409, 'Conflict', 'A tournament can be completed once it has started.');
            const [open] = await query<{ n: number }>(`SELECT count(*)::int AS n FROM activities.events WHERE tournament_id = $1 AND (status = 'scheduled' OR (status = 'completed' AND result_status = 'draft'))`, [t.tournamentId]);
            if (open?.n) return problem(context, req, 409, 'Conflict', `${open.n} match${open.n === 1 ? ' still needs' : 'es still need'} a confirmed result (or cancel ${open.n === 1 ? 'it' : 'them'}) before the tournament can be completed.`);
            const winner = v.text(body.winner, 'Winner', { max: 120, optional: true });
            await query(`UPDATE activities.events SET status = 'completed', winner = COALESCE($2, winner), updated_at = clock_timestamp() WHERE event_id = $1`, [t.tournamentId, winner]);
            await writeAudit({ query }, { tenantId: context.tenantId, actorId: context.actorId, action: 'tournament.completed', entityType: 'event', entityId: t.tournamentId, details: { winner } });
            await notifyEvent(context, t.tournamentId, 'result');
            const students = await enteredStudents(t.tournamentId);
            if (students.length) await notifyGuardians({ tenantId: context.tenantId, studentIds: students, page: 'tournaments', module: 'students', eventType: 'event.result.parent', title: 'Results published', message: `"${t.title}" is complete${winner ? `. Winner: ${winner}` : ''}.`, entityType: 'event', entityId: t.tournamentId, createdBy: context.actorId });
            return ok(context, { tournamentId: t.tournamentId, completed: true });
        }

        if (body.action) return problem(context, req, 400, 'Validation Error', 'action must be publish, cancel or complete.');

        // Edit
        requireOpen(t);
        const f = await readFields(context, body, day, t);
        const code = Object.prototype.hasOwnProperty.call(body, 'code') ? await readCode(context.tenantId, body.code, f.startDate, t.tournamentId) : t.code;
        const taken = await placesTaken({ query }, t);
        if (f.capacity !== null && f.capacity < taken) return problem(context, req, 409, 'Conflict', `${taken} ${t.tournamentType === 'team' ? 'teams are' : 'participants are'} already registered; the maximum cannot be lower.`);
        if (f.tournamentType !== t.tournamentType) {
            const [used] = await query<{ n: number }>(`SELECT (SELECT count(*) FROM activities.event_participants WHERE event_id = $1) + (SELECT count(*) FROM activities.tournament_teams WHERE tournament_id = $1) + (SELECT count(*) FROM activities.events WHERE tournament_id = $1) AS n`, [t.tournamentId]);
            if (Number(used?.n)) return problem(context, req, 409, 'Conflict', 'The tournament type cannot change once it has entries, teams or matches.');
        }
        const [outside] = await query<{ title: string; d: string }>(`SELECT title, event_date::text AS d FROM activities.events WHERE tournament_id = $1 AND status <> 'cancelled' AND event_date NOT BETWEEN $2::date AND $3::date LIMIT 1`, [t.tournamentId, f.startDate, f.endDate]);
        if (outside) return problem(context, req, 409, 'Conflict', `Match "${outside.title}" (${outside.d}) is outside these dates. Move it first.`);
        if (f.branchId !== t.branchId) {
            const [other] = await query(`SELECT 1 FROM activities.event_participants p JOIN academics.students s ON s.student_id = p.student_id WHERE p.event_id = $1 AND p.entry_status = ANY($3::text[]) AND $2::uuid IS NOT NULL AND s.branch_id IS DISTINCT FROM $2::uuid LIMIT 1`, [t.tournamentId, f.branchId, LIVE_ENTRY]);
            if (other) return problem(context, req, 409, 'Conflict', 'Some entries belong to another branch, so the tournament cannot move to this branch.');
        }
        const before = await readEvent(context.tenantId, t.tournamentId);
        await query(
            `UPDATE activities.events SET title = $2, code = $3, discipline = $4, tournament_type = $5, age_group = $6, skill_level = $7, event_date = $8::date, end_date = $9::date,
                    registration_start = $10::date, registration_deadline = $11::date, venue = $12, capacity = $13, entry_fee = $14, description = $15, branch_id = $16,
                    notes = CASE WHEN $17::boolean THEN $18 ELSE notes END, updated_at = clock_timestamp()
             WHERE event_id = $1`,
            [t.tournamentId, f.title, code, f.discipline, f.tournamentType, f.ageGroup, f.skillLevel, f.startDate, f.endDate, f.registrationStart, f.registrationDeadline,
                f.venue, f.capacity, f.entryFee, f.description, f.branchId, Object.prototype.hasOwnProperty.call(body, 'notes'), v.text(body.notes, 'Notes', { max: 2000, optional: true })]);
        // A new entry fee applies to the entry invoices nobody has paid yet; part-paid ones keep their amount (QA BUG-T-06)
        let feeUpdated = 0, feeKept = 0;
        if (Number(f.entryFee) !== Number(t.entryFee)) {
            const invs = await query<{ invoice_id: string; paid: string }>(`SELECT invoice_id, paid_amount::text AS paid FROM billing.invoices WHERE tenant_id = $1 AND idempotency_key LIKE $2 AND status NOT IN ('void', 'cancelled', 'paid')`, [context.tenantId, `${entryKey(t.tournamentId, '')}%`]);
            for (const inv of invs) {
                if (Number(inv.paid) > 0) { feeKept++; continue; }
                if (Number(f.entryFee) > 0) {
                    await query(`UPDATE billing.invoices SET subtotal_amount = $3, total_amount = $3, balance_amount = $3, updated_at = NOW() WHERE tenant_id = $1 AND invoice_id = $2`, [context.tenantId, inv.invoice_id, f.entryFee]);
                    await query(`UPDATE billing.invoice_items SET amount = $3 WHERE tenant_id = $1 AND invoice_id = $2`, [context.tenantId, inv.invoice_id, f.entryFee]);
                } else {
                    await query(`UPDATE billing.invoices SET status = 'void', balance_amount = 0, updated_at = NOW() WHERE tenant_id = $1 AND invoice_id = $2`, [context.tenantId, inv.invoice_id]);
                }
                feeUpdated++;
            }
            // Approved entries whose invoice was voided (e.g. the fee went to 0 and back) are billed again (QA retest NEW-2)
            if (Number(f.entryFee) > 0) {
                const unbilled = await query<{ student_id: string }>(
                    `SELECT p.student_id FROM activities.event_participants p WHERE p.event_id = $1 AND p.entry_status = 'approved'
                       AND NOT EXISTS (SELECT 1 FROM billing.invoices i WHERE i.tenant_id = $2 AND i.idempotency_key = 'tournament-entry-' || $1 || '-' || p.student_id AND i.status <> 'void')`,
                    [t.tournamentId, context.tenantId]);
                for (const u of unbilled) { await ensureEntryInvoice({ query }, context.tenantId, { ...t, entryFee: Number(f.entryFee), registrationDeadline: f.registrationDeadline, startDate: f.startDate, title: f.title }, u.student_id); feeUpdated++; }
            }
        }
        await writeAudit({ query }, { tenantId: context.tenantId, actorId: context.actorId, action: 'tournament.updated', entityType: 'event', entityId: t.tournamentId, details: { ...f, code, feeUpdated, feeKept } });
        if (!t.isDraft) {
            const moved = before && (before.eventDate !== f.startDate || before.venue !== f.venue);
            await notifyEvent(context, t.tournamentId, moved ? 'rescheduled' : 'updated');
            const students = await enteredStudents(t.tournamentId);
            if (moved && students.length) await notifyGuardians({ tenantId: context.tenantId, studentIds: students, page: 'tournaments', module: 'students', eventType: 'event.moved.parent', title: 'Tournament schedule changed', message: `"${f.title}" is now ${f.startDate}${f.endDate !== f.startDate ? ` to ${f.endDate}` : ''}${f.venue ? ` at ${f.venue}` : ''}.`, entityType: 'event', entityId: t.tournamentId, createdBy: context.actorId });
        }
        return ok(context, { tournamentId: t.tournamentId, code, unpaidEntryInvoicesUpdated: feeUpdated, partPaidEntryInvoicesKept: feeKept });
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function DELETE(req: NextRequest) {
    const context = await authorize(req, 'students.write');
    if (context instanceof Response) return context;
    try {
        await requireModuleInAcademy(context, 'tournaments');
        await requireTournamentSchema();
        requireTournamentManager(context);
        const sp = req.nextUrl.searchParams;
        const t = await loadTournament(context, sp.get('tournamentId'), { write: true });
        // A completed tournament is a record of results; it is kept (QA BUG-T-07)
        if (t.status === 'completed') return problem(context, req, 409, 'Conflict', 'A completed tournament keeps its results and cannot be deleted.');
        const [deps] = await query<{ matches: number; entries: number; teams: number; expenses: number; paid: number }>(
            `SELECT (SELECT count(*)::int FROM activities.events WHERE tournament_id = $1) AS matches,
                    (SELECT count(*)::int FROM activities.event_participants WHERE event_id = $1) AS entries,
                    (SELECT count(*)::int FROM activities.tournament_teams WHERE tournament_id = $1) AS teams,
                    (SELECT count(*)::int FROM billing.expenses WHERE event_id = $1 AND NOT is_void) AS expenses,
                    (SELECT count(*)::int FROM billing.invoices WHERE tenant_id = $2 AND idempotency_key LIKE 'tournament-entry-' || $1 || '-%' AND status <> 'void' AND paid_amount > 0) AS paid`,
            [t.tournamentId, context.tenantId]);
        if (deps.paid) return problem(context, req, 409, 'Conflict', `${deps.paid} entry fee${deps.paid === 1 ? ' has' : 's have'} been paid. Cancel the tournament instead, so the payments keep their record.`);
        const hasData = deps.matches + deps.entries + deps.teams + deps.expenses > 0;
        if (hasData && sp.get('confirm') !== 'true') {
            return problem(context, req, 409, 'Conflict', `This tournament has ${deps.matches} match(es), ${deps.entries} entr${deps.entries === 1 ? 'y' : 'ies'} and ${deps.teams} team(s). Confirm to delete them with it.`);
        }
        const snapshot = await readEvent(context.tenantId, t.tournamentId);
        await withTransaction(async tx => {
            const students = await tx.query<{ student_id: string }>(`SELECT student_id FROM activities.event_participants WHERE event_id = $1`, [t.tournamentId]);
            for (const s of students) await voidEntryInvoice(tx, context.tenantId, t.tournamentId, s.student_id);
            const matches = await tx.query<{ event_id: string; booking_id: string | null }>(`SELECT event_id, booking_id FROM activities.events WHERE tournament_id = $1`, [t.tournamentId]);
            for (const m of matches) await releaseBooking(tx, m.booking_id);
            await tx.query(`UPDATE activities.events SET next_match_id = NULL WHERE next_match_id = ANY($1::uuid[])`, [matches.map(m => m.event_id)]);
            await tx.query(`DELETE FROM activities.events WHERE tournament_id = $1`, [t.tournamentId]);
            await tx.query(`DELETE FROM activities.events WHERE event_id = $1`, [t.tournamentId]);
            await writeAudit(tx, { tenantId: context.tenantId, actorId: context.actorId, action: 'tournament.deleted', entityType: 'event', entityId: t.tournamentId, details: { title: t.title, code: t.code, ...deps } });
        });
        await notifyEvent(context, t.tournamentId, 'deleted', { snapshot });
        return ok(context, { tournamentId: t.tournamentId, deleted: true });
    } catch (err) {
        return fail(err, context, req);
    }
}
