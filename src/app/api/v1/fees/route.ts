import { NextRequest } from 'next/server';
import { callFn, query, withTransaction } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { staffScope } from '@/lib/api/scope';
import { writeAudit } from '@/lib/billing/credit-ledger';

const VALID_FEE_TYPES = new Set(['one-time', 'recurring', 'fixed']);
const VALID_FREQUENCIES = new Set(['one-time', 'once', 'monthly', 'quarterly', 'half-yearly', 'yearly', 'term', 'annual', 'per-exam']);
const VALID_SUBJECT_APPLICABILITY = new Set(['all_subjects', 'selected_subjects', 'not_applicable']);
const VALID_PAYMENT_MODES = new Set(['one_time', 'installment']);
const VALID_INSTALLMENT_FREQS = new Set(['monthly', 'every_2_months', 'quarterly', 'half-yearly', 'yearly', 'custom']);
const NIL_UUID = '00000000-0000-0000-0000-000000000000';

async function checkPlanConflict(
    tenantId: string,
    opts: { planId?: string | null; branchId?: string | null; courseId?: string | null; batchId?: string | null; effectiveStartDate?: string | null; effectiveEndDate?: string | null }
): Promise<string | null> {
    const rows = await query<{ plan_id: string; name: string; effective_start_date: string | null; effective_end_date: string | null }>(
        `SELECT plan_id, name, effective_start_date::text, effective_end_date::text
         FROM billing.fee_plans
         WHERE tenant_id = $1
           AND is_active = true
           AND COALESCE(branch_id, $2::uuid) = COALESCE($3::uuid, $2::uuid)
           AND COALESCE(course_id, $2::uuid) = COALESCE($4::uuid, $2::uuid)
           AND COALESCE(batch_id, $2::uuid) = COALESCE($5::uuid, $2::uuid)
           AND ($6::uuid IS NULL OR plan_id <> $6::uuid)`,
        [tenantId, NIL_UUID, opts.branchId || null, opts.courseId || null, opts.batchId || null, opts.planId || null]
    );
    for (const row of rows) {
        if (opts.effectiveStartDate && opts.effectiveEndDate && row.effective_start_date && row.effective_end_date) {
            if (opts.effectiveEndDate < row.effective_start_date || opts.effectiveStartDate > row.effective_end_date) {
                continue;
            }
        }
        return row.name;
    }
    return null;
}

async function validatePlanRelations(
    tenantId: string,
    opts: { branchId?: string | null; courseId?: string | null; batchId?: string | null; items?: unknown }
): Promise<string | null> {
    if (opts.branchId) {
        const [b] = await query(`SELECT 1 FROM tenant.branches WHERE tenant_id = $1 AND branch_id = $2`, [tenantId, opts.branchId]);
        if (!b) return 'Selected branch was not found.';
    }
    if (opts.courseId) {
        const [c] = await query<{ branch_id: string | null }>(
            `SELECT branch_id FROM academics.courses WHERE tenant_id = $1 AND course_id = $2`,
            [tenantId, opts.courseId]
        );
        if (!c) return 'Selected course was not found.';
        if (opts.branchId && c.branch_id && c.branch_id !== opts.branchId) {
            return 'Selected course belongs to a different branch.';
        }
    }
    if (opts.batchId) {
        const [bt] = await query<{ course_id: string; branch_id: string | null }>(
            `SELECT course_id, branch_id FROM academics.batches WHERE tenant_id = $1 AND batch_id = $2`,
            [tenantId, opts.batchId]
        );
        if (!bt) return 'Selected batch was not found.';
        if (opts.courseId && bt.course_id !== opts.courseId) return 'Selected batch does not belong to the chosen course.';
        if (opts.branchId && bt.branch_id && bt.branch_id !== opts.branchId) return 'Selected batch belongs to a different branch.';
    }
    if (Array.isArray(opts.items) && opts.items.length > 0) {
        const headIds = [...new Set(opts.items.map((it: { feeHeadId?: string }) => String(it.feeHeadId || '')).filter(Boolean))];
        if (headIds.length > 0) {
            const found = await query<{ fee_head_id: string }>(
                `SELECT fee_head_id FROM billing.fee_heads WHERE tenant_id = $1 AND fee_head_id = ANY($2::uuid[])`,
                [tenantId, headIds]
            );
            if (found.length !== headIds.length) return 'One or more selected fee heads do not exist.';
        }
    }
    return null;
}

