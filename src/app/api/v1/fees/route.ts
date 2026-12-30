import { NextRequest } from 'next/server';
import { callFn, query, withTransaction } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import { staffScope } from '@/lib/api/scope';
import { writeAudit } from '@/lib/billing/credit-ledger';
import * as v from '@/lib/api/validate';

const VALID_FEE_TYPES = new Set(['one-time', 'recurring', 'fixed']);
const VALID_FREQUENCIES = new Set(['one-time', 'once', 'monthly', 'quarterly', 'half-yearly', 'yearly', 'term', 'annual', 'per-exam']);
const VALID_SUBJECT_APPLICABILITY = new Set(['all_subjects', 'selected_subjects', 'not_applicable']);
const VALID_PAYMENT_MODES = new Set(['one_time', 'installment']);
const VALID_INSTALLMENT_FREQS = new Set(['monthly', 'every_2_months', 'quarterly', 'half-yearly', 'yearly', 'custom']);
const NIL_UUID = '00000000-0000-0000-0000-000000000000';
// Plan item amounts are NUMERIC(10,2)
const MAX_MONEY = 99_999_999.99;
const FEE_HEAD_CODE = /^[A-Z0-9-]{2,20}$/;
const DUPLICATE_CODE = { fee_heads_tenant_id_code_key: 'A fee head with this code already exists. Choose a different code.' };

/** A money value with at most 2 decimals: the columns are NUMERIC(…,2), so extra decimals would be rounded silently. */
function money(value: unknown, label: string, opts: { min: number; max?: number }): number {
    const n = v.num(value, label, { min: opts.min, max: opts.max ?? MAX_MONEY }) as number;
    if (Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) v.invalid(`${label} can have at most 2 decimal places.`);
    return n;
}

/** Fee plan line items: at least one fee head, each once, each with an amount above zero. */
function planItems(items: unknown): Array<{ feeHeadId: string; amount: number }> {
    if (!Array.isArray(items) || items.length === 0) v.invalid('Add at least one fee head with an amount greater than zero.');
    if (items.length > 100) v.invalid('A fee plan can have at most 100 fee heads.');
    const seen = new Set<string>();
    return items.map((it: { feeHeadId?: unknown; amount?: unknown } | null) => {
        const feeHeadId = (v.uuid(it?.feeHeadId, 'Fee head') as string).toLowerCase();
        if (seen.has(feeHeadId)) v.invalid('Each fee head can be added to a plan only once.');
        seen.add(feeHeadId);
        return { feeHeadId, amount: money(it?.amount, 'Fee head amount', { min: 0.01 }) };
    });
}

/** Shared fee head fields of create and update. `keepCode` lets an existing record keep a code made before the format rule. */
function feeHeadFields(body: Record<string, unknown>, keepCode?: string | null) {
    const name = v.requiredText(body.name, 'Fee head name', { min: 2, max: 150 });
    const code = String(body.code ?? '').trim().toUpperCase();
    if (!code) v.invalid('Fee head code is required.');
    if (code !== keepCode && !FEE_HEAD_CODE.test(code)) v.invalid('Fee head code must be 2–20 characters: letters, numbers and hyphens only.');
    const description = v.text(body.description, 'Description', { max: 500, optional: true });
    const branchIds = body.branchIds;
    if (branchIds !== undefined && branchIds !== null && !Array.isArray(branchIds)) v.invalid('Branches must be a list.');
    const cleanBranches: string[] | null = Array.isArray(branchIds) && branchIds.length > 0
        ? [...new Set(branchIds.map(b => (v.uuid(b, 'Branch') as string).toLowerCase()))]
        : null;
    return { name, code, description, cleanBranches };
}

/** Discount of a fee plan. Out-of-range values are refused, not clamped. A flat discount may not exceed the plan total. */
function planDiscount(body: Record<string, unknown>, subtotal: number) {
    const type = body.discountType === 'flat' ? 'flat' : 'percent';
    const percent = type === 'percent' && body.discountPercent !== undefined && body.discountPercent !== null && body.discountPercent !== ''
        ? money(body.discountPercent, 'Discount percentage', { min: 0, max: 100 }) : 0;
    const amount = type === 'flat' && body.discountAmount !== undefined && body.discountAmount !== null && body.discountAmount !== ''
        ? money(body.discountAmount, 'Discount amount', { min: 0 }) : 0;
    if (amount > subtotal) v.invalid('Discount amount cannot be more than the plan total.');
    return { type, percent, amount };
}

