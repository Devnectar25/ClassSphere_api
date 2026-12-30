import { requireModuleInAcademy } from '@/lib/activities/academy-type';
import { NextRequest } from 'next/server';
import { query } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { can } from '@/lib/auth';
import { ok, fail } from '@/lib/api/respond';
import { displayStatus, entryPayments, loadTournament, requireTournamentSchema, standings, today } from '@/lib/activities/tournaments';

/** Tournament report: entries, matches, standings, fees and (for users who may see money spent) expenses. GET ?tournamentId= */
export async function GET(req: NextRequest) {
    const context = await authorize(req, 'academics.read');
    if (context instanceof Response) return context;
    try {
        await requireModuleInAcademy(context, 'tournaments');
        await requireTournamentSchema();
        const t = await loadTournament(context, req.nextUrl.searchParams.get('tournamentId'));
        const day = await today(context.tenantId);
        const [entries] = await query<{ pending: number; approved: number; rejected: number; cancelled: number }>(
            `SELECT count(*) FILTER (WHERE entry_status = 'pending')::int AS pending, count(*) FILTER (WHERE entry_status = 'approved')::int AS approved,
                    count(*) FILTER (WHERE entry_status = 'rejected')::int AS rejected, count(*) FILTER (WHERE entry_status = 'cancelled')::int AS cancelled
             FROM activities.event_participants WHERE event_id = $1`, [t.tournamentId]);
        const [matches] = await query<{ total: number; scheduled: number; awaiting: number; confirmed: number; cancelled: number }>(
            `SELECT count(*)::int AS total, count(*) FILTER (WHERE status = 'scheduled')::int AS scheduled,
                    count(*) FILTER (WHERE status = 'completed' AND result_status = 'draft')::int AS awaiting,
                    count(*) FILTER (WHERE status = 'completed' AND COALESCE(result_status, 'confirmed') = 'confirmed')::int AS confirmed,
                    count(*) FILTER (WHERE status = 'cancelled')::int AS cancelled
             FROM activities.events WHERE tournament_id = $1`, [t.tournamentId]);
        const pay = [...(await entryPayments({ query }, context.tenantId, t.tournamentId)).values()].filter(p => p.status !== 'void');
        const fees = { invoiced: pay.reduce((s, p) => s + p.total, 0), collected: pay.reduce((s, p) => s + p.paid, 0), outstanding: pay.reduce((s, p) => s + Math.max(0, p.balance), 0),
            paidEntries: pay.filter(p => p.status === 'paid').length, unpaidEntries: pay.filter(p => p.status !== 'paid').length };
        const seeMoney = context.isPlatformAdmin || can(context.actorRole, 'expenses.read');
        const expenses = seeMoney ? await query<{ category: string; total: number; count: number }>(
            `SELECT category, sum(amount)::float8 AS total, count(*)::int AS count FROM billing.expenses WHERE tenant_id = $1 AND event_id = $2 AND NOT is_void GROUP BY category ORDER BY total DESC`,
            [context.tenantId, t.tournamentId]) : null;
        const spent = expenses ? expenses.reduce((s, e) => s + e.total, 0) : null;
        return ok(context, {
            tournament: { ...t, displayStatus: displayStatus(t, day) },
            entries, matches, fees, standings: await standings({ query }, t),
            expenses, expensesTotal: spent, net: spent === null ? null : fees.collected - spent,
        });
    } catch (err) {
        return fail(err, context, req);
    }
}
