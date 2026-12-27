-- 030_activity_modules.sql
-- Category modules shared by every academy type (Sports, Karate, Dance, Music, Creative).
-- Each table is generic and keyed by a "kind", so one module serves several categories:
--   memberships       → Sports memberships, Dance/Music subscriptions
--   teams             → Sports teams, Dance troupes, Music ensembles
--   events            → matches, tournaments, performances, recitals, exhibitions, gradings
--   facilities        → turf/court/studio/room booking
--   assessments       → skill assessments, belt grading, grade exams, practice logs, videos, portfolio
--   inventory_items   → equipment, uniforms, costumes, instruments, material kits (issue & return)

CREATE SCHEMA IF NOT EXISTS activities;
COMMENT ON SCHEMA activities IS 'Category modules: memberships, teams, events, facilities, assessments and inventory';

-- ---------------------------------------------------------------------------
-- Memberships: a student's plan for a period; paused time is added back on resume
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS activities.memberships (
    membership_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenant.organizations(tenant_id) ON DELETE CASCADE,
    student_id UUID NOT NULL REFERENCES academics.students(student_id) ON DELETE CASCADE,
    plan_name VARCHAR(120) NOT NULL CHECK (length(btrim(plan_name)) >= 2),
    amount NUMERIC(12, 2) NOT NULL DEFAULT 0 CHECK (amount >= 0),
    start_date DATE NOT NULL,
    end_date DATE NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'cancelled')),
    paused_on DATE,
    notes TEXT,
    created_by UUID REFERENCES identity_app.users(user_id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CHECK (end_date >= start_date),
    CHECK ((status = 'paused') = (paused_on IS NOT NULL))
);
-- One open membership per student and plan
CREATE UNIQUE INDEX IF NOT EXISTS uq_memberships_open_plan
    ON activities.memberships (tenant_id, student_id, lower(plan_name)) WHERE status <> 'cancelled';
CREATE INDEX IF NOT EXISTS idx_memberships_tenant_end ON activities.memberships (tenant_id, end_date);