/** Installment count (2–36 whole) and due day (1–28 whole); empty values fall back to the given defaults. */
function planSchedule(installmentCount: unknown, dueDayOfMonth: unknown, defaults: { count: number; dueDay: number | null }) {
    const empty = (x: unknown) => x === undefined || x === null || x === '';
    const count = empty(installmentCount) ? defaults.count : v.num(installmentCount, 'Installment count', { min: 2, max: 36, integer: true }) as number;
    const dueDay = empty(dueDayOfMonth) ? defaults.dueDay : v.num(dueDayOfMonth, 'Due day of month', { min: 1, max: 28, integer: true }) as number;
    return { count, dueDay };
}

function planDates(start: unknown, end: unknown) {
    const s = v.date(start, 'Effective start date', { optional: true });
    const e = v.date(end, 'Effective end date', { optional: true });
    if (s && e && e < s) v.invalid('Effective end date must be on or after the start date.');
    return { start: s, end: e };
}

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
/**
 * Branch-restricted users (Branch Managers) may manage only their own branch's fee plans. Fee heads are academy-wide
 * settings, so only academy-wide users change them (QA BUG-R-06). Returns a problem message, or null when allowed.
 */
async function feeBranchProblem(context: { tenantId: string; restrictedBranchId?: string | null }, body: Record<string, unknown>, kind: 'create' | 'update'): Promise<string | null> {
    const branch = context.restrictedBranchId;
    if (!branch) return null;
    const isHead = body.type === 'fee_head' || body.action === 'toggle_fee_head' || Boolean(body.feeHeadId) || (kind === 'create' && Boolean(body.code) && !body.items);
    if (isHead) return 'Fee heads apply to the whole academy. Ask an academy administrator or Finance to change them.';
    if (kind === 'create' && (body.branchId || null) !== branch) return 'You can only create fee plans for your own branch.';
    if (kind === 'update') {
        if (body.planId) {
            const [plan] = await query<{ branch_id: string | null }>(`SELECT branch_id FROM billing.fee_plans WHERE plan_id::text = $1 AND tenant_id = $2`, [String(body.planId), context.tenantId]);
            if (plan && plan.branch_id !== branch) return 'This fee plan belongs to another branch or to the whole academy.';
        }
        if (body.branchId !== undefined && (body.branchId || null) !== branch) return 'You can only move fee plans within your own branch.';
    }
    return null;
}

