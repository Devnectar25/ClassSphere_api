import { NextRequest } from 'next/server';
import { authorize } from '@/lib/api/context';
import { ok, fail, problem } from '@/lib/api/respond';
import {
    listUserNotifications,
    markAllNotificationsRead,
    markNotificationRead,
    syncScheduledReminders,
} from '@/lib/notifications/service';

/**
 * Centralized Academy Notification Feed API
 * Tenant-isolated and strictly scoped to the signed-in recipient's role and branch.
 */
export async function GET(req: NextRequest) {
    const context = await authorize(req, null);
    if (context instanceof Response) return context;

    try {
        const sp = req.nextUrl.searchParams;
        const page = Math.max(1, Number.parseInt(sp.get('page') || '1', 10) || 1);
        const limit = Math.min(50, Math.max(1, Number.parseInt(sp.get('limit') || '15', 10) || 15));
        const moduleFilter = sp.get('module') || 'all';
        const unreadOnly = sp.get('unreadOnly') === 'true';
        const forceSync = sp.get('sync') === '1';

        await syncScheduledReminders(context.tenantId, forceSync);

        const data = await listUserNotifications({
            tenantId: context.tenantId,
            userId: context.actorId,
            page,
            limit,
            module: moduleFilter,
            unreadOnly,
        });

        return ok(context, data);
    } catch (err) {
        return fail(err, context, req);
    }
}

export async function PATCH(req: NextRequest) {
    const context = await authorize(req, null);
    if (context instanceof Response) return context;

    try {
        const body = await req.json();
        const action = String(body?.action || '');

        if (action === 'mark_read') {
            const notificationId = String(body?.notificationId || '');
            if (!notificationId) {
                return problem(context, req, 400, 'Validation Error', 'notificationId is required.');
            }
            const res = await markNotificationRead(context.tenantId, context.actorId, notificationId);
            return ok(context, { success: true, ...res });
        }

        if (action === 'mark_all_read') {
            // A page bell sends its modules, so only that page's notifications are marked read
            const modules = Array.isArray(body?.modules) ? body.modules.map(String).filter((m: string) => /^[a-z_]{2,40}$/.test(m)) : [];
            const res = await markAllNotificationsRead(context.tenantId, context.actorId, modules);
            return ok(context, { success: true, ...res });
        }

        return problem(context, req, 400, 'Validation Error', 'Invalid action. Use mark_read or mark_all_read.');
    } catch (err) {
        return fail(err, context, req);
    }
}
