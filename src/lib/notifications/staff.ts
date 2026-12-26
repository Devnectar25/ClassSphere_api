import type { RequestContext } from '@/lib/api/context';
import { emitNotification, type NotificationModule, type NotificationPriority } from '@/lib/notifications/service';

/**
 * A notification for academy staff about something that just succeeded on a page (call it only after the write
 * succeeded). Recipients follow the usual rules (role, branch, assigned batches; tenant-isolated). The link opens the
 * module's page on the record (?focus=<id>), and the module puts it in that page's bell.
 */
export async function notifyStaff(context: RequestContext, n: {
    module: NotificationModule; eventType: string; title: string; message: string; page: string;
    entityType?: string; entityId?: string | null; branchId?: string | null; batchId?: string | null; courseId?: string | null;
    priority?: NotificationPriority; metadata?: Record<string, unknown>; dedupeKey?: string;
}) {
    const { page, ...rest } = n;
    const link = n.entityId ? `${page}${page.includes('?') ? '&' : '?'}focus=${encodeURIComponent(n.entityId)}` : page;
    return emitNotification({ ...rest, tenantId: context.tenantId, createdBy: context.actorId, link });
}