/**
 * Fee Heads & Fee Plans API
 */
export async function GET(req: NextRequest) {
    const context = await authorize(req, 'billing.read');
    if (context instanceof Response) return context;
    try {
        const structure = await callFn<{
            feeHeads: Array<{ branchIds?: string[] | null }>;
            feePlans: Array<{ courseId: string | null; branchId: string | null; appliedTo: string }>;
        }>('billing.fn_fee_structure_list', context.tenantId);
        const scope = await staffScope(context);
        const effectiveBranch = context.restrictedBranchId ?? context.branchId ?? null;
        let feeHeads = structure.feeHeads ?? [];
        let feePlans = structure.feePlans ?? [];
        if (effectiveBranch) {
            feeHeads = feeHeads.filter(h => !h.branchIds || h.branchIds.length === 0 || h.branchIds.includes(effectiveBranch));
            feePlans = feePlans.filter(p => !p.branchId || p.branchId === effectiveBranch);
        }
        if (scope) {
            const names = await query<{ course_id: string; names: string }>(
                `SELECT course_id, string_agg(name, ', ' ORDER BY name) AS names FROM academics.batches WHERE tenant_id = $1 AND batch_id = ANY($2::uuid[]) GROUP BY course_id`,
                [context.tenantId, scope.batchIds]
            );
            const byCourse = new Map(names.map(n => [n.course_id, n.names]));
            feePlans = feePlans
                .filter(p => !p.courseId || scope.courseIds.includes(p.courseId))
                .map(p => (p.courseId ? { ...p, appliedTo: byCourse.get(p.courseId) ?? p.appliedTo } : p));
        }
        return ok(context, { feeHeads, feePlans });
    } catch (err) {
        return fail(err, context, req);
    }
}

/**
 * Create a Fee Head or Fee Plan
 */
