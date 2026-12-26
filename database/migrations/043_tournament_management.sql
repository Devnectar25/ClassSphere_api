-- Migration 043: Tournament Management module.
-- A tournament stays an activities.events row (kind 'tournament'); its matches are events (kind 'match') with tournament_id.
-- Entries are activities.event_participants rows of the tournament; match players are event_participants rows of the match.
-- Additive only (new nullable columns, one link table, indexes): existing events, matches, entries and expenses keep working.
-- Safe to run more than once.

-- Tournament details
ALTER TABLE activities.events ADD COLUMN IF NOT EXISTS code VARCHAR(30);
ALTER TABLE activities.events ADD COLUMN IF NOT EXISTS tournament_type VARCHAR(12);
ALTER TABLE activities.events ADD COLUMN IF NOT EXISTS age_group VARCHAR(40);
ALTER TABLE activities.events ADD COLUMN IF NOT EXISTS skill_level VARCHAR(60);
ALTER TABLE activities.events ADD COLUMN IF NOT EXISTS registration_start DATE;
ALTER TABLE activities.events ADD COLUMN IF NOT EXISTS description TEXT;
ALTER TABLE activities.events ADD COLUMN IF NOT EXISTS is_draft BOOLEAN NOT NULL DEFAULT FALSE;

-- Match details (tournament fixtures)
ALTER TABLE activities.events ADD COLUMN IF NOT EXISTS match_type VARCHAR(20);
ALTER TABLE activities.events ADD COLUMN IF NOT EXISTS end_time TIME;
ALTER TABLE activities.events ADD COLUMN IF NOT EXISTS facility_id UUID REFERENCES activities.facilities(facility_id) ON DELETE SET NULL;
ALTER TABLE activities.events ADD COLUMN IF NOT EXISTS booking_id UUID REFERENCES activities.facility_bookings(booking_id) ON DELETE SET NULL;
ALTER TABLE activities.events ADD COLUMN IF NOT EXISTS team_b_id UUID REFERENCES activities.teams(team_id) ON DELETE SET NULL;
ALTER TABLE activities.events ADD COLUMN IF NOT EXISTS winner_side VARCHAR(5);
ALTER TABLE activities.events ADD COLUMN IF NOT EXISTS winner_student_id UUID REFERENCES academics.students(student_id) ON DELETE SET NULL;
ALTER TABLE activities.events ADD COLUMN IF NOT EXISTS result_status VARCHAR(12);
ALTER TABLE activities.events ADD COLUMN IF NOT EXISTS next_match_id UUID REFERENCES activities.events(event_id) ON DELETE SET NULL;
ALTER TABLE activities.events ADD COLUMN IF NOT EXISTS next_slot VARCHAR(1);

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'events_tournament_type_check') THEN
        ALTER TABLE activities.events ADD CONSTRAINT events_tournament_type_check CHECK (tournament_type IS NULL OR tournament_type IN ('individual', 'team'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'events_match_type_check') THEN
        ALTER TABLE activities.events ADD CONSTRAINT events_match_type_check CHECK (match_type IS NULL OR match_type IN ('league', 'quarter_final', 'semi_final', 'final', 'friendly', 'round'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'events_winner_side_check') THEN
        ALTER TABLE activities.events ADD CONSTRAINT events_winner_side_check CHECK (winner_side IS NULL OR winner_side IN ('a', 'b', 'draw'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'events_result_status_check') THEN
        ALTER TABLE activities.events ADD CONSTRAINT events_result_status_check CHECK (result_status IS NULL OR result_status IN ('draft', 'confirmed'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'events_next_slot_check') THEN
        ALTER TABLE activities.events ADD CONSTRAINT events_next_slot_check CHECK (next_slot IS NULL OR next_slot IN ('a', 'b'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'events_end_time_check') THEN
        ALTER TABLE activities.events ADD CONSTRAINT events_end_time_check CHECK (end_time IS NULL OR start_time IS NULL OR end_time > start_time);
    END IF;
END $$;

-- One tournament code per academy
CREATE UNIQUE INDEX IF NOT EXISTS uq_events_tournament_code ON activities.events (tenant_id, lower(code)) WHERE code IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_events_facility_date ON activities.events (facility_id, event_date) WHERE facility_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_events_next_match ON activities.events (next_match_id) WHERE next_match_id IS NOT NULL;

-- Entries (on a tournament) and players (on a match)
ALTER TABLE activities.event_participants ADD COLUMN IF NOT EXISTS entry_status VARCHAR(12) NOT NULL DEFAULT 'approved';
ALTER TABLE activities.event_participants ADD COLUMN IF NOT EXISTS entry_no INT;
ALTER TABLE activities.event_participants ADD COLUMN IF NOT EXISTS team_id UUID REFERENCES activities.teams(team_id) ON DELETE SET NULL;
ALTER TABLE activities.event_participants ADD COLUMN IF NOT EXISTS side VARCHAR(1);
ALTER TABLE activities.event_participants ADD COLUMN IF NOT EXISTS participation_status VARCHAR(12) NOT NULL DEFAULT 'registered';
ALTER TABLE activities.event_participants ADD COLUMN IF NOT EXISTS reviewed_by UUID REFERENCES identity_app.users(user_id) ON DELETE SET NULL;
ALTER TABLE activities.event_participants ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;
ALTER TABLE activities.event_participants ADD COLUMN IF NOT EXISTS review_note VARCHAR(200);

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'event_participants_entry_status_check') THEN
        ALTER TABLE activities.event_participants ADD CONSTRAINT event_participants_entry_status_check CHECK (entry_status IN ('pending', 'approved', 'rejected', 'cancelled'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'event_participants_side_check') THEN
        ALTER TABLE activities.event_participants ADD CONSTRAINT event_participants_side_check CHECK (side IS NULL OR side IN ('a', 'b'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'event_participants_participation_check') THEN
        ALTER TABLE activities.event_participants ADD CONSTRAINT event_participants_participation_check CHECK (participation_status IN ('registered', 'played', 'absent', 'withdrawn'));
    END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS uq_event_participants_entry_no ON activities.event_participants (event_id, entry_no) WHERE entry_no IS NOT NULL;

-- Teams taking part in a team tournament (existing academy teams)
CREATE TABLE IF NOT EXISTS activities.tournament_teams (
    tournament_id UUID NOT NULL REFERENCES activities.events(event_id) ON DELETE CASCADE,
    team_id UUID NOT NULL REFERENCES activities.teams(team_id) ON DELETE CASCADE,
    tenant_id UUID NOT NULL REFERENCES tenant.organizations(tenant_id) ON DELETE CASCADE,
    registered_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tournament_id, team_id)
);
CREATE INDEX IF NOT EXISTS idx_tournament_teams_team ON activities.tournament_teams (team_id);

-- Tournament expenses
ALTER TABLE billing.expenses ADD COLUMN IF NOT EXISTS event_id UUID REFERENCES activities.events(event_id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_expenses_event ON billing.expenses (event_id) WHERE event_id IS NOT NULL;
