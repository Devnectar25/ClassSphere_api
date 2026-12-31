import { query } from '@/lib/db/db';

/**
 * One-off charges billed to a learner outside their course fee: an event entry fee (tournament, recital, performance,
 * exhibition) or an instrument rental charge. Each charge has a stable key, so saving the same entry list twice does
 * not bill twice, and a charge voided earlier (the learner was taken off, then entered again) is reopened.
 */
export async function raiseChargeInvoice(o: {
    tenantId: string; studentId: string; amount: number; designation: string; dueDate: string; key: string;
}): Promise<{ invoiceId: string; created: boolean } | null> {
    const designation = o.designation.slice(0, 200);
    const [existing] = await query<{ invoice_id: string; status: string }>(
        `SELECT invoice_id, status FROM billing.invoices WHERE tenant_id = $1 AND idempotency_key = $2 LIMIT 1`, [o.tenantId, o.key]);
    if (existing) {
        if (existing.status === 'void') {
            await query(
                `UPDATE billing.invoices
                 SET status = 'pending', subtotal_amount = $3, total_amount = $3, balance_amount = $3, due_date = $4, designation = $5,
                     enrollment_id = NULL, updated_at = NOW()
                 WHERE tenant_id = $1 AND invoice_id = $2`,
                [o.tenantId, existing.invoice_id, o.amount, o.dueDate, designation]);
            await query(`UPDATE billing.invoice_items SET amount = $3, description = $4 WHERE tenant_id = $1 AND invoice_id = $2`,
                [o.tenantId, existing.invoice_id, o.amount, designation]);
        }
        return { invoiceId: existing.invoice_id, created: false };
    }

    const due = new Date(`${o.dueDate}T00:00:00`);
    const yyyymm = `${due.getFullYear()}${String(due.getMonth() + 1).padStart(2, '0')}`;
    const period = due.toLocaleString('en-US', { month: 'short', year: 'numeric' });
    const [count] = await query<{ count: string }>(
        `SELECT COUNT(*) AS count FROM billing.invoices WHERE tenant_id = $1 AND invoice_number LIKE $2`, [o.tenantId, `INV-${yyyymm}-%`]);
    let seq = parseInt(count?.count || '0', 10) + 1;
    let invoiceNo = `INV-${yyyymm}-${String(seq).padStart(4, '0')}`;
    for (;;) {
        const clash = await query<{ invoice_id: string }>(
            `SELECT invoice_id FROM billing.invoices WHERE tenant_id = $1 AND invoice_number = $2 LIMIT 1`, [o.tenantId, invoiceNo]);
        if (clash.length === 0) break;
        seq += 1;
        invoiceNo = `INV-${yyyymm}-${String(seq).padStart(4, '0')}`;
    }
    const [row] = await query<{ invoice_id: string }>(
        `INSERT INTO billing.invoices (tenant_id, invoice_number, student_id, billing_period, subtotal_amount, total_amount, paid_amount,
                                       balance_amount, due_date, status, designation, idempotency_key)
         VALUES ($1, $2, $3, $4, $5, $5, 0, $5, $6, 'pending', $7, $8) RETURNING invoice_id`,
        [o.tenantId, invoiceNo, o.studentId, period, o.amount, o.dueDate, designation, o.key]);
    if (!row) return null;
    // The insert trigger (019) links an invoice to the learner's only active course; a charge is not part of the course
    // fee, so it is kept apart and listed under "Other fees & charges" (QA E2E-4: the course card counted it as tuition paid)
    await query(`UPDATE billing.invoices SET enrollment_id = NULL WHERE tenant_id = $1 AND invoice_id = $2`, [o.tenantId, row.invoice_id]);
    await query(`INSERT INTO billing.invoice_items (tenant_id, invoice_id, item_type, description, amount) VALUES ($1, $2, 'fee_head', $3, $4)`,
        [o.tenantId, row.invoice_id, designation, o.amount]);
    return { invoiceId: row.invoice_id, created: true };
}

/** Voids an unpaid charge (the learner was taken off the entry list); a charge with any payment is kept. */
export async function voidUnpaidCharge(tenantId: string, key: string) {
    await query(
        `UPDATE billing.invoices SET status = 'void', balance_amount = 0, updated_at = NOW()
         WHERE tenant_id = $1 AND idempotency_key = $2 AND paid_amount = 0 AND status IN ('pending', 'overdue')`,
        [tenantId, key]);
}
