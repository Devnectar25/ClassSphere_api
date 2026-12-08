import { NextRequest } from 'next/server';
import { callFn } from '@/lib/db/db';
import { authorize } from '@/lib/api/context';
import { can } from '@/lib/auth';
import { ok, fail, problem } from '@/lib/api/respond';
import { requireAssignedBatch, requireStudentInScope } from '@/lib/api/scope';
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
        return ok(context, await callFn('activities.fn_facility_list', context.tenantId, context.branchId, date || new Date().toISOString().slice(0, 10)));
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
            if (typeof body.batchId === 'string' && body.batchId) await requireAssignedBatch(context, body.batchId);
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