export async function POST(req: NextRequest) {
    const context = await authorize(req, 'billing.write');
    if (context instanceof Response) return context;
    try {
        const body = await req.json();

        // 1. Fee Head creation
        if (body.type === 'fee_head' || (body.code && !body.items)) {
            const { code, name, description, feeType, frequency, isActive, branchIds } = body;
            if (!code?.trim() || !name?.trim()) {
                return problem(context, req, 400, 'Validation Error', 'Fee head code and name are required.');
            }
            const normalizedType = String(feeType || 'fixed').toLowerCase();
            const normalizedFreq = String(frequency || 'one-time').toLowerCase();
            if (!VALID_FEE_TYPES.has(normalizedType)) {
                return problem(context, req, 400, 'Validation Error', `Invalid fee type '${feeType}'.`);
            }
            if (!VALID_FREQUENCIES.has(normalizedFreq)) {
                return problem(context, req, 400, 'Validation Error', `Invalid frequency '${frequency}'.`);
            }
            const cleanBranches: string[] | null = Array.isArray(branchIds) && branchIds.length > 0
                ? [...new Set(branchIds.map(String).filter(Boolean))]
                : null;
            if (cleanBranches) {
                const found = await query(`SELECT branch_id FROM tenant.branches WHERE tenant_id = $1 AND branch_id = ANY($2::uuid[])`, [context.tenantId, cleanBranches]);
                if (found.length !== cleanBranches.length) {
                    return problem(context, req, 400, 'Validation Error', 'One or more selected branches were not found.');
                }
            }

            const result = await callFn<{ success: boolean; feeHeadId: string }>('billing.fn_fee_head_create',
                context.tenantId,
                code.trim().toUpperCase(),
                name.trim(),
                normalizedFreq,
                isActive ?? true,
                context.actorId
            );
            if (result?.feeHeadId) {
                await query(
                    `UPDATE billing.fee_heads SET description = $1, fee_type = $2, branch_ids = $3::uuid[] WHERE fee_head_id = $4 AND tenant_id = $5`,
                    [description?.trim() || null, normalizedType, cleanBranches, result.feeHeadId, context.tenantId]
                );
            }
            return ok(context, result, 201);
        }

        // 2. Fee Plan creation
        const {
            name, courseId, branchId, batchId, subjectApplicability, paymentMode,
            installmentFrequency, installmentCount, discountType, discountPercent, discountAmount, dueDayOfMonth,
            effectiveStartDate, effectiveEndDate, isActive, items,
        } = body;
        const normalizedDiscType = discountType === 'flat' ? 'flat' : 'percent';
        const discPctVal = normalizedDiscType === 'percent' ? Math.max(0, Math.min(100, Number(discountPercent || 0))) : 0;
        const discAmtVal = normalizedDiscType === 'flat' ? Math.max(0, Number(discountAmount || 0)) : 0;
        if (!name?.trim()) {
            return problem(context, req, 400, 'Validation Error', 'Plan name is required.');
        }
        const normalizedSubjApp = String(subjectApplicability || 'all_subjects');
        if (!VALID_SUBJECT_APPLICABILITY.has(normalizedSubjApp)) {
            return problem(context, req, 400, 'Validation Error', 'Invalid subject applicability.');
        }
        const normalizedPayMode = String(paymentMode || 'one_time');
        if (!VALID_PAYMENT_MODES.has(normalizedPayMode)) {
            return problem(context, req, 400, 'Validation Error', 'Payment mode must be one_time or installment.');
        }
        const normalizedInstFreq = normalizedPayMode === 'installment' ? String(installmentFrequency || 'monthly') : null;
        if (normalizedInstFreq && !VALID_INSTALLMENT_FREQS.has(normalizedInstFreq)) {
            return problem(context, req, 400, 'Validation Error', 'Invalid installment frequency.');
        }
        const instCount = normalizedPayMode === 'installment' ? Math.max(1, Math.min(36, Number(installmentCount || 3))) : 1;
        if (effectiveStartDate && effectiveEndDate && String(effectiveEndDate) < String(effectiveStartDate)) {
            return problem(context, req, 400, 'Validation Error', 'Effective end date must be on or after the start date.');
        }

        const relErr = await validatePlanRelations(context.tenantId, {
            branchId: branchId || null,
            courseId: courseId || null,
            batchId: batchId || null,
            items,
        });
        if (relErr) return problem(context, req, 400, 'Validation Error', relErr);

        const activeFlag = isActive ?? true;
        if (activeFlag) {
            const conflictName = await checkPlanConflict(context.tenantId, {
                branchId: branchId || null,
                courseId: courseId || null,
                batchId: batchId || null,
                effectiveStartDate: effectiveStartDate || null,
                effectiveEndDate: effectiveEndDate || null,
            });
            if (conflictName) {
                return problem(context, req, 409, 'Conflict', `An active fee plan ("${conflictName}") already exists for this branch/course/batch scope. Deactivate it first or choose a different scope.`);
            }
        }

        const result = await callFn<{ success: boolean; planId: string }>('billing.fn_fee_plan_create',
            context.tenantId,
            name.trim(),
            courseId || null,
            discPctVal,
            Number(dueDayOfMonth || 5),
            activeFlag,
            Array.isArray(items) ? JSON.stringify(items) : '[]',
            context.actorId
        );
        if (result?.planId) {
            await query(
                `UPDATE billing.fee_plans
                 SET branch_id = $1::uuid,
                     batch_id = $2::uuid,
                     subject_applicability = $3,
                     payment_mode = $4,
                     installment_frequency = $5,
                     installment_count = $6,
                     effective_start_date = $7::date,
                     effective_end_date = $8::date,
                     discount_type = $9,
                     discount_amount = $10
                 WHERE plan_id = $11 AND tenant_id = $12`,
                [
                    branchId || null,
                    batchId || null,
                    normalizedSubjApp,
                    normalizedPayMode,
                    normalizedInstFreq,
                    instCount,
                    effectiveStartDate || null,
                    effectiveEndDate || null,
                    normalizedDiscType,
                    discAmtVal,
                    result.planId,
                    context.tenantId,
                ]
            );
        }
        return ok(context, result, 201);
    } catch (err) {
        return fail(err, context, req);
    }
}