-- ---------------------------------------------------------------------------
-- Teams (squads, troupes, ensembles) and their members
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS activities.teams (
    team_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenant.organizations(tenant_id) ON DELETE CASCADE,
    branch_id UUID REFERENCES tenant.branches(branch_id) ON DELETE SET NULL,
    name VARCHAR(120) NOT NULL CHECK (length(btrim(name)) >= 2),
    discipline VARCHAR(80),
    age_group VARCHAR(40),
    coach_user_id UUID REFERENCES identity_app.users(user_id) ON DELETE SET NULL,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_teams_name ON activities.teams (tenant_id, lower(name));

CREATE TABLE IF NOT EXISTS activities.team_members (
    team_id UUID NOT NULL REFERENCES activities.teams(team_id) ON DELETE CASCADE,
    student_id UUID NOT NULL REFERENCES academics.students(student_id) ON DELETE CASCADE,
    position VARCHAR(60),
    jersey_number SMALLINT CHECK (jersey_number BETWEEN 0 AND 999),
    is_captain BOOLEAN NOT NULL DEFAULT FALSE,
    joined_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (team_id, student_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_team_jersey ON activities.team_members (team_id, jersey_number) WHERE jersey_number IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_team_captain ON activities.team_members (team_id) WHERE is_captain;

-- ---------------------------------------------------------------------------
-- Events: matches, tournaments, performances, recitals, exhibitions, gradings
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS activities.events (
    event_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenant.organizations(tenant_id) ON DELETE CASCADE,
    branch_id UUID REFERENCES tenant.branches(branch_id) ON DELETE SET NULL,
    kind VARCHAR(20) NOT NULL CHECK (kind IN ('match', 'tournament', 'performance', 'recital', 'exhibition', 'grading')),
    title VARCHAR(160) NOT NULL CHECK (length(btrim(title)) >= 3),
    discipline VARCHAR(80),
    event_date DATE NOT NULL,
    end_date DATE,
    start_time TIME,
    venue VARCHAR(160),
    team_id UUID REFERENCES activities.teams(team_id) ON DELETE SET NULL,
    opponent VARCHAR(120),
    home_away VARCHAR(10) CHECK (home_away IN ('home', 'away', 'neutral')),
    capacity INT CHECK (capacity IS NULL OR capacity BETWEEN 1 AND 10000),
    entry_fee NUMERIC(12, 2) NOT NULL DEFAULT 0 CHECK (entry_fee >= 0),
    registration_deadline DATE,
    status VARCHAR(20) NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'completed', 'cancelled')),
    our_score VARCHAR(40),
    opponent_score VARCHAR(40),
    result VARCHAR(10) CHECK (result IN ('won', 'lost', 'draw')),
    notes TEXT,
    created_by UUID REFERENCES identity_app.users(user_id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CHECK (end_date IS NULL OR end_date >= event_date),
    CHECK (registration_deadline IS NULL OR registration_deadline <= event_date)
);
CREATE INDEX IF NOT EXISTS idx_events_tenant_kind_date ON activities.events (tenant_id, kind, event_date);

CREATE TABLE IF NOT EXISTS activities.event_participants (
    event_id UUID NOT NULL REFERENCES activities.events(event_id) ON DELETE CASCADE,
    student_id UUID NOT NULL REFERENCES academics.students(student_id) ON DELETE CASCADE,
    entry_category VARCHAR(80),
    result VARCHAR(40),
    registered_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (event_id, student_id)
);

-- ---------------------------------------------------------------------------
-- Facilities and bookings (no two live bookings of a facility may overlap)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS activities.facilities (
    facility_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenant.organizations(tenant_id) ON DELETE CASCADE,
    branch_id UUID REFERENCES tenant.branches(branch_id) ON DELETE SET NULL,
    name VARCHAR(120) NOT NULL CHECK (length(btrim(name)) >= 2),
    facility_type VARCHAR(60) NOT NULL,
    capacity INT NOT NULL DEFAULT 1 CHECK (capacity BETWEEN 1 AND 10000),
    hourly_rate NUMERIC(12, 2) NOT NULL DEFAULT 0 CHECK (hourly_rate >= 0),
    open_time TIME NOT NULL DEFAULT '06:00',
    close_time TIME NOT NULL DEFAULT '22:00',
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CHECK (close_time > open_time)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_facilities_name ON activities.facilities (tenant_id, lower(name));

CREATE TABLE IF NOT EXISTS activities.facility_bookings (
    booking_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenant.organizations(tenant_id) ON DELETE CASCADE,
    facility_id UUID NOT NULL REFERENCES activities.facilities(facility_id) ON DELETE CASCADE,
    booking_date DATE NOT NULL,
    start_time TIME NOT NULL,
    end_time TIME NOT NULL,
    booked_for VARCHAR(120) NOT NULL CHECK (length(btrim(booked_for)) >= 2),
    student_id UUID REFERENCES academics.students(student_id) ON DELETE SET NULL,
    batch_id UUID REFERENCES academics.batches(batch_id) ON DELETE SET NULL,
    purpose VARCHAR(160),
    amount NUMERIC(12, 2) NOT NULL DEFAULT 0 CHECK (amount >= 0),
    status VARCHAR(20) NOT NULL DEFAULT 'booked' CHECK (status IN ('booked', 'cancelled')),
    created_by UUID REFERENCES identity_app.users(user_id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CHECK (end_time > start_time)
);
CREATE INDEX IF NOT EXISTS idx_bookings_facility_date ON activities.facility_bookings (facility_id, booking_date) WHERE status = 'booked';

-- ---------------------------------------------------------------------------
-- Assessments: one record per student evaluation, scored skill by skill (1–10)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS activities.assessments (
    assessment_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenant.organizations(tenant_id) ON DELETE CASCADE,
    student_id UUID NOT NULL REFERENCES academics.students(student_id) ON DELETE CASCADE,
    kind VARCHAR(20) NOT NULL CHECK (kind IN ('skill', 'belt-grading', 'grade-exam', 'practice', 'video', 'portfolio')),
    title VARCHAR(160) NOT NULL CHECK (length(btrim(title)) >= 2),
    assessed_on DATE NOT NULL,
    assessor_user_id UUID REFERENCES identity_app.users(user_id) ON DELETE SET NULL,
    scores JSONB NOT NULL DEFAULT '[]'::jsonb,
    overall_score NUMERIC(4, 1) CHECK (overall_score IS NULL OR overall_score BETWEEN 1 AND 10),
    current_level VARCHAR(60),
    target_level VARCHAR(60),
    result VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (result IN ('pending', 'pass', 'fail', 'reviewed')),
    remarks TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS idx_assessments_tenant_kind ON activities.assessments (tenant_id, kind, assessed_on DESC);
CREATE INDEX IF NOT EXISTS idx_assessments_student ON activities.assessments (student_id, assessed_on DESC);

-- ---------------------------------------------------------------------------
-- Inventory and the items issued to students (available = total − issued)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS activities.inventory_items (
    item_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenant.organizations(tenant_id) ON DELETE CASCADE,
    branch_id UUID REFERENCES tenant.branches(branch_id) ON DELETE SET NULL,
    kind VARCHAR(20) NOT NULL CHECK (kind IN ('equipment', 'uniform', 'costume', 'instrument', 'kit')),
    name VARCHAR(120) NOT NULL CHECK (length(btrim(name)) >= 2),
    category VARCHAR(80),
    size_spec VARCHAR(80),
    total_quantity INT NOT NULL CHECK (total_quantity BETWEEN 0 AND 100000),
    unit_cost NUMERIC(12, 2) NOT NULL DEFAULT 0 CHECK (unit_cost >= 0),
    condition VARCHAR(20) NOT NULL DEFAULT 'good' CHECK (condition IN ('new', 'good', 'fair', 'damaged')),
    notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_inventory_item
    ON activities.inventory_items (tenant_id, kind, lower(name), lower(COALESCE(size_spec, '')));

CREATE TABLE IF NOT EXISTS activities.inventory_issues (
    issue_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenant.organizations(tenant_id) ON DELETE CASCADE,
    item_id UUID NOT NULL REFERENCES activities.inventory_items(item_id) ON DELETE CASCADE,
    student_id UUID NOT NULL REFERENCES academics.students(student_id) ON DELETE CASCADE,
    quantity INT NOT NULL CHECK (quantity BETWEEN 1 AND 1000),
    issued_on DATE NOT NULL DEFAULT CURRENT_DATE,
    due_on DATE,
    returned_on DATE,
    status VARCHAR(20) NOT NULL DEFAULT 'issued' CHECK (status IN ('issued', 'returned', 'lost')),
    notes TEXT,
    created_by UUID REFERENCES identity_app.users(user_id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CHECK (due_on IS NULL OR due_on >= issued_on),
    CHECK (returned_on IS NULL OR returned_on >= issued_on)
);
CREATE INDEX IF NOT EXISTS idx_inventory_issues_item ON activities.inventory_issues (item_id) WHERE status = 'issued';
