import type { NextRequest } from 'next/server';
import type { RequestContext } from '@/lib/api/context';
import { problem } from '@/lib/api/respond';

/**
 * Pages the web app hides from a role although the role holds the read permission, because the role does not do that
 * page's work (ClassSphere_UI/src/lib/route-permissions.ts, ROLE_HIDDEN_ROUTES): Finance does not grade, answer parent
 * requests, record achievements or issue ID cards; instructors do not issue ID cards; the front desk does not grade.
 * Their read APIs refuse those roles too, so a hidden page cannot be read through the API either (QA BUG-C18).
 * Keep both lists in step. 'advisory' covers both halves of Parent Requests (advisory bookings and absence requests).
 */
export type HiddenPage = 'tests' | 'assessments' | 'advisory' | 'achievements' | 'id-cards';

const HIDDEN: Record<string, HiddenPage[]> = {
    Finance: ['tests', 'assessments', 'advisory', 'achievements', 'id-cards'],
    Instructor: ['id-cards'],
    Staff: ['tests', 'assessments'],
};

/** A 403 response when the page is hidden from the caller's role; null otherwise. Platform operators are never refused. */
export function refuseHiddenPage(context: RequestContext, req: NextRequest, page: HiddenPage): Response | null {
    if (context.isPlatformAdmin) return null;
    if (!(HIDDEN[context.actorRole] ?? []).includes(page)) return null;
    return problem(context, req, 403, 'Forbidden', `Your role (${context.actorRole}) does not have access to this page.`);
}