/**
 * Update or toggle an existing Fee Plan or Fee Head
 */
export async function PUT(req: NextRequest) {
    const context = await authorize(req, 'billing.write');
    if (context instanceof Response) return context;
    try {
        const body = await req.json();

        // Quick activate / deactivate Fee Head
        if (body.action === 'toggle_fee_head' && body.feeHeadId) {
            const [head] = await query<{ fee_head_id: string; is_active: boolean; name: string }>(
                `UPDATE billing.fee_heads SET is_active = $1 WHERE fee_head_id = $2 AND tenant_id = $3 RETURNING fee_head_id, is_active, name`,
                [Boolean(body.isActive), body.feeHeadId, context.tenantId]
            );
            if (!head) return problem(context, req, 404, 'Not Found', 'Fee head not found.');
            await withTransaction(tx => writeAudit(tx, {
                tenantId: context.tenantId, actorId: context.actorId,
                action: head.is_active ? 'fee_head.activated' : 'fee_head.deactivated',
                entityType: 'fee_head', entityId: head.fee_head_id, details: { name: head.name, isActive: head.is_active },
            }));
            return ok(context, { success: true, feeHeadId: head.fee_head_id, isActive: head.is_active });
        }

        // Quick activate / deactivate Fee Plan
        if (body.action === 'toggle_fee_plan' && body.planId) {
            const [existing] = await query<{
                plan_id: string; name: string; branch_id: string | null; course_id: string | null; batch_id: string | null;
                effective_start_date: string | null; effective_end_date: string | null;
            }>(
                `SELECT plan_id, name, branch_id, course_id, batch_id, effective_start_date::text, effective_end_date::text
                 FROM billing.fee_plans WHERE plan_id = $1 AND tenant_id = $2`,
                [body.planId, context.tenantId]
            );
            if (!existing) return problem(context, req, 404, 'Not Found', 'Fee plan not found.');
            const nextActive = Boolean(body.isActive);
            if (nextActive) {
                const conflictName = await checkPlanConflict(context.tenantId, {
                    planId: existing.plan_id,
                    branchId: existing.branch_id,
                    courseId: existing.course_id,
                    batchId: existing.batch_id,
                    effectiveStartDate: existing.effective_start_date,
                    effectiveEndDate: existing.effective_end_date,
                });
                if (conflictName) {
                    return problem(context, req, 409, 'Conflict', `Cannot activate: "${conflictName}" is already active for this same branch/course/batch scope.`);
                }
            }
            await query(`UPDATE billing.fee_plans SET is_active = $1 WHERE plan_id = $2 AND tenant_id = $3`, [nextActive, body.planId, context.tenantId]);
            await withTransaction(tx => writeAudit(tx, {
                tenantId: context.tenantId, actorId: context.actorId,
                action: nextActive ? 'fee_plan.activated' : 'fee_plan.deactivated',
                entityType: 'fee_plan', entityId: existing.plan_id, details: { name: existing.name, isActive: nextActive },
            }));
            return ok(context, { success: true, planId: existing.plan_id, isActive: nextActive });
        }

        // 1. Fee Head update
        if (body.type === 'fee_head' || body.feeHeadId) {
            const { feeHeadId, code, name, description, feeType, frequency, isActive, branchIds } = body;
            if (!feeHeadId || !name?.trim() || !code?.trim()) {
                return problem(context, req, 400, 'Validation Error', 'Fee head ID, code, and name are required.');
            }
            const normalizedType = String(feeType || 'fixed').toLowerCase();
            const normalizedFreq = String(frequency || 'one-time').toLowerCase();
            if (!VALID_FEE_TYPES.has(normalizedType)) {
                return problem(context, req, 400, 'Validation Error', `Invalid fee type '${feeType}'.`);
            }
            if (!VALID_FREQUENCIES.has(normalizedFreq)) {
                return problem(context, req, 400, 'Validation Error', `Invalid frequency '${frequency}'.`);
            }
            const cleanBranches: string[] | null = Array.isArray(branchIds) && branchIds.length > 0
                ? [...new Set(branchIds.map(String).filter(Boolean))]
                : null;

            const result = await callFn('billing.fn_fee_head_update',
                context.tenantId,
                feeHeadId,
                code.trim().toUpperCase(),
                name.trim(),
                normalizedFreq,
                isActive ?? true,
                context.actorId
            );
            await query(
                `UPDATE billing.fee_heads SET description = $1, fee_type = $2, branch_ids = $3::uuid[] WHERE fee_head_id = $4 AND tenant_id = $5`,
                [description?.trim() || null, normalizedType, cleanBranches, feeHeadId, context.tenantId]
            );
            return ok(context, result);
        }

        // 2. Fee Plan update
        const {
            planId, name, courseId, branchId, batchId, subjectApplicability,
            paymentMode, installmentFrequency, installmentCount, discountType, discountPercent, discountAmount,
            dueDayOfMonth, effectiveStartDate, effectiveEndDate, isActive, items,
        } = body;
        if (!planId || !name?.trim()) {
            return problem(context, req, 400, 'Validation Error', 'Plan ID and name are required.');
        }

        const [existingPlan] = await query<{
            course_id: string | null;
            branch_id: string | null;
            batch_id: string | null;
            subject_applicability: string | null;
            payment_mode: string | null;
            installment_frequency: string | null;
            installment_count: number | null;
            effective_start_date: string | null;
            effective_end_date: string | null;
        }>(
            `SELECT course_id, branch_id, batch_id, subject_applicability, payment_mode,
                    installment_frequency, installment_count,
                    effective_start_date::text, effective_end_date::text
             FROM billing.fee_plans
             WHERE plan_id = $1 AND tenant_id = $2`,
            [planId, context.tenantId]
        );
        if (!existingPlan) {
            return problem(context, req, 404, 'Not Found', 'Fee plan not found.');
        }

        const resolvedCourseId = courseId !== undefined ? (courseId || null) : existingPlan.course_id;
        const resolvedBranchId = branchId !== undefined ? (branchId || null) : existingPlan.branch_id;
        const resolvedBatchId = batchId !== undefined ? (batchId || null) : existingPlan.batch_id;
        const resolvedSubjApp = subjectApplicability !== undefined ? String(subjectApplicability || 'all_subjects') : (existingPlan.subject_applicability || 'all_subjects');
        const resolvedPayMode = paymentMode !== undefined ? String(paymentMode || 'one_time') : (existingPlan.payment_mode || 'one_time');
        const resolvedInstFreq = resolvedPayMode === 'installment'
            ? (installmentFrequency !== undefined ? String(installmentFrequency || 'monthly') : (existingPlan.installment_frequency || 'monthly'))
            : null;
        const resolvedInstCount = resolvedPayMode === 'installment'
            ? Math.max(1, Math.min(36, Number(installmentCount !== undefined ? installmentCount : (existingPlan.installment_count || 3))))
            : 1;
        const resolvedStartDate = effectiveStartDate !== undefined ? (effectiveStartDate || null) : existingPlan.effective_start_date;
        const resolvedEndDate = effectiveEndDate !== undefined ? (effectiveEndDate || null) : existingPlan.effective_end_date;

        const normalizedDiscType = discountType === 'flat' ? 'flat' : 'percent';
        const discPctVal = normalizedDiscType === 'percent' ? Math.max(0, Math.min(100, Number(discountPercent || 0))) : 0;
        const discAmtVal = normalizedDiscType === 'flat' ? Math.max(0, Number(discountAmount || 0)) : 0;

        if (resolvedStartDate && resolvedEndDate && String(resolvedEndDate) < String(resolvedStartDate)) {
            return problem(context, req, 400, 'Validation Error', 'Effective end date must be on or after the start date.');
        }

        const relErr = await validatePlanRelations(context.tenantId, {
            branchId: resolvedBranchId,
            courseId: resolvedCourseId,
            batchId: resolvedBatchId,
            items,
        });
        if (relErr) return problem(context, req, 400, 'Validation Error', relErr);

        const activeFlag = isActive ?? true;
        if (activeFlag) {
            const conflictName = await checkPlanConflict(context.tenantId, {
                planId,
                branchId: resolvedBranchId,
                courseId: resolvedCourseId,
                batchId: resolvedBatchId,
                effectiveStartDate: resolvedStartDate,
                effectiveEndDate: resolvedEndDate,
            });
            if (conflictName) {
                return problem(context, req, 409, 'Conflict', `An active fee plan ("${conflictName}") already exists for this branch/course/batch scope.`);
            }
        }

        const result = await callFn('billing.fn_fee_plan_update',
            context.tenantId,
            planId,
            name.trim(),
            discPctVal,
            activeFlag,
            Array.isArray(items) ? JSON.stringify(items) : null,
            context.actorId
        );
        await query(
            `UPDATE billing.fee_plans
             SET course_id = $1::uuid,
                 branch_id = $2::uuid,
                 batch_id = $3::uuid,
                 subject_applicability = $4,
                 payment_mode = $5,
                 installment_frequency = $6,
                 installment_count = $7,
                 due_day_of_month = COALESCE($8, due_day_of_month),
                 effective_start_date = $9::date,
                 effective_end_date = $10::date,
                 discount_type = $11,
                 discount_amount = $12
             WHERE plan_id = $13 AND tenant_id = $14`,
            [
                resolvedCourseId,
                resolvedBranchId,
                resolvedBatchId,
                resolvedSubjApp,
                resolvedPayMode,
                resolvedInstFreq,
                resolvedInstCount,
                dueDayOfMonth !== undefined ? Number(dueDayOfMonth) : null,
                resolvedStartDate,
                resolvedEndDate,
                normalizedDiscType,
                discAmtVal,
                planId,
                context.tenantId,
            ]
        );
        return ok(context, result);
    } catch (err) {
        return fail(err, context, req);
    }
}

