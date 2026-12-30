import { requireModuleInAcademy } from '@/lib/activities/academy-type';
import { NextRequest } from 'next/server';
import { callFn, query } from '@/lib/db/db';
import * as v from '@/lib/api/validate';
import { academyToday } from '@/lib/billing/course-period';

async function batchInBranch(tenantId: string, batchId: string, branchId: string) {
    const [row] = await query(`SELECT 1 FROM academics.batches WHERE tenant_id = $1 AND batch_id::text = $2 AND branch_id = $3`, [tenantId, batchId, branchId]);
    return Boolean(row);
}
import { authorize } from '@/lib/api/context';
import { notifyBooking, notifyFacility } from '@/lib/notifications/activity';
import { can } from '@/lib/auth';
import { ok, fail, problem } from '@/lib/api/respond';
import { requireStudentInScope, batchInScope } from '@/lib/api/scope';
import { branchForWrite, readObject, requireRecordInScope } from '@/lib/activities/scope';
import { financeSchema } from '@/lib/finance/schema';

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
        await requireModuleInAcademy(context, 'facilities');
        const date = req.nextUrl.searchParams.get('date');
        if (date && !DATE.test(date)) return problem(context, req, 400, 'Validation Error', 'date must be YYYY-MM-DD.');
        // A real calendar date (2026-02-30 → friendly 400, QA S-004); default: the academy's today, not UTC
        const day = date ? v.date(date, 'date') : await academyToday({ query }, context.tenantId);
        const rows = await callFn<Array<{ branchId: string | null; bookings?: Array<{ bookingId: string }> }>>('activities.fn_facility_list', context.tenantId, context.branchId, day);
        // Payment of each booking (migration 047): a paid booking counts as facility revenue in Finance
        const paid = new Map<string, Record<string, unknown>>();
        const ids = rows.flatMap(f => (f.bookings ?? []).map(b => b.bookingId)).filter(Boolean);
        if (ids.length > 0 && (await financeSchema()).bookingPayments) {
            for (const p of await query<{ booking_id: string; payment_status: string; paid_on: string | null; payment_method: string | null; payment_reference: string | null }>(
                `SELECT booking_id, payment_status, paid_on::text, payment_method, payment_reference FROM activities.facility_bookings WHERE tenant_id = $1 AND booking_id = ANY($2::uuid[])`,
                [context.tenantId, ids])) {
                paid.set(p.booking_id, { paymentStatus: p.payment_status, paidOn: p.paid_on, paymentMethod: p.payment_method, paymentReference: p.payment_reference });
            }
        }
        // Academy-wide facilities are booked by users of all branches only (requireRecordInScope); the screen hides Book for the others
        return ok(context, rows.map(f => ({
            ...f, canEdit: !(context.restrictedBranchId && !f.branchId),
            bookings: (f.bookings ?? []).map(b => ({ ...b, ...(paid.get(b.bookingId) ?? {}) })),
        })));
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function POST(req: NextRequest) {
    const context = await authorize(req, 'attendance.write');
    if (context instanceof Response) return context;
    try {
        await requireModuleInAcademy(context, 'facilities');
        const body = await readObject(req);
        if (body?.action === 'book') {
            await requireRecordInScope(context, 'facility', body.facilityId);
            v.uuid(body.batchId, 'Training session', { optional: true });
            if (typeof body.studentId === 'string' && body.studentId) await requireStudentInScope(context, body.studentId);
            // The training session must be one this user may work with: own branch and, for Staff, assigned (QA S-015)
            if (typeof body.batchId === 'string' && body.batchId && !(await batchInScope(context, body.batchId))) {
                return problem(context, req, 403, 'Forbidden', context.restrictedBranchId && !(await batchInBranch(context.tenantId, body.batchId, context.restrictedBranchId))
                    ? 'This training session belongs to another branch.'
                    : 'This training session is not assigned to you.');
            }
            const booking = await callFn<{ bookingId: string }>('activities.fn_booking_create', context.tenantId, context.actorId, body);
            await notifyBooking(context, booking.bookingId, 'created');
            return ok(context, booking, 201);
        }
        if (!context.isPlatformAdmin && !can(context.actorRole, 'branches.write')) {
            return problem(context, req, 403, 'Forbidden', 'Only academy administrators can add facilities.');
        }
        const payload = { ...body, facilityId: null, branchId: branchForWrite(context, body?.branchId) };
        const facility = await callFn<{ facilityId: string }>('activities.fn_facility_save', context.tenantId, context.actorId, payload);
        await notifyFacility(context, facility.facilityId, 'added');
        return ok(context, facility, 201);
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function PUT(req: NextRequest) {
    const context = await authorize(req, 'attendance.write');
    if (context instanceof Response) return context;
    try {
        await requireModuleInAcademy(context, 'facilities');
        const body = await readObject(req);
        if (body?.action === 'cancel-booking') {
            await requireRecordInScope(context, 'booking', body.bookingId);
            const cancelled = await callFn('activities.fn_booking_cancel', context.tenantId, context.actorId, body.bookingId);
            await notifyBooking(context, body.bookingId, 'cancelled');
            return ok(context, cancelled);
        }
        if (!context.isPlatformAdmin && !can(context.actorRole, 'branches.write')) {
            return problem(context, req, 403, 'Forbidden', 'Only academy administrators can change facilities.');
        }
        await requireRecordInScope(context, 'facility', body?.facilityId);
        const [saved] = await query<Record<string, unknown>>(
            `SELECT name, facility_type AS "facilityType", capacity, hourly_rate::text AS "hourlyRate", to_char(open_time, 'HH24:MI') AS "openTime",
                    to_char(close_time, 'HH24:MI') AS "closeTime", is_active AS "isActive" FROM activities.facilities WHERE facility_id = $1`, [body.facilityId]);
        const payload: Record<string, unknown> = { ...saved, ...body };
        if (context.restrictedBranchId || 'branchId' in body) payload.branchId = branchForWrite(context, body.branchId);
        const facility = await callFn('activities.fn_facility_save', context.tenantId, context.actorId, payload);
        await notifyFacility(context, body.facilityId, 'updated');
        return ok(context, facility);
    } catch (err) {
        return fail(err, context, req);
    }
}
