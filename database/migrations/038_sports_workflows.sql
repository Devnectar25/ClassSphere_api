-- 038: sports workflows (additive; existing rows keep their meaning).
--   memberships       payment status of the current period (NULL = recorded before this migration, i.e. unknown)
--   events            a match can be a fixture of a tournament; a completed tournament names its winner
--   inventory_issues  items can also be issued to staff (coaches), and come back damaged

ALTER TABLE activities.memberships ADD COLUMN IF NOT EXISTS payment_status VARCHAR(10);
ALTER TABLE activities.memberships ADD COLUMN IF NOT EXISTS paid_on DATE;
ALTER TABLE activities.memberships DROP CONSTRAINT IF EXISTS memberships_payment_check;
ALTER TABLE activities.memberships ADD CONSTRAINT memberships_payment_check
    CHECK ((payment_status IS NULL OR payment_status IN ('unpaid', 'paid')) AND (paid_on IS NULL OR payment_status = 'paid'));

ALTER TABLE activities.events ADD COLUMN IF NOT EXISTS tournament_id UUID REFERENCES activities.events(event_id) ON DELETE SET NULL;
ALTER TABLE activities.events ADD COLUMN IF NOT EXISTS winner VARCHAR(120);
CREATE INDEX IF NOT EXISTS idx_events_tournament ON activities.events (tournament_id) WHERE tournament_id IS NOT NULL;

ALTER TABLE activities.inventory_issues ALTER COLUMN student_id DROP NOT NULL;
ALTER TABLE activities.inventory_issues ADD COLUMN IF NOT EXISTS staff_user_id UUID REFERENCES identity_app.users(user_id) ON DELETE CASCADE;
ALTER TABLE activities.inventory_issues DROP CONSTRAINT IF EXISTS inventory_issues_holder_check;
ALTER TABLE activities.inventory_issues ADD CONSTRAINT inventory_issues_holder_check CHECK (num_nonnulls(student_id, staff_user_id) = 1);
ALTER TABLE activities.inventory_issues DROP CONSTRAINT IF EXISTS inventory_issues_status_check;
ALTER TABLE activities.inventory_issues ADD CONSTRAINT inventory_issues_status_check CHECK (status IN ('issued', 'returned', 'lost', 'damaged'));

-- Past matches keep the name of a team that is deleted later
ALTER TABLE activities.events ADD COLUMN IF NOT EXISTS team_name VARCHAR(120);

-- Names are unique within a branch (or among the academy-wide records), so two branches may both have a "U-16 XI"
DROP INDEX IF EXISTS activities.uq_teams_name;
CREATE UNIQUE INDEX IF NOT EXISTS uq_teams_branch_name
    ON activities.teams (tenant_id, COALESCE(branch_id, '00000000-0000-0000-0000-000000000000'::uuid), lower(name));
DROP INDEX IF EXISTS activities.uq_facilities_name;
CREATE UNIQUE INDEX IF NOT EXISTS uq_facilities_branch_name
    ON activities.facilities (tenant_id, COALESCE(branch_id, '00000000-0000-0000-0000-000000000000'::uuid), lower(name));
DROP INDEX IF EXISTS activities.uq_inventory_item;
CREATE UNIQUE INDEX IF NOT EXISTS uq_inventory_branch_item
    ON activities.inventory_items (tenant_id, COALESCE(branch_id, '00000000-0000-0000-0000-000000000000'::uuid), kind, lower(name), lower(COALESCE(size_spec, '')));