/**
 * Safely delete an unused Fee Head (blocks deletion if used in any fee plan or invoice)
 */
export async function DELETE(req: NextRequest) {
    const context = await authorize(req, 'billing.write');
    if (context instanceof Response) return context;
    try {
        const feeHeadId = req.nextUrl.searchParams.get('feeHeadId');
        if (!feeHeadId) {
            return problem(context, req, 400, 'Validation Error', 'feeHeadId is required.');
        }
        const [head] = await query<{ fee_head_id: string; name: string; code: string }>(
            `SELECT fee_head_id, name, code FROM billing.fee_heads WHERE fee_head_id = $1 AND tenant_id = $2`,
            [feeHeadId, context.tenantId]
        );
        if (!head) return problem(context, req, 404, 'Not Found', 'Fee head not found.');

        const [usage] = await query<{ used_in_plans: boolean; used_in_invoices: boolean }>(
            `SELECT EXISTS (SELECT 1 FROM billing.fee_plan_items WHERE fee_head_id = $1) AS used_in_plans,
                    EXISTS (SELECT 1 FROM billing.invoice_items WHERE fee_head_id = $1) AS used_in_invoices`,
            [feeHeadId]
        );
        if (usage?.used_in_plans || usage?.used_in_invoices) {
            return problem(
                context,
                req,
                409,
                'Conflict',
                `"${head.name}" is already used in ${usage.used_in_invoices ? 'invoices' : 'fee plans'} and cannot be deleted. Deactivate it instead.`
            );
        }

        await withTransaction(async tx => {
            await tx.query(`DELETE FROM billing.fee_heads WHERE fee_head_id = $1 AND tenant_id = $2`, [feeHeadId, context.tenantId]);
            await writeAudit(tx, {
                tenantId: context.tenantId,
                actorId: context.actorId,
                action: 'fee_head.deleted',
                entityType: 'fee_head',
                entityId: feeHeadId,
                details: { name: head.name, code: head.code },
            });
        });

        return ok(context, { deleted: true, feeHeadId });
    } catch (err) {
        return fail(err, context, req);
    }
}
