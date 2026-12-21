import { NextRequest } from 'next/server';
import { callFn, query } from '@/lib/db/db';
import * as v from '@/lib/api/validate';
import { academyToday } from '@/lib/billing/course-period';

async function batchInBranch(tenantId: string, batchId: string, branchId: string) {
    const [row] = await query(`SELECT 1 FROM academics.batches WHERE tenant_id = $1 AND batch_id::text = $2 AND branch_id = $3`, [tenantId, batchId, branchId]);
    return Boolean(row);
}
import { authorize } from '@/lib/api/context';
import { can } from '@/lib/auth';
import { ok, fail, problem } from '@/lib/api/respond';
import { requireStudentInScope, batchInScope } from '@/lib/api/scope';
import { branchForWrite, requireRecordInScope } from '@/lib/activities/scope';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Facilities & Bookings API — turfs, courts, pools, studios and their time-slot bookings.
 * GET  → ?date=YYYY-MM-DD   facilities with that day's bookings
 * POST → { action: 'book', facilityId, bookingDate, startTime, endTime, bookedFor? | studentId? | batchId?, purpose? }
 *        { name, facilityType, capacity?, hourlyRate?, openTime?, closeTime?, branchId? }   (new facility)
 * PUT  → { action: 'cancel-booking', bookingId }  or  { facilityId, ...fields, isActive? }
 */
export async function GET(req: NextRequest) {
    const context = await authorize(req, 'academics.read');
    if (context instanceof Response) return context;
    try {
        const date = req.nextUrl.searchParams.get('date');
        if (date && !DATE.test(date)) return problem(context, req, 400, 'Validation Error', 'date must be YYYY-MM-DD.');
        // A real calendar date (2026-02-30 → friendly 400, QA S-004); default: the academy's today, not UTC
        const day = date ? v.date(date, 'date') : await academyToday({ query }, context.tenantId);
        return ok(context, await callFn('activities.fn_facility_list', context.tenantId, context.branchId, day));
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function POST(req: NextRequest) {
    const context = await authorize(req, 'attendance.write');
    if (context instanceof Response) return context;
    try {
        const body = await req.json();
        if (body?.action === 'book') {
            await requireRecordInScope(context, 'facility', body.facilityId);
            if (typeof body.studentId === 'string' && body.studentId) await requireStudentInScope(context, body.studentId);
            // The training session must be one this user may work with: own branch and, for Staff, assigned (QA S-015)
            if (typeof body.batchId === 'string' && body.batchId && !(await batchInScope(context, body.batchId))) {
                return problem(context, req, 403, 'Forbidden', context.restrictedBranchId && !(await batchInBranch(context.tenantId, body.batchId, context.restrictedBranchId))
                    ? 'This training session belongs to another branch.'
                    : 'This training session is not assigned to you.');
            }
            return ok(context, await callFn('activities.fn_booking_create', context.tenantId, context.actorId, body), 201);
        }
        if (!context.isPlatformAdmin && !can(context.actorRole, 'branches.write')) {
            return problem(context, req, 403, 'Forbidden', 'Only academy administrators can add facilities.');
        }
        const payload = { ...body, facilityId: null, branchId: branchForWrite(context, body?.branchId) };
        return ok(context, await callFn('activities.fn_facility_save', context.tenantId, context.actorId, payload), 201);
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function PUT(req: NextRequest) {
    const context = await authorize(req, 'attendance.write');
    if (context instanceof Response) return context;
    try {
        const body = await req.json();
        if (body?.action === 'cancel-booking') {
            await requireRecordInScope(context, 'booking', body.bookingId);
            return ok(context, await callFn('activities.fn_booking_cancel', context.tenantId, context.actorId, body.bookingId));
        }
        if (!context.isPlatformAdmin && !can(context.actorRole, 'branches.write')) {
            return problem(context, req, 403, 'Forbidden', 'Only academy administrators can change facilities.');
        }
        await requireRecordInScope(context, 'facility', body?.facilityId);
        const payload = { ...body, branchId: branchForWrite(context, body.branchId) };
        return ok(context, await callFn('activities.fn_facility_save', context.tenantId, context.actorId, payload));
    } catch (err) {
        return fail(err, context, req);
    }
}