export async function POST(req: NextRequest) {
    const context = await authorize(req, 'billing.write');
    if (context instanceof Response) return context;
    try {
        const body = await req.json();
        const branchProblem = await feeBranchProblem(context, body ?? {}, 'create');
        if (branchProblem) return problem(context, req, 403, 'Forbidden', branchProblem);

        // 1. Fee Head creation
        if (body.type === 'fee_head' || (body.code && !body.items)) {
            const { feeType, frequency, isActive } = body;
            const { name, code, description, cleanBranches } = feeHeadFields(body);
            const normalizedType = String(feeType || 'fixed').toLowerCase();
            const normalizedFreq = String(frequency || 'one-time').toLowerCase();
            if (!VALID_FEE_TYPES.has(normalizedType)) {
                return problem(context, req, 400, 'Validation Error', `Invalid fee type '${feeType}'.`);
            }
            if (!VALID_FREQUENCIES.has(normalizedFreq)) {
                return problem(context, req, 400, 'Validation Error', `Invalid frequency '${frequency}'.`);
            }
            if (cleanBranches) {
                const found = await query(`SELECT branch_id FROM tenant.branches WHERE tenant_id = $1 AND branch_id = ANY($2::uuid[])`, [context.tenantId, cleanBranches]);
                if (found.length !== cleanBranches.length) {
                    return problem(context, req, 400, 'Validation Error', 'One or more selected branches were not found.');
                }
            }

            const result = await callFn<{ success: boolean; feeHeadId: string }>('billing.fn_fee_head_create',
                context.tenantId,
                code,
                name,
                normalizedFreq,
                isActive ?? true,
                context.actorId
            );
            if (result?.feeHeadId) {
                await query(
                    `UPDATE billing.fee_heads SET description = $1, fee_type = $2, branch_ids = $3::uuid[] WHERE fee_head_id = $4 AND tenant_id = $5`,
                    [description, normalizedType, cleanBranches, result.feeHeadId, context.tenantId]
                );
            }
            return ok(context, result, 201);
        }

        // 2. Fee Plan creation
        const {
            courseId, branchId, batchId, subjectApplicability, paymentMode,
            installmentFrequency, installmentCount, dueDayOfMonth,
            effectiveStartDate, effectiveEndDate, isActive,
        } = body;
        const name = v.requiredText(body.name, 'Plan name', { min: 2, max: 150 });
        v.uuid(branchId, 'Branch', { optional: true });
        v.uuid(courseId, 'Course', { optional: true });
        v.uuid(batchId, 'Batch', { optional: true });
        const items = planItems(body.items);
        const subtotal = items.reduce((t, it) => t + Math.round(it.amount * 100), 0) / 100;
        const discount = planDiscount(body, subtotal);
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
        const schedule = planSchedule(normalizedPayMode === 'installment' ? installmentCount : undefined, dueDayOfMonth, { count: 3, dueDay: 5 });
        const instCount = normalizedPayMode === 'installment' ? schedule.count : 1;
        const dates = planDates(effectiveStartDate, effectiveEndDate);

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
                effectiveStartDate: dates.start,
                effectiveEndDate: dates.end,
            });
            if (conflictName) {
                return problem(context, req, 409, 'Conflict', `An active fee plan ("${conflictName}") already exists for this branch/course/batch scope. Deactivate it first or choose a different scope.`);
            }
        }

        const result = await callFn<{ success: boolean; planId: string }>('billing.fn_fee_plan_create',
            context.tenantId,
            name,
            courseId || null,
            discount.percent,
            schedule.dueDay,
            activeFlag,
            JSON.stringify(items),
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
                    dates.start,
                    dates.end,
                    discount.type,
                    discount.amount,
                    result.planId,
                    context.tenantId,
                ]
            );
        }
        return ok(context, result, 201);
    } catch (err) {
        const dup = v.conflictMessage(err, DUPLICATE_CODE);
        if (dup) return problem(context, req, 409, 'Conflict', dup);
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
        const branchProblem = await feeBranchProblem(context, body ?? {}, 'update');
        if (branchProblem) return problem(context, req, 403, 'Forbidden', branchProblem);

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
            const { feeType, frequency, isActive } = body;
            const feeHeadId = v.uuid(body.feeHeadId, 'Fee head') as string;
            const [current] = await query<{ code: string }>(`SELECT code FROM billing.fee_heads WHERE fee_head_id = $1 AND tenant_id = $2`, [feeHeadId, context.tenantId]);
            if (!current) return problem(context, req, 404, 'Not Found', 'Fee head not found.');
            const { name, code, description, cleanBranches } = feeHeadFields(body, current.code);
            const normalizedType = String(feeType || 'fixed').toLowerCase();
            const normalizedFreq = String(frequency || 'one-time').toLowerCase();
            if (!VALID_FEE_TYPES.has(normalizedType)) {
                return problem(context, req, 400, 'Validation Error', `Invalid fee type '${feeType}'.`);
            }
            if (!VALID_FREQUENCIES.has(normalizedFreq)) {
                return problem(context, req, 400, 'Validation Error', `Invalid frequency '${frequency}'.`);
            }
            if (cleanBranches) {
                const found = await query(`SELECT branch_id FROM tenant.branches WHERE tenant_id = $1 AND branch_id = ANY($2::uuid[])`, [context.tenantId, cleanBranches]);
                if (found.length !== cleanBranches.length) {
                    return problem(context, req, 400, 'Validation Error', 'One or more selected branches were not found.');
                }
            }

            const result = await callFn('billing.fn_fee_head_update',
                context.tenantId,
                feeHeadId,
                code,
                name,
                normalizedFreq,
                isActive ?? true,
                context.actorId
            );
            await query(
                `UPDATE billing.fee_heads SET description = $1, fee_type = $2, branch_ids = $3::uuid[] WHERE fee_head_id = $4 AND tenant_id = $5`,
                [description, normalizedType, cleanBranches, feeHeadId, context.tenantId]
            );
            return ok(context, result);
        }

        // 2. Fee Plan update
        const {
            courseId, branchId, batchId, subjectApplicability,
            paymentMode, installmentFrequency, installmentCount,
            dueDayOfMonth, effectiveStartDate, effectiveEndDate, isActive,
        } = body;
        const planId = v.uuid(body.planId, 'Fee plan') as string;
        const name = v.requiredText(body.name, 'Plan name', { min: 2, max: 150 });
        v.uuid(branchId, 'Branch', { optional: true });
        v.uuid(courseId, 'Course', { optional: true });
        v.uuid(batchId, 'Batch', { optional: true });
        // Items are optional on update (left as they are when omitted), but a list that is sent must be valid
        const items = body.items === undefined || body.items === null ? null : planItems(body.items);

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
            discount_type: string | null;
            discount_amount: string | null;
            discount_percent: string | null;
            is_active: boolean;
        }>(
            `SELECT course_id, branch_id, batch_id, subject_applicability, payment_mode,
                    installment_frequency, installment_count,
                    effective_start_date::text, effective_end_date::text,
                    discount_type, discount_amount::text, discount_percent::text, is_active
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
        // Only values sent are checked; an omitted count keeps the stored one
        const schedule = planSchedule(resolvedPayMode === 'installment' ? installmentCount : undefined, dueDayOfMonth,
            { count: existingPlan.installment_count || 3, dueDay: null });
        const resolvedInstCount = resolvedPayMode === 'installment' ? schedule.count : 1;
        const dates = planDates(
            effectiveStartDate !== undefined ? effectiveStartDate : existingPlan.effective_start_date,
            effectiveEndDate !== undefined ? effectiveEndDate : existingPlan.effective_end_date,
        );
        const resolvedStartDate = dates.start;
        const resolvedEndDate = dates.end;

        // The flat discount is checked against the items sent, or the plan's stored items when none are sent
        const [stored] = items ? [] : await query<{ total: string | null }>(
            `SELECT SUM(amount)::text AS total FROM billing.fee_plan_items WHERE plan_id = $1`, [planId]);
        const subtotal = items
            ? items.reduce((t, it) => t + Math.round(it.amount * 100), 0) / 100
            : Number(stored?.total ?? 0);
        // Discount fields that are not sent keep the stored discount, as omitted items do (QA B-09: a rename wiped it)
        const sent = (x: unknown) => x !== undefined;
        const discountBody = sent(body.discountType) || sent(body.discountPercent) || sent(body.discountAmount)
            ? {
                discountType: body.discountType ?? (sent(body.discountAmount) && !sent(body.discountPercent) ? 'flat' : sent(body.discountPercent) ? 'percent' : existingPlan.discount_type),
                discountPercent: body.discountPercent, discountAmount: body.discountAmount,
            }
            : { discountType: existingPlan.discount_type, discountPercent: existingPlan.discount_percent, discountAmount: existingPlan.discount_amount };
        const discount = planDiscount(discountBody, subtotal);

        const relErr = await validatePlanRelations(context.tenantId, {
            branchId: resolvedBranchId,
            courseId: resolvedCourseId,
            batchId: resolvedBatchId,
            items,
        });
        if (relErr) return problem(context, req, 400, 'Validation Error', relErr);

        // An omitted active flag keeps the stored one, instead of re-activating a deactivated plan (QA B-09)
        const activeFlag = typeof isActive === 'boolean' ? isActive : existingPlan.is_active;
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
            name,
            discount.percent,
            activeFlag,
            items ? JSON.stringify(items) : null,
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
                schedule.dueDay,
                resolvedStartDate,
                resolvedEndDate,
                discount.type,
                discount.amount,
                planId,
                context.tenantId,
            ]
        );
        return ok(context, result);
    } catch (err) {
        const dup = v.conflictMessage(err, DUPLICATE_CODE);
        if (dup) return problem(context, req, 409, 'Conflict', dup);
        return fail(err, context, req);
    }
}

/**
 * Safely delete an unused Fee Head (blocks deletion if used in any fee plan or invoice)
 */
export async function DELETE(req: NextRequest) {
    const context = await authorize(req, 'billing.write');
    if (context instanceof Response) return context;
    if (context.restrictedBranchId) return problem(context, req, 403, 'Forbidden', 'Fee heads apply to the whole academy. Ask an academy administrator or Finance to change them.');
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
