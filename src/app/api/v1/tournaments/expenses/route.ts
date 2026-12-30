import { requireModuleInAcademy } from '@/lib/activities/academy-type';
import { NextRequest } from 'next/server';
import { query, withTransaction } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail } from '@/lib/api/respond';
import { insertExpense, readExpense } from '@/lib/finance/expenses';
import { loadTournament, requireTournamentSchema } from '@/lib/activities/tournaments';

/**
 * Expenses of a tournament (billing.expenses.event_id). They are ordinary academy expenses, so they also appear on the
 * Expenses page. GET ?tournamentId= (expenses.read); POST { tournamentId, ...expense } (expenses.write).
 */

export async function GET(req: NextRequest) {
    const context = await authorize(req, 'expenses.read');
    if (context instanceof Response) return context;
    try {
        await requireModuleInAcademy(context, 'tournaments');
        await requireTournamentSchema();
        const t = await loadTournament(context, req.nextUrl.searchParams.get('tournamentId'));
        const rows = await query(
            `SELECT expense_id AS "expenseId", category, title, amount::float8 AS amount, expense_date::text AS "expenseDate", payment_method AS "paymentMethod",
                    vendor, reference, is_void AS "isVoid"
             FROM billing.expenses WHERE tenant_id = $1 AND event_id = $2 ORDER BY expense_date DESC, created_at DESC`, [context.tenantId, t.tournamentId]);
        return ok(context, rows);
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function POST(req: NextRequest) {
    const context = await authorize(req, 'expenses.write');
    if (context instanceof Response) return context;
    try {
        await requireModuleInAcademy(context, 'tournaments');
        await requireTournamentSchema();
        const body = await req.json();
        const t = await loadTournament(context, body?.tournamentId);
        // The expense is booked to the tournament's branch (branch users: their own branch)
        const e = await readExpense(context, { ...body, branchId: context.restrictedBranchId ?? t.branchId ?? body.branchId ?? null, category: body.category || 'Tournament Expenses' });
        const expenseId = await withTransaction(async tx => {
            const id = await insertExpense(tx, context.tenantId, context.actorId, e);
            await tx.query(`UPDATE billing.expenses SET event_id = $2 WHERE expense_id = $1`, [id, t.tournamentId]);
            return id;
        });
        return ok(context, { expenseId }, 201);
    } catch (err) {
        return fail(err, context, req);
    }
}
