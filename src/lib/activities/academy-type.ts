import { query } from '@/lib/db/db';
import type { RequestContext } from '@/lib/api/context';
import { UUID } from '@/lib/api/validate';

/**
 * Academy-type rules for the category modules: a music academy works with recitals, grade exams, practice logs and
 * instrument rental, never with sports teams, dance costumes or karate belt gradings. The pages of other academy types
 * already show "This module isn't part of your academy type"; these checks give their API the same answer (QA BUG-C06).
 * The academy type is read from the academy itself, so an old or edited token cannot widen it.
 */

export type AcademyCategory = 'tuition' | 'sports' | 'dance' | 'music' | 'karate' | 'creative';

/** Same mapping as the web app's mapAcademyTypeToCategory (academy-categories/config.ts). */
export function categoryOf(academyType: string | null | undefined): AcademyCategory {
    const val = (academyType || '').toLowerCase();
    if (!val) return 'tuition';
    if (val.includes('sport') || val.includes('fitness') || val.includes('yoga')) return 'sports';
    if (val.includes('dance')) return 'dance';
    if (val.includes('music')) return 'music';
    if (val.includes('karate') || val.includes('martial') || val.includes('self-defence')) return 'karate';
    if (val.includes('art') || val.includes('craft') || val.includes('creative')) return 'creative';
    return 'tuition';
}

type Area = 'event' | 'assessment' | 'inventory';
export type ActivityModule = 'teams' | 'memberships' | 'facilities' | 'tournaments';

/** Record kinds each academy type works with, per module (mirrors the sidebars in academy-categories/config.ts). */
const KINDS: Record<Area, Record<AcademyCategory, string[]>> = {
    event: {
        sports: ['match', 'tournament'], karate: ['match', 'tournament', 'grading'], dance: ['performance'],
        music: ['recital'], creative: ['exhibition'], tuition: [],
    },
    assessment: {
        sports: ['skill'], karate: ['belt-grading'], dance: ['video', 'grade-exam'],
        music: ['practice', 'grade-exam'], creative: ['portfolio'], tuition: [],
    },
    inventory: {
        sports: ['equipment'], karate: ['uniform'], dance: ['costume'], music: ['instrument'], creative: ['kit'], tuition: [],
    },
};

const MODULES: Record<ActivityModule, AcademyCategory[]> = {
    teams: ['sports', 'karate'],
    memberships: ['sports'],
    facilities: ['sports'],
    tournaments: ['sports', 'karate'],
};

function notInType(): Error {
    return Object.assign(new Error("This module isn't part of your academy type."), { status: 403 });
}

export async function academyCategory(tenantId: string): Promise<AcademyCategory> {
    const [row] = await query<{ academy_type: string | null }>(
        'SELECT academy_type FROM tenant.organizations WHERE tenant_id = $1', [tenantId]);
    return categoryOf(row?.academy_type);
}

/** Refuses a record kind of another academy type. Unknown kinds are left to the database's own "Unknown … type." */
export async function requireKindInAcademy(context: RequestContext, area: Area, kind: unknown) {
    if (typeof kind !== 'string' || !kind) return;
    const known = Object.values(KINDS[area]).some(list => list.includes(kind));
    if (!known) return;
    const category = await academyCategory(context.tenantId);
    if (!KINDS[area][category].includes(kind)) throw notInType();
}

/** Refuses a whole module of another academy type (teams, memberships, facility booking, tournaments). */
export async function requireModuleInAcademy(context: RequestContext, module: ActivityModule) {
    const category = await academyCategory(context.tenantId);
    if (!MODULES[module].includes(category)) throw notInType();
}

const KIND_OF: Record<string, string> = {
    assessment: 'SELECT kind FROM activities.assessments WHERE tenant_id = $1 AND assessment_id = $2',
    event: 'SELECT kind FROM activities.events WHERE tenant_id = $1 AND event_id = $2',
    item: 'SELECT kind FROM activities.inventory_items WHERE tenant_id = $1 AND item_id = $2',
    issue: `SELECT i.kind FROM activities.inventory_issues x JOIN activities.inventory_items i ON i.item_id = x.item_id
            WHERE x.tenant_id = $1 AND x.issue_id = $2`,
};

/** For an edit or delete: refuses a saved record whose kind belongs to another academy type. Unknown ids pass (the 404 comes later). */
export async function requireRecordKindInAcademy(context: RequestContext, entity: 'assessment' | 'event' | 'item' | 'issue', id: unknown) {
    if (typeof id !== 'string' || !UUID.test(id)) return;
    const [row] = await query<{ kind: string }>(KIND_OF[entity], [context.tenantId, id]);
    if (!row) return;
    await requireKindInAcademy(context, entity === 'assessment' || entity === 'event' ? entity : 'inventory', row.kind);
}
