import { query } from '@/lib/db/db';
import { notifyGuardians } from '@/lib/notifications/service';

/**
 * Tells the parents of a batch's current students that its timetable (days, times, room) or its instructor changed, so the
 * portal does not change silently (QA DQ-2). One notification per child (notifyGuardians names each child), opening the
 * child's Timetable page. Nothing is sent for a closed batch or one without students.
 */
const DAY = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function clock(hhmm: string) {
    const [h, m] = hhmm.split(':').map(Number);
    return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

export type BatchSchedule = { weekday: number; startTime: string; endTime: string };

/** A comparable form of a timetable: same days, times and room give the same string. */
export function timetableKey(schedules: BatchSchedule[], room: string | null | undefined) {
    const slots = schedules.map(s => `${s.weekday}@${String(s.startTime).slice(0, 5)}-${String(s.endTime).slice(0, 5)}`).sort().join(',');
    return `${slots}|${(room ?? '').trim().toLowerCase()}`;
}

export async function notifyParentsOfBatchChange(o: { tenantId: string; batchId: string; actorId: string; change: 'timetable' | 'instructor' }) {
    const [b] = await query<{ name: string; program: string; room: string | null; status: string; instructor: string | null }>(
        `SELECT b.name, c.title AS program, b.room, b.status, u.full_name AS instructor
         FROM academics.batches b JOIN academics.courses c ON c.course_id = b.course_id
         LEFT JOIN identity_app.users u ON u.user_id = b.instructor_user_id
         WHERE b.tenant_id = $1 AND b.batch_id = $2`, [o.tenantId, o.batchId]);
    if (!b || ['completed', 'cancelled', 'inactive'].includes(b.status)) return;
    if (o.change === 'instructor' && !b.instructor) return; // "no instructor yet" is not news for a parent
    const students = (await query<{ student_id: string }>(
        `SELECT DISTINCT e.student_id FROM academics.enrollments e JOIN academics.students s ON s.student_id = e.student_id
         WHERE e.tenant_id = $1 AND e.batch_id = $2 AND e.status IN ('enrolled', 'confirmed', 'active', 'approved') AND s.status = 'active'`,
        [o.tenantId, o.batchId])).map(r => r.student_id);
    if (students.length === 0) return;
    const where = `${b.name} (${b.program})`;
    let title: string, message: string;
    if (o.change === 'timetable') {
        const slots = await query<{ weekday: number; start: string; end: string }>(
            `SELECT weekday, to_char(start_time, 'HH24:MI') AS start, to_char(end_time, 'HH24:MI') AS "end"
             FROM academics.batch_schedules WHERE tenant_id = $1 AND batch_id = $2 ORDER BY weekday, start_time`, [o.tenantId, o.batchId]);
        const when = slots.length ? slots.map(s => `${DAY[s.weekday]} ${clock(s.start)}–${clock(s.end)}`).join(', ') : 'no fixed days yet';
        title = 'Timetable changed';
        message = `Your child's ${where} timetable has changed: ${when}${b.room ? ` · ${b.room}` : ''}. See the Timetable page.`;
    } else {
        title = 'New instructor';
        message = `Your child's ${where} is now taught by ${b.instructor}.`;
    }
    await notifyGuardians({
        tenantId: o.tenantId, studentIds: students, page: 'timetable', module: 'batches',
        eventType: o.change === 'timetable' ? 'batch.timetable_changed.parent' : 'batch.instructor_changed.parent',
        title, message, entityType: 'batch', entityId: o.batchId, createdBy: o.actorId,
    });
}
