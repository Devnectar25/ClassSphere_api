-- 013_activity_functions.sql
-- Stored functions for the category modules in 030_activity_modules.sql.
-- Payloads are JSONB with camelCase keys (as sent by the API); results use snake_case keys
-- (camelized by callFn). Business-rule errors raise SQLSTATE 22023 (→ 400), missing rows
-- P0002 (→ 404) and duplicates 23505 (→ 409).

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION activities.ensure(p_ok BOOLEAN, p_message TEXT) RETURNS VOID
LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
    IF p_ok IS NOT TRUE THEN
        RAISE EXCEPTION '%', p_message USING ERRCODE = '22023';
    END IF;
END;
$$;

-- Trimmed text of a payload field; NULL when missing or blank
CREATE OR REPLACE FUNCTION activities.txt(p JSONB, p_key TEXT) RETURNS TEXT
LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
    IF jsonb_typeof(p -> p_key) IN ('object', 'array') THEN
        RAISE EXCEPTION '% must be text.', p_key USING ERRCODE = '22023';
    END IF;
    RETURN NULLIF(btrim(p ->> p_key), '');
END;
$$;

-- Number of a payload field; NULL when missing or blank, a 400 when not a number
CREATE OR REPLACE FUNCTION activities.num(p JSONB, p_key TEXT) RETURNS NUMERIC
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE v TEXT := NULLIF(btrim(p ->> p_key), '');
BEGIN
    IF v IS NULL THEN RETURN NULL; END IF;
    IF v !~ '^-?[0-9]+(\.[0-9]+)?$' THEN
        RAISE EXCEPTION '% must be a number.', p_key USING ERRCODE = '22023';
    END IF;
    RETURN v::NUMERIC;
END;
$$;

-- Date of a payload field; NULL when missing, a 400 when not YYYY-MM-DD
CREATE OR REPLACE FUNCTION activities.dt(p JSONB, p_key TEXT) RETURNS DATE
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE v TEXT := NULLIF(btrim(p ->> p_key), '');
BEGIN
    IF v IS NULL THEN RETURN NULL; END IF;
    IF v !~ '^\d{4}-\d{2}-\d{2}$' THEN
        RAISE EXCEPTION '% must be a date (YYYY-MM-DD).', p_key USING ERRCODE = '22023';
    END IF;
    -- A real calendar date: 2026-13-45 or 2027-02-30 get a friendly 400, not a raw database error (QA S-004)
    BEGIN
        IF to_char(v::DATE, 'YYYY-MM-DD') <> v THEN
            RAISE EXCEPTION '% is not a valid date.', p_key USING ERRCODE = '22023';
        END IF;
    EXCEPTION WHEN datetime_field_overflow OR invalid_datetime_format THEN
        RAISE EXCEPTION '% is not a valid date.', p_key USING ERRCODE = '22023';
    END;
    RETURN v::DATE;
END;
$$;

-- Money amount of a payload field: NULL when missing, otherwise 0–99,999,999 with at most 2 decimals (QA S-010)
CREATE OR REPLACE FUNCTION activities.money(p JSONB, p_key TEXT, p_label TEXT) RETURNS NUMERIC
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE v NUMERIC := activities.num(p, p_key);
BEGIN
    IF v IS NULL THEN RETURN NULL; END IF;
    IF v < 0 OR v > 99999999 THEN RAISE EXCEPTION '% must be between 0 and 99,999,999.', p_label USING ERRCODE = '22023'; END IF;
    IF v <> round(v, 2) THEN RAISE EXCEPTION '% can have at most 2 decimal places.', p_label USING ERRCODE = '22023'; END IF;
    RETURN v;
END;
$$;

-- Time of a payload field; NULL when missing, a 400 when not HH:MM
CREATE OR REPLACE FUNCTION activities.tm(p JSONB, p_key TEXT) RETURNS TIME
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE v TEXT := NULLIF(btrim(p ->> p_key), '');
BEGIN
    IF v IS NULL THEN RETURN NULL; END IF;
    IF v !~ '^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$' THEN
        RAISE EXCEPTION '% must be a time (HH:MM).', p_key USING ERRCODE = '22023';
    END IF;
    RETURN v::TIME;
END;
$$;

CREATE OR REPLACE FUNCTION activities.uid(p JSONB, p_key TEXT) RETURNS UUID
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE v TEXT := NULLIF(btrim(p ->> p_key), '');
BEGIN
    IF v IS NULL THEN RETURN NULL; END IF;
    IF v !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        RAISE EXCEPTION '% is not a valid id.', p_key USING ERRCODE = '22023';
    END IF;
    RETURN v::UUID;
END;
$$;

CREATE OR REPLACE FUNCTION activities.flag(p JSONB, p_key TEXT) RETURNS BOOLEAN
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE v TEXT := lower(NULLIF(btrim(p ->> p_key), ''));
BEGIN
    IF v IS NOT NULL AND v NOT IN ('true', 'false') THEN
        RAISE EXCEPTION '% must be true or false.', p_key USING ERRCODE = '22023';
    END IF;
    RETURN v::boolean;
END;
$$;

-- A student belongs to a branch by home branch, or by an enrollment in one of its batches (the rule of requireStudentInScope in the API)
CREATE OR REPLACE FUNCTION activities.student_in_branch(p_student_id UUID, p_home_branch UUID, p_branch_id UUID) RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = academics, public AS $$
    SELECT p_branch_id IS NULL OR p_home_branch IS NULL OR p_home_branch = p_branch_id OR EXISTS (
        SELECT 1 FROM academics.enrollments e JOIN academics.batches b ON b.batch_id = e.batch_id
        WHERE e.student_id = p_student_id AND b.branch_id = p_branch_id);
$$;

-- Two records are seen together when they are in the same branch or one is academy-wide; only then must their names differ
CREATE OR REPLACE FUNCTION activities.same_place(a UUID, b UUID) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE AS $$ SELECT a IS NULL OR b IS NULL OR a = b; $$;

-- A student of this academy who may still take part (not withdrawn); returns the display name
CREATE OR REPLACE FUNCTION activities.active_student(p_tenant_id UUID, p_student_id UUID) RETURNS TEXT
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = academics, public AS $$
DECLARE v_name TEXT; v_status TEXT;
BEGIN
    SELECT first_name || ' ' || last_name, status INTO v_name, v_status
    FROM academics.students WHERE tenant_id = p_tenant_id AND student_id = p_student_id;
    IF v_name IS NULL THEN
        RAISE EXCEPTION 'Student not found in this academy.' USING ERRCODE = 'P0002';
    END IF;
    IF v_status IN ('withdrawn', 'completed') THEN
        RAISE EXCEPTION '% is % and cannot be added.', v_name, v_status USING ERRCODE = '22023';
    END IF;
    RETURN v_name;
END;
$$;

CREATE OR REPLACE FUNCTION activities.check_branch(p_tenant_id UUID, p_branch_id UUID) RETURNS VOID
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = tenant, public AS $$
BEGIN
    IF p_branch_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM tenant.branches WHERE tenant_id = p_tenant_id AND branch_id = p_branch_id) THEN
        RAISE EXCEPTION 'Branch not found in this academy.' USING ERRCODE = 'P0002';
    END IF;
END;
$$;

CREATE OR REPLACE FUNCTION activities.local_now(p_tenant_id UUID) RETURNS TIMESTAMP
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = tenant, public AS $$
    SELECT now() AT TIME ZONE COALESCE((SELECT NULLIF(timezone, '') FROM tenant.organizations WHERE tenant_id = p_tenant_id), 'Asia/Kolkata');
$$;

-- The academy's own "today" (its timezone, default Asia/Kolkata). Use this instead of CURRENT_DATE, which is the
-- database server's UTC date and is a day behind in India between 00:00 and 05:30 (QA S-002).
CREATE OR REPLACE FUNCTION activities.today(p_tenant_id UUID) RETURNS DATE
LANGUAGE sql STABLE AS $$
    SELECT activities.local_now(p_tenant_id)::date;
$$;

CREATE OR REPLACE FUNCTION activities.log(p_tenant_id UUID, p_actor_id UUID, p_action TEXT, p_entity TEXT, p_entity_id UUID, p_details JSONB)
RETURNS VOID LANGUAGE sql SECURITY DEFINER SET search_path = audit, public AS $$
    INSERT INTO audit.compliance_logs (tenant_id, actor_id, action, entity_type, entity_id, correlation_id, details)
    VALUES (p_tenant_id, p_actor_id, p_action, p_entity, p_entity_id::text, gen_random_uuid()::text, p_details);
$$;

-- ===========================================================================
-- MEMBERSHIPS
-- ===========================================================================
CREATE OR REPLACE FUNCTION activities.fn_membership_list(p_tenant_id UUID, p_branch_id UUID) RETURNS JSONB
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = activities, academics, public AS $$
    SELECT COALESCE(jsonb_agg(to_jsonb(r) ORDER BY r.end_date, r.student_name), '[]'::jsonb)
    FROM (
        SELECT m.membership_id, m.student_id, s.first_name || ' ' || s.last_name AS student_name, s.enrollment_number,
               s.branch_id, m.plan_name, m.amount, m.start_date, m.end_date, m.status, m.paused_on, m.notes,
               m.payment_status, m.paid_on, m.payment_method, m.payment_reference, s.status AS student_status,
               CASE
                   WHEN m.status = 'cancelled' THEN 'cancelled'
                   WHEN m.status = 'paused' THEN 'paused'
                   WHEN m.end_date < activities.today(p_tenant_id) THEN 'expired'
                   WHEN m.start_date > activities.today(p_tenant_id) THEN 'upcoming'
                   WHEN m.end_date <= activities.today(p_tenant_id) + 7 THEN 'expiring'
                   ELSE 'active'
               END AS state,
               (m.end_date - activities.today(p_tenant_id)) AS days_left
        FROM activities.memberships m
        JOIN academics.students s ON s.student_id = m.student_id
        WHERE m.tenant_id = p_tenant_id AND activities.student_in_branch(s.student_id, s.branch_id, p_branch_id)
    ) r;
$$;

-- How a paid membership was paid (migration 040). Returns the method and reference to store, both null when unpaid.
CREATE OR REPLACE FUNCTION activities.membership_payment(p JSONB, p_paid BOOLEAN, p_method TEXT, p_reference TEXT) RETURNS TEXT[]
LANGUAGE plpgsql AS $$
DECLARE
    v_method TEXT := CASE WHEN p ? 'paymentMethod' THEN activities.txt(p, 'paymentMethod') ELSE p_method END;
    v_reference TEXT := CASE WHEN p ? 'paymentReference' THEN activities.txt(p, 'paymentReference') ELSE p_reference END;
BEGIN
    IF NOT p_paid THEN
        RETURN ARRAY[NULL, NULL];
    END IF;
    PERFORM activities.ensure(v_method IS NULL OR v_method IN ('cash', 'upi', 'card', 'bank_transfer', 'cheque', 'online'),
        'Payment method must be cash, UPI, card, bank transfer, cheque or online.');
    PERFORM activities.ensure(length(COALESCE(v_reference, '')) <= 100, 'Payment reference must be at most 100 characters.');
    PERFORM activities.ensure(v_method IS DISTINCT FROM 'online' OR v_reference IS NOT NULL, 'An online payment needs its transaction ID.');
    RETURN ARRAY[v_method, CASE WHEN v_method IS NULL OR v_method = 'cash' THEN NULL ELSE v_reference END];
END;
$$;

CREATE OR REPLACE FUNCTION activities.fn_membership_create(p_tenant_id UUID, p_actor_id UUID, p JSONB) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = activities, academics, public AS $$
DECLARE
    v_student UUID := activities.uid(p, 'studentId');
    v_plan TEXT := activities.txt(p, 'planName');
    v_amount NUMERIC := COALESCE(activities.money(p, 'amount', 'Amount'), 0);
    v_start DATE := COALESCE(activities.dt(p, 'startDate'), activities.today(p_tenant_id));
    v_months NUMERIC := activities.num(p, 'durationMonths');
    v_end DATE := activities.dt(p, 'endDate');
    v_paid BOOLEAN := activities.txt(p, 'paymentStatus') IS NOT DISTINCT FROM 'paid';
    v_pay TEXT[];
    v_name TEXT;
    v_id UUID;
BEGIN
    PERFORM activities.ensure(v_student IS NOT NULL, 'Select a member.');
    PERFORM activities.ensure(COALESCE(activities.txt(p, 'paymentStatus'), 'unpaid') IN ('paid', 'unpaid'), 'Payment status must be paid or unpaid.');
    PERFORM activities.ensure(length(COALESCE(activities.txt(p, 'notes'), '')) <= 500, 'Notes must be at most 500 characters.');
    v_name := activities.active_student(p_tenant_id, v_student);
    PERFORM activities.ensure(v_plan IS NOT NULL AND length(v_plan) BETWEEN 2 AND 120, 'Plan name must be 2–120 characters.');
    PERFORM activities.ensure(v_amount BETWEEN 0 AND 10000000, 'Amount must be between 0 and 1,00,00,000.');
    PERFORM activities.ensure(v_start >= activities.today(p_tenant_id) - 365, 'Start date cannot be more than a year in the past.');
    PERFORM activities.ensure(v_start <= activities.today(p_tenant_id) + 365, 'Start date cannot be more than a year ahead.');
    IF v_end IS NULL THEN
        PERFORM activities.ensure(v_months IS NOT NULL, 'Choose a duration or an end date.');
        PERFORM activities.ensure(v_months = trunc(v_months) AND v_months BETWEEN 1 AND 36, 'Duration must be 1–36 whole months.');
        v_end := (v_start + make_interval(months => v_months::int) - INTERVAL '1 day')::date;
    END IF;
    PERFORM activities.ensure(v_end >= v_start, 'End date must be on or after the start date.');
    PERFORM activities.ensure(v_end <= v_start + 365 * 3, 'A membership cannot be longer than 3 years.');
    v_pay := activities.membership_payment(p, v_paid, NULL, NULL);

    IF EXISTS (SELECT 1 FROM activities.memberships WHERE tenant_id = p_tenant_id AND student_id = v_student
               AND lower(plan_name) = lower(v_plan) AND status <> 'cancelled') THEN
        RAISE EXCEPTION '% already has an open "%" membership. Renew it instead.', v_name, v_plan USING ERRCODE = '23505';
    END IF;

    INSERT INTO activities.memberships (tenant_id, student_id, plan_name, amount, start_date, end_date, notes, created_by, payment_status, paid_on, payment_method, payment_reference)
    VALUES (p_tenant_id, v_student, v_plan, v_amount, v_start, v_end, activities.txt(p, 'notes'), p_actor_id,
            CASE WHEN v_paid THEN 'paid' ELSE 'unpaid' END, CASE WHEN v_paid THEN activities.today(p_tenant_id) END, v_pay[1], v_pay[2])
    RETURNING membership_id INTO v_id;
    PERFORM activities.log(p_tenant_id, p_actor_id, 'membership.created', 'membership', v_id, jsonb_build_object('student', v_name, 'plan', v_plan, 'endDate', v_end));
    RETURN jsonb_build_object('membership_id', v_id, 'end_date', v_end);
END;
$$;

DROP FUNCTION IF EXISTS activities.fn_membership_action(UUID, UUID, UUID, TEXT, INT);
CREATE OR REPLACE FUNCTION activities.fn_membership_action(p_tenant_id UUID, p_actor_id UUID, p_membership_id UUID, p_action TEXT, p_months INT, p_amount NUMERIC DEFAULT NULL)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = activities, public AS $$
DECLARE
    m activities.memberships%ROWTYPE;
    v_before JSONB;
BEGIN
    SELECT * INTO m FROM activities.memberships WHERE tenant_id = p_tenant_id AND membership_id = p_membership_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Membership not found.' USING ERRCODE = 'P0002';
    END IF;
    PERFORM activities.ensure(m.status <> 'cancelled', 'This membership is cancelled.');
    v_before := jsonb_build_object('startDate', m.start_date, 'endDate', m.end_date, 'amount', m.amount, 'payment', m.payment_status);
    IF p_action IN ('renew', 'resume') THEN
        PERFORM activities.active_student(p_tenant_id, m.student_id);
    END IF;

    IF p_action = 'renew' THEN
        PERFORM activities.ensure(p_amount IS NULL OR (p_amount BETWEEN 0 AND 10000000 AND p_amount = round(p_amount, 2)), 'Amount must be between 0 and 1,00,00,000 with at most 2 decimals.');
        PERFORM activities.ensure(p_months BETWEEN 1 AND 36, 'Renewal must be 1–36 months.');
        PERFORM activities.ensure(m.status <> 'paused', 'Resume this membership before renewing it.');
        -- An expired membership restarts today; a running one is extended from its end date
        IF m.end_date < activities.today(p_tenant_id) THEN
            m.start_date := activities.today(p_tenant_id);
            m.end_date := (activities.today(p_tenant_id) + make_interval(months => p_months) - INTERVAL '1 day')::date;
        ELSE
            -- Counted from the day after the end date, so a plan ending on the last day of a month keeps doing so
            m.end_date := ((m.end_date + 1) + make_interval(months => p_months) - INTERVAL '1 day')::date;
        END IF;
        PERFORM activities.ensure(m.end_date <= activities.today(p_tenant_id) + 365 * 3, 'A membership cannot run more than 3 years ahead.');
        -- The renewed period still has to be paid
        UPDATE activities.memberships SET start_date = m.start_date, end_date = m.end_date, amount = COALESCE(p_amount, amount), payment_status = 'unpaid', paid_on = NULL, payment_method = NULL, payment_reference = NULL,
               notes = CASE WHEN m.payment_status = 'unpaid' AND m.amount > 0
                            THEN right(concat_ws(E'\n', m.notes, format('Unpaid at renewal: %s for %s to %s.', trim_scale(m.amount), v_before ->> 'startDate', v_before ->> 'endDate')), 500) ELSE m.notes END,
               updated_at = clock_timestamp()
        WHERE membership_id = m.membership_id;
    ELSIF p_action = 'pause' THEN
        PERFORM activities.ensure(m.status = 'active', 'Only an active membership can be paused.');
        PERFORM activities.ensure(m.end_date >= activities.today(p_tenant_id), 'This membership has expired. Renew it instead.');
        PERFORM activities.ensure(m.start_date <= activities.today(p_tenant_id), 'This membership has not started yet.');
        UPDATE activities.memberships SET status = 'paused', paused_on = activities.today(p_tenant_id), updated_at = clock_timestamp()
        WHERE membership_id = m.membership_id;
    ELSIF p_action = 'resume' THEN
        PERFORM activities.ensure(m.status = 'paused', 'This membership is not paused.');
        -- The paused days are added back to the end date
        m.end_date := m.end_date + (activities.today(p_tenant_id) - m.paused_on);
        UPDATE activities.memberships SET status = 'active', paused_on = NULL, end_date = m.end_date, updated_at = clock_timestamp()
        WHERE membership_id = m.membership_id;
    ELSIF p_action = 'cancel' THEN
        UPDATE activities.memberships SET status = 'cancelled', paused_on = NULL, updated_at = clock_timestamp()
        WHERE membership_id = m.membership_id;
    ELSE
        RAISE EXCEPTION 'Unknown action "%".', p_action USING ERRCODE = '22023';
    END IF;

    PERFORM activities.log(p_tenant_id, p_actor_id, 'membership.' || p_action, 'membership', m.membership_id, jsonb_build_object('months', p_months, 'before', v_before));
    RETURN (SELECT to_jsonb(x) FROM activities.memberships x WHERE x.membership_id = m.membership_id);
END;
$$;

-- Edits plan name, amount, notes and payment status; dates only change by renewing, pausing and resuming. Fields left out keep their values.
CREATE OR REPLACE FUNCTION activities.fn_membership_update(p_tenant_id UUID, p_actor_id UUID, p_membership_id UUID, p JSONB) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = activities, public AS $$
DECLARE
    m activities.memberships%ROWTYPE;
    v_payment TEXT := activities.txt(p, 'paymentStatus');
    v_plan TEXT := activities.txt(p, 'planName');
    v_amount NUMERIC := COALESCE(activities.money(p, 'amount', 'Amount'), 0);
    v_pay TEXT[];
BEGIN
    SELECT * INTO m FROM activities.memberships WHERE tenant_id = p_tenant_id AND membership_id = p_membership_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Membership not found.' USING ERRCODE = 'P0002';
    END IF;
    PERFORM activities.ensure(m.status <> 'cancelled', 'This membership is cancelled.');
    -- Checked before they are put in the row, whose columns are shorter than what may be sent
    PERFORM activities.ensure(NOT p ? 'planName' OR (v_plan IS NOT NULL AND length(v_plan) BETWEEN 2 AND 120), 'Plan name must be 2–120 characters.');
    PERFORM activities.ensure(NOT p ? 'amount' OR v_amount BETWEEN 0 AND 10000000, 'Amount must be between 0 and 1,00,00,000.');
    IF p ? 'planName' THEN m.plan_name := v_plan; END IF;
    IF p ? 'amount' THEN m.amount := v_amount; END IF;
    IF p ? 'notes' THEN m.notes := activities.txt(p, 'notes'); END IF;
    PERFORM activities.ensure(length(COALESCE(m.notes, '')) <= 500, 'Notes must be at most 500 characters.');
    IF p ? 'paymentStatus' THEN
        PERFORM activities.ensure(COALESCE(v_payment, '') IN ('paid', 'unpaid'), 'Payment status must be paid or unpaid.');
        IF v_payment = 'unpaid' THEN m.paid_on := NULL;
        ELSIF m.payment_status IS DISTINCT FROM 'paid' THEN m.paid_on := activities.today(p_tenant_id);
        END IF;
        m.payment_status := v_payment;
    END IF;
    v_pay := activities.membership_payment(p, m.payment_status = 'paid', m.payment_method, m.payment_reference);
    m.payment_method := v_pay[1];
    m.payment_reference := v_pay[2];
    IF EXISTS (SELECT 1 FROM activities.memberships WHERE tenant_id = p_tenant_id AND student_id = m.student_id AND membership_id <> m.membership_id
               AND lower(plan_name) = lower(m.plan_name) AND status <> 'cancelled') THEN
        RAISE EXCEPTION 'This student already has an open "%" membership.', m.plan_name USING ERRCODE = '23505';
    END IF;
    UPDATE activities.memberships SET plan_name = m.plan_name, amount = m.amount, notes = m.notes, payment_status = m.payment_status, paid_on = m.paid_on,
           payment_method = m.payment_method, payment_reference = m.payment_reference,
           updated_at = clock_timestamp() WHERE membership_id = m.membership_id;
    PERFORM activities.log(p_tenant_id, p_actor_id, 'membership.updated', 'membership', m.membership_id,
        jsonb_build_object('plan', m.plan_name, 'amount', m.amount, 'payment', m.payment_status, 'method', m.payment_method));
    RETURN jsonb_build_object('membership_id', m.membership_id, 'payment_status', m.payment_status, 'paid_on', m.paid_on,
        'payment_method', m.payment_method, 'payment_reference', m.payment_reference);
END;
$$;

-- ===========================================================================
-- TEAMS
-- ===========================================================================
CREATE OR REPLACE FUNCTION activities.fn_team_list(p_tenant_id UUID, p_branch_id UUID) RETURNS JSONB
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = activities, academics, identity_app, public AS $$
    SELECT COALESCE(jsonb_agg(to_jsonb(r) ORDER BY r.name), '[]'::jsonb)
    FROM (
        SELECT t.team_id, t.name, t.discipline, t.age_group, t.branch_id, t.coach_user_id, t.is_active,
               u.full_name AS coach_name,
               COALESCE((SELECT jsonb_agg(jsonb_build_object(
                            'student_id', s.student_id, 'name', s.first_name || ' ' || s.last_name,
                            'enrollment_number', s.enrollment_number, 'position', tm.position,
                            'jersey_number', tm.jersey_number, 'is_captain', tm.is_captain)
                          ORDER BY tm.is_captain DESC, s.first_name)
                         FROM activities.team_members tm JOIN academics.students s ON s.student_id = tm.student_id
                         WHERE tm.team_id = t.team_id), '[]'::jsonb) AS members,
               (SELECT COUNT(*) FROM activities.events e WHERE e.team_id = t.team_id AND e.status = 'completed') AS played,
               (SELECT COUNT(*) FROM activities.events e WHERE e.team_id = t.team_id AND e.result = 'won') AS won,
               (SELECT COUNT(*) FROM activities.events e WHERE e.team_id = t.team_id AND e.result = 'lost') AS lost,
               (SELECT COUNT(*) FROM activities.events e WHERE e.team_id = t.team_id AND e.result = 'draw') AS drawn
        FROM activities.teams t
        LEFT JOIN identity_app.users u ON u.user_id = t.coach_user_id
        WHERE t.tenant_id = p_tenant_id AND (p_branch_id IS NULL OR t.branch_id IS NULL OR t.branch_id = p_branch_id)
    ) r;
$$;

CREATE OR REPLACE FUNCTION activities.fn_team_save(p_tenant_id UUID, p_actor_id UUID, p JSONB) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = activities, tenant, public AS $$
DECLARE
    v_id UUID := activities.uid(p, 'teamId');
    v_name TEXT := activities.txt(p, 'name');
    v_branch UUID := activities.uid(p, 'branchId');
    -- Read by the program / batch check below (only events store them)
    v_course UUID := activities.uid(p, 'courseId');
    v_batch UUID := activities.uid(p, 'batchId');
    v_coach UUID := activities.uid(p, 'coachUserId');
BEGIN
    PERFORM activities.ensure(v_name IS NOT NULL AND length(v_name) BETWEEN 2 AND 120, 'Team name must be 2–120 characters.');
    PERFORM activities.ensure(length(COALESCE(activities.txt(p, 'discipline'), '')) <= 80, 'Sport must be at most 80 characters.');
    PERFORM activities.ensure(length(COALESCE(activities.txt(p, 'ageGroup'), '')) <= 40, 'Age group must be at most 40 characters.');
    PERFORM activities.check_branch(p_tenant_id, v_branch);
    IF v_course IS NOT NULL AND NOT EXISTS (SELECT 1 FROM academics.courses WHERE tenant_id = p_tenant_id AND course_id = v_course) THEN
        RAISE EXCEPTION 'Program / course not found.' USING ERRCODE = 'P0002';
    END IF;
    IF v_batch IS NOT NULL THEN
        IF NOT EXISTS (SELECT 1 FROM academics.batches WHERE tenant_id = p_tenant_id AND batch_id = v_batch) THEN
            RAISE EXCEPTION 'Batch not found.' USING ERRCODE = 'P0002';
        END IF;
        IF v_course IS NOT NULL AND EXISTS (SELECT 1 FROM academics.batches WHERE batch_id = v_batch AND course_id <> v_course) THEN
            RAISE EXCEPTION 'Selected batch does not belong to the selected program / course.' USING ERRCODE = '22023';
        END IF;
        IF v_branch IS NOT NULL AND EXISTS (SELECT 1 FROM academics.batches WHERE batch_id = v_batch AND branch_id IS NOT NULL AND branch_id <> v_branch) THEN
            RAISE EXCEPTION 'Selected batch belongs to another branch.' USING ERRCODE = '22023';
        END IF;
    END IF;
    -- On update, fields left out of the payload keep their saved values (QA S-005)
    IF v_id IS NOT NULL THEN
        SELECT CASE WHEN p ? 'branchId' THEN v_branch ELSE t.branch_id END,
               CASE WHEN p ? 'coachUserId' THEN v_coach ELSE t.coach_user_id END
          INTO v_branch, v_coach
          FROM activities.teams t WHERE t.tenant_id = p_tenant_id AND t.team_id = v_id;
    END IF;
    -- A coach is an active Instructor (or the academy admin) of the team's branch or of all branches (QA S-009)
    IF v_coach IS NOT NULL AND NOT EXISTS (SELECT 1 FROM tenant.memberships WHERE tenant_id = p_tenant_id AND user_id = v_coach AND is_active AND role <> 'Guardian') THEN
        RAISE EXCEPTION 'Coach not found in this academy.' USING ERRCODE = 'P0002';
    END IF;
    IF v_coach IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM tenant.memberships WHERE tenant_id = p_tenant_id AND user_id = v_coach AND is_active
          AND role IN ('Instructor', 'TenantAdmin')
          AND (role = 'TenantAdmin' OR branch_id IS NULL OR v_branch IS NULL OR branch_id = v_branch)) THEN
        RAISE EXCEPTION 'Choose a coach (Instructor) of this team''s branch.' USING ERRCODE = '22023';
    END IF;
    IF EXISTS (SELECT 1 FROM activities.teams WHERE tenant_id = p_tenant_id AND lower(name) = lower(v_name) AND activities.same_place(branch_id, v_branch) AND team_id IS DISTINCT FROM v_id) THEN
        RAISE EXCEPTION 'A team named "%" already exists.', v_name USING ERRCODE = '23505';
    END IF;

    IF v_id IS NULL THEN
        INSERT INTO activities.teams (tenant_id, branch_id, name, discipline, age_group, coach_user_id)
        VALUES (p_tenant_id, v_branch, v_name, activities.txt(p, 'discipline'), activities.txt(p, 'ageGroup'), v_coach)
        RETURNING team_id INTO v_id;
        PERFORM activities.log(p_tenant_id, p_actor_id, 'team.created', 'team', v_id, jsonb_build_object('name', v_name));
    ELSE
        UPDATE activities.teams SET name = v_name, branch_id = v_branch,
               discipline = CASE WHEN p ? 'discipline' THEN activities.txt(p, 'discipline') ELSE discipline END,
               age_group = CASE WHEN p ? 'ageGroup' THEN activities.txt(p, 'ageGroup') ELSE age_group END,
               coach_user_id = v_coach
        WHERE tenant_id = p_tenant_id AND team_id = v_id;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Team not found.' USING ERRCODE = 'P0002';
        END IF;
        -- Upcoming matches move with their team; fixtures of another branch's tournament cannot
        PERFORM activities.ensure(v_branch IS NULL OR NOT EXISTS (SELECT 1 FROM activities.events e JOIN activities.events c ON c.event_id = e.tournament_id
            WHERE e.team_id = v_id AND e.status = 'scheduled' AND c.branch_id IS NOT NULL AND c.branch_id <> v_branch),
            'This team has an upcoming tournament match in its current branch. Move or cancel that match first.');
        IF v_branch IS NOT NULL THEN
            UPDATE activities.events SET branch_id = v_branch, updated_at = clock_timestamp()
            WHERE team_id = v_id AND status = 'scheduled' AND branch_id IS DISTINCT FROM v_branch;
        END IF;
        PERFORM activities.log(p_tenant_id, p_actor_id, 'team.updated', 'team', v_id, jsonb_build_object('name', v_name));
    END IF;
    RETURN jsonb_build_object('team_id', v_id);
END;
$$;

-- Replaces the roster: [{ studentId, position?, jerseyNumber?, isCaptain? }]
CREATE OR REPLACE FUNCTION activities.fn_team_members_set(p_tenant_id UUID, p_actor_id UUID, p_team_id UUID, p_members JSONB) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = activities, public AS $$
DECLARE
    v JSONB;
    v_student UUID;
    v_jersey NUMERIC;
    v_before UUID[] := ARRAY(SELECT student_id FROM activities.team_members WHERE team_id = p_team_id);
BEGIN
    IF NOT EXISTS (SELECT 1 FROM activities.teams WHERE tenant_id = p_tenant_id AND team_id = p_team_id) THEN
        RAISE EXCEPTION 'Team not found.' USING ERRCODE = 'P0002';
    END IF;
    PERFORM activities.ensure(jsonb_typeof(p_members) = 'array', 'members must be a list.');
    PERFORM activities.ensure(jsonb_array_length(p_members) <= 100, 'A team can have at most 100 members.');
    PERFORM activities.ensure(
        (SELECT COUNT(*) FROM jsonb_array_elements(p_members) e WHERE activities.flag(e, 'isCaptain') IS TRUE) <= 1,
        'Only one captain can be chosen.');
    PERFORM activities.ensure(
        (SELECT COUNT(DISTINCT e ->> 'studentId') FROM jsonb_array_elements(p_members) e) = jsonb_array_length(p_members),
        'A member is listed twice.');
    PERFORM activities.ensure(
        (SELECT COUNT(DISTINCT activities.num(e, 'jerseyNumber')) FROM jsonb_array_elements(p_members) e WHERE activities.txt(e, 'jerseyNumber') IS NOT NULL)
        = (SELECT COUNT(*) FROM jsonb_array_elements(p_members) e WHERE activities.txt(e, 'jerseyNumber') IS NOT NULL),
        'Two members cannot share a jersey number.');

    DELETE FROM activities.team_members WHERE team_id = p_team_id;
    FOR v IN SELECT * FROM jsonb_array_elements(p_members) LOOP
        v_student := activities.uid(v, 'studentId');
        PERFORM activities.ensure(v_student IS NOT NULL, 'Each member needs a student.');
        IF v_student <> ALL (v_before) THEN
            PERFORM activities.active_student(p_tenant_id, v_student);
        END IF;
        v_jersey := activities.num(v, 'jerseyNumber');
        PERFORM activities.ensure(v_jersey IS NULL OR (v_jersey = trunc(v_jersey) AND v_jersey BETWEEN 0 AND 999), 'Jersey number must be 0–999.');
        PERFORM activities.ensure(length(COALESCE(activities.txt(v, 'position'), '')) <= 60, 'Position must be at most 60 characters.');
        INSERT INTO activities.team_members (team_id, student_id, position, jersey_number, is_captain)
        VALUES (p_team_id, v_student, activities.txt(v, 'position'), v_jersey::smallint, COALESCE(activities.flag(v, 'isCaptain'), FALSE));
    END LOOP;
    PERFORM activities.log(p_tenant_id, p_actor_id, 'team.roster_updated', 'team', p_team_id, jsonb_build_object('members', jsonb_array_length(p_members)));
    RETURN jsonb_build_object('team_id', p_team_id, 'members', jsonb_array_length(p_members));
END;
$$;

CREATE OR REPLACE FUNCTION activities.fn_team_delete(p_tenant_id UUID, p_actor_id UUID, p_team_id UUID) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = activities, public AS $$
DECLARE v_name TEXT;
BEGIN
    SELECT name INTO v_name FROM activities.teams WHERE tenant_id = p_tenant_id AND team_id = p_team_id;
    IF v_name IS NULL THEN
        RAISE EXCEPTION 'Team not found.' USING ERRCODE = 'P0002';
    END IF;
    PERFORM activities.ensure(NOT EXISTS (SELECT 1 FROM activities.events WHERE team_id = p_team_id AND status = 'scheduled'),
        'This team has upcoming matches. Cancel them first.');
    UPDATE activities.events SET team_name = v_name WHERE team_id = p_team_id;
    DELETE FROM activities.teams WHERE team_id = p_team_id;
    PERFORM activities.log(p_tenant_id, p_actor_id, 'team.deleted', 'team', p_team_id, jsonb_build_object('name', v_name));
    RETURN jsonb_build_object('deleted', true);
END;
$$;

-- ===========================================================================
-- EVENTS (matches, tournaments, performances, recitals, exhibitions, gradings)
-- ===========================================================================
CREATE OR REPLACE FUNCTION activities.fn_event_list(p_tenant_id UUID, p_branch_id UUID, p_kind TEXT) RETURNS JSONB
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = activities, academics, public AS $$
    SELECT COALESCE(jsonb_agg(to_jsonb(r) ORDER BY (r.status = 'scheduled') DESC, r.event_date, r.title), '[]'::jsonb)
    FROM (
        SELECT e.event_id, e.kind, e.title, e.discipline, e.event_date, e.end_date, e.start_time, e.venue, e.branch_id,
               e.course_id, c.title AS course_title, e.batch_id, b.name AS batch_name,
               e.team_id, COALESCE(t.name, e.team_name) AS team_name, e.opponent, e.home_away, e.capacity, e.entry_fee, e.registration_deadline,
               e.status, e.our_score, e.opponent_score, e.result, e.notes, e.winner, e.tournament_id, tt.title AS tournament_title,
               COALESCE((SELECT jsonb_agg(jsonb_build_object(
                            'event_id', m.event_id, 'title', m.title, 'event_date', m.event_date, 'start_time', m.start_time, 'team_name', COALESCE(mt.name, m.team_name),
                            'opponent', m.opponent, 'status', m.status, 'our_score', m.our_score, 'opponent_score', m.opponent_score, 'result', m.result)
                          ORDER BY m.event_date, m.start_time NULLS LAST)
                         FROM activities.events m LEFT JOIN activities.teams mt ON mt.team_id = m.team_id
                         WHERE m.tournament_id = e.event_id), '[]'::jsonb) AS fixtures,
               COALESCE((SELECT jsonb_agg(jsonb_build_object(
                            'student_id', s.student_id, 'name', s.first_name || ' ' || s.last_name,
                            'enrollment_number', s.enrollment_number, 'entry_category', ep.entry_category, 'result', ep.result)
                          ORDER BY s.first_name)
                         FROM activities.event_participants ep JOIN academics.students s ON s.student_id = ep.student_id
                         WHERE ep.event_id = e.event_id), '[]'::jsonb) AS participants
        FROM activities.events e
        LEFT JOIN academics.courses c ON c.course_id = e.course_id
        LEFT JOIN academics.batches b ON b.batch_id = e.batch_id
        LEFT JOIN activities.teams t ON t.team_id = e.team_id
        LEFT JOIN activities.events tt ON tt.event_id = e.tournament_id
        WHERE e.tenant_id = p_tenant_id AND (p_kind IS NULL OR e.kind = p_kind)
          AND (p_branch_id IS NULL OR e.branch_id IS NULL OR e.branch_id = p_branch_id)
    ) r;
$$;

CREATE OR REPLACE FUNCTION activities.fn_event_save(p_tenant_id UUID, p_actor_id UUID, p JSONB) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = activities, public AS $$
DECLARE
    v_id UUID := activities.uid(p, 'eventId');
    v_kind TEXT := activities.txt(p, 'kind');
    v_title TEXT := activities.txt(p, 'title');
    v_date DATE := activities.dt(p, 'eventDate');
    v_end DATE := activities.dt(p, 'endDate');
    v_deadline DATE := activities.dt(p, 'registrationDeadline');
    v_capacity NUMERIC := activities.num(p, 'capacity');
    v_fee NUMERIC := COALESCE(activities.money(p, 'entryFee', 'Entry fee'), 0);
    v_team UUID := activities.uid(p, 'teamId');
    v_opponent TEXT := activities.txt(p, 'opponent');
    v_home TEXT := activities.txt(p, 'homeAway');
    v_branch UUID := activities.uid(p, 'branchId');
    v_course UUID := activities.uid(p, 'courseId');
    v_batch UUID := activities.uid(p, 'batchId');
    v_tournament UUID := activities.uid(p, 'tournamentId');
    v_cup activities.events%ROWTYPE;
    v_old activities.events%ROWTYPE;
    v_count INT;
BEGIN
    IF v_id IS NOT NULL THEN
        SELECT * INTO v_old FROM activities.events WHERE tenant_id = p_tenant_id AND event_id = v_id FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Event not found.' USING ERRCODE = 'P0002';
        END IF;
        PERFORM activities.ensure(v_old.status = 'scheduled', 'Only scheduled events can be edited.');
        v_kind := v_old.kind;
        -- Left out of the payload: keep the saved branch, course, batch and tournament
        IF NOT p ? 'branchId' THEN v_branch := v_old.branch_id; END IF;
        IF NOT p ? 'courseId' THEN v_course := v_old.course_id; END IF;
        IF NOT p ? 'batchId' THEN v_batch := v_old.batch_id; END IF;
        IF NOT p ? 'tournamentId' THEN v_tournament := v_old.tournament_id; END IF;
    END IF;
    PERFORM activities.ensure(v_kind IN ('match', 'tournament', 'performance', 'recital', 'exhibition', 'grading'), 'Unknown event type.');
    PERFORM activities.ensure(v_title IS NOT NULL AND length(v_title) BETWEEN 3 AND 160, 'Title must be 3–160 characters.');
    PERFORM activities.ensure(v_date IS NOT NULL, 'Event date is required.');
    PERFORM activities.ensure(v_date >= activities.today(p_tenant_id) OR (v_id IS NOT NULL AND v_date = v_old.event_date), 'Event date cannot be in the past.');
    PERFORM activities.ensure(v_date <= activities.today(p_tenant_id) + 730, 'Event date cannot be more than 2 years ahead.');
    PERFORM activities.ensure(v_end IS NULL OR v_end >= v_date, 'End date must be on or after the event date.');
    PERFORM activities.ensure(v_end IS NULL OR v_end <= v_date + 60, 'An event cannot last more than 60 days.');
    PERFORM activities.ensure(v_deadline IS NULL OR v_deadline <= v_date, 'Registration must close on or before the event date.');
    PERFORM activities.ensure(v_capacity IS NULL OR (v_capacity = trunc(v_capacity) AND v_capacity BETWEEN 1 AND 10000), 'Capacity must be 1–10,000.');
    PERFORM activities.ensure(v_fee BETWEEN 0 AND 1000000, 'Entry fee must be between 0 and 10,00,000.');
    PERFORM activities.ensure(length(COALESCE(activities.txt(p, 'venue'), '')) <= 160, 'Venue must be at most 160 characters.');
    PERFORM activities.ensure(length(COALESCE(activities.txt(p, 'discipline'), '')) <= 80, 'Sport must be at most 80 characters.');
    PERFORM activities.ensure(length(COALESCE(activities.txt(p, 'notes'), '')) <= 2000, 'Notes must be at most 2,000 characters.');
    -- On create, registration cannot already be closed (QA S-011)
    PERFORM activities.ensure(v_id IS NOT NULL OR v_deadline IS NULL OR v_deadline >= activities.today(p_tenant_id), 'Entries close date cannot be in the past.');
    PERFORM activities.ensure(v_home IS NULL OR v_home IN ('home', 'away', 'neutral'), 'Home/away must be home, away or neutral.');
    PERFORM activities.ensure(length(COALESCE(v_opponent, '')) <= 120, 'Opponent must be at most 120 characters.');
    PERFORM activities.check_branch(p_tenant_id, v_branch);
    IF v_course IS NOT NULL AND NOT EXISTS (SELECT 1 FROM academics.courses WHERE tenant_id = p_tenant_id AND course_id = v_course) THEN
        RAISE EXCEPTION 'Program / course not found.' USING ERRCODE = 'P0002';
    END IF;
    IF v_batch IS NOT NULL THEN
        IF NOT EXISTS (SELECT 1 FROM academics.batches WHERE tenant_id = p_tenant_id AND batch_id = v_batch) THEN
            RAISE EXCEPTION 'Batch not found.' USING ERRCODE = 'P0002';
        END IF;
        IF v_course IS NOT NULL AND EXISTS (SELECT 1 FROM academics.batches WHERE batch_id = v_batch AND course_id <> v_course) THEN
            RAISE EXCEPTION 'Selected batch does not belong to the selected program / course.' USING ERRCODE = '22023';
        END IF;
        IF v_branch IS NOT NULL AND EXISTS (SELECT 1 FROM academics.batches WHERE batch_id = v_batch AND branch_id IS NOT NULL AND branch_id <> v_branch) THEN
            RAISE EXCEPTION 'Selected batch belongs to another branch.' USING ERRCODE = '22023';
        END IF;
    END IF;
    IF v_kind <> 'match' AND EXISTS (SELECT 1 FROM activities.events WHERE tenant_id = p_tenant_id AND kind = v_kind AND lower(title) = lower(v_title) AND event_date = v_date
               AND branch_id IS NOT DISTINCT FROM v_branch AND status = 'scheduled' AND event_id IS DISTINCT FROM v_id) THEN
        RAISE EXCEPTION '"%" is already scheduled on %.', v_title, to_char(v_date, 'DD Mon YYYY') USING ERRCODE = '23505';
    END IF;

    IF v_kind = 'match' THEN
        PERFORM activities.ensure(v_team IS NOT NULL, 'Choose the team playing this match.');
        PERFORM activities.ensure(v_opponent IS NOT NULL AND length(v_opponent) BETWEEN 2 AND 120, 'Opponent must be 2–120 characters.');
    END IF;
    IF v_team IS NOT NULL AND NOT EXISTS (SELECT 1 FROM activities.teams WHERE tenant_id = p_tenant_id AND team_id = v_team) THEN
        RAISE EXCEPTION 'Team not found.' USING ERRCODE = 'P0002';
    END IF;
    IF v_team IS NOT NULL THEN
        -- A match belongs to its team's branch; a branch team cannot play under another branch (QA S-014)
        IF v_branch IS NULL THEN
            SELECT branch_id INTO v_branch FROM activities.teams WHERE team_id = v_team;
        ELSIF EXISTS (SELECT 1 FROM activities.teams WHERE team_id = v_team AND branch_id IS NOT NULL AND branch_id <> v_branch) THEN
            RAISE EXCEPTION 'This team belongs to another branch.' USING ERRCODE = '22023';
        END IF;
        -- One fixture per team per day and kick-off time (QA S-007)
        IF EXISTS (SELECT 1 FROM activities.events x WHERE x.tenant_id = p_tenant_id AND x.team_id = v_team AND x.status = 'scheduled'
                     AND x.event_id IS DISTINCT FROM v_id AND x.event_date = v_date
                     AND x.start_time IS NOT NULL AND x.start_time = activities.tm(p, 'startTime')) THEN
            -- Only the same kick-off clashes; fixtures without a time never block others (QA S-029)
            RAISE EXCEPTION 'This team already has a match on % at %.', to_char(v_date, 'DD Mon YYYY'), to_char(activities.tm(p, 'startTime'), 'HH24:MI') USING ERRCODE = '23505';
        END IF;
    END IF;

    IF v_tournament IS NOT NULL THEN
        PERFORM activities.ensure(v_kind = 'match', 'Only a match can be added to a tournament.');
        SELECT * INTO v_cup FROM activities.events WHERE tenant_id = p_tenant_id AND event_id = v_tournament AND kind = 'tournament';
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Tournament not found.' USING ERRCODE = 'P0002';
        END IF;
        PERFORM activities.ensure(v_cup.status = 'scheduled' OR v_tournament IS NOT DISTINCT FROM v_old.tournament_id, 'This tournament is already ' || v_cup.status || '.');
        PERFORM activities.ensure(v_date BETWEEN v_cup.event_date AND COALESCE(v_cup.end_date, v_cup.event_date),
            format('This match must be played during the tournament (%s to %s).', to_char(v_cup.event_date, 'DD Mon YYYY'), to_char(COALESCE(v_cup.end_date, v_cup.event_date), 'DD Mon YYYY')));
        PERFORM activities.ensure(v_cup.branch_id IS NULL OR v_branch IS NULL OR v_cup.branch_id = v_branch, 'This tournament belongs to another branch.');
    END IF;
    -- The dates of a tournament must still cover its fixtures
    IF v_id IS NOT NULL AND v_kind = 'tournament' THEN
        IF v_date <> v_old.event_date AND EXISTS (SELECT 1 FROM activities.events WHERE tournament_id = v_id AND status = 'scheduled'
                AND event_date NOT BETWEEN v_date AND COALESCE(v_end, v_date)) THEN
            UPDATE activities.events SET event_date = event_date + (v_date - v_old.event_date), updated_at = clock_timestamp()
            WHERE tournament_id = v_id AND status = 'scheduled';
        END IF;
        PERFORM activities.ensure(NOT EXISTS (SELECT 1 FROM activities.events WHERE tournament_id = v_id AND status <> 'cancelled'
            AND event_date NOT BETWEEN v_date AND COALESCE(v_end, v_date)), 'A match of this tournament is outside these dates. Move that match first.');
    END IF;

    IF v_id IS NULL THEN
        INSERT INTO activities.events (tenant_id, branch_id, course_id, batch_id, kind, title, discipline, event_date, end_date, start_time, venue, team_id,
                                       opponent, home_away, capacity, entry_fee, registration_deadline, notes, created_by, tournament_id)
        VALUES (p_tenant_id, v_branch, v_course, v_batch, v_kind, v_title, activities.txt(p, 'discipline'), v_date, v_end, activities.tm(p, 'startTime'),
                activities.txt(p, 'venue'), v_team, v_opponent, v_home, v_capacity::int, v_fee, v_deadline, activities.txt(p, 'notes'), p_actor_id, v_tournament)
        RETURNING event_id INTO v_id;
        PERFORM activities.log(p_tenant_id, p_actor_id, 'event.created', 'event', v_id, jsonb_build_object('kind', v_kind, 'title', v_title));
    ELSE
        SELECT COUNT(*) INTO v_count FROM activities.event_participants WHERE event_id = v_id;
        PERFORM activities.ensure(v_capacity IS NULL OR v_count <= v_capacity, format('%s participants are already registered; capacity cannot be lower.', v_count));
        UPDATE activities.events SET title = v_title, discipline = activities.txt(p, 'discipline'), event_date = v_date, end_date = v_end,
               start_time = activities.tm(p, 'startTime'), venue = activities.txt(p, 'venue'), team_id = v_team, opponent = v_opponent,
               home_away = v_home, capacity = v_capacity::int, entry_fee = v_fee, registration_deadline = v_deadline,
               notes = activities.txt(p, 'notes'), branch_id = v_branch, course_id = v_course, batch_id = v_batch, tournament_id = v_tournament, updated_at = clock_timestamp()
        WHERE event_id = v_id;
        PERFORM activities.log(p_tenant_id, p_actor_id, 'event.updated', 'event', v_id, jsonb_build_object('title', v_title));
    END IF;
    RETURN jsonb_build_object('event_id', v_id);
END;
$$;

-- Replaces the entry list: [{ studentId, entryCategory? }]
CREATE OR REPLACE FUNCTION activities.fn_event_participants_set(p_tenant_id UUID, p_actor_id UUID, p_event_id UUID, p_list JSONB) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = activities, public AS $$
DECLARE
    e activities.events%ROWTYPE;
    v JSONB;
    v_student UUID;
    v_before UUID[] := ARRAY(SELECT student_id FROM activities.event_participants WHERE event_id = p_event_id);
BEGIN
    SELECT * INTO e FROM activities.events WHERE tenant_id = p_tenant_id AND event_id = p_event_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Event not found.' USING ERRCODE = 'P0002';
    END IF;
    PERFORM activities.ensure(e.status = 'scheduled', 'Entries can only change before the event is completed or cancelled.');
    PERFORM activities.ensure(jsonb_typeof(p_list) = 'array', 'participants must be a list.');
    PERFORM activities.ensure(e.capacity IS NULL OR jsonb_array_length(p_list) <= e.capacity, format('Only %s places are available.', e.capacity));
    PERFORM activities.ensure(
        (SELECT COUNT(DISTINCT x ->> 'studentId') FROM jsonb_array_elements(p_list) x) = jsonb_array_length(p_list),
        'A participant is listed twice.');
    -- After registration closes, people already entered may stay but no one new can join
    -- (without a closing date, entries close when the event has started)
    IF activities.today(p_tenant_id) > COALESCE(e.registration_deadline, e.event_date) THEN
        PERFORM activities.ensure(NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements(p_list) x
            WHERE NOT EXISTS (SELECT 1 FROM activities.event_participants ep WHERE ep.event_id = p_event_id AND ep.student_id::text = x ->> 'studentId')
        ), 'Registration for this event has closed.');
    END IF;

    DELETE FROM activities.event_participants WHERE event_id = p_event_id;
    FOR v IN SELECT * FROM jsonb_array_elements(p_list) LOOP
        v_student := activities.uid(v, 'studentId');
        PERFORM activities.ensure(v_student IS NOT NULL, 'Each entry needs a student.');
        IF v_student <> ALL (v_before) THEN
            PERFORM activities.active_student(p_tenant_id, v_student);
        END IF;
        PERFORM activities.ensure(length(COALESCE(activities.txt(v, 'entryCategory'), '')) <= 80, 'Entry category must be at most 80 characters.');
        INSERT INTO activities.event_participants (event_id, student_id, entry_category)
        VALUES (p_event_id, v_student, activities.txt(v, 'entryCategory'));
    END LOOP;
    PERFORM activities.log(p_tenant_id, p_actor_id, 'event.participants_updated', 'event', p_event_id, jsonb_build_object('count', jsonb_array_length(p_list)));
    RETURN jsonb_build_object('event_id', p_event_id, 'participants', jsonb_array_length(p_list));
END;
$$;

-- Completes an event. Matches: { ourScore, opponentScore, result? } (result derived from numeric scores);
-- other events: { results: [{ studentId, result }], winner? } for registered participants.
-- correct: true replaces the result of an event that is already completed (a typing mistake).
CREATE OR REPLACE FUNCTION activities.fn_event_complete(p_tenant_id UUID, p_actor_id UUID, p_event_id UUID, p JSONB) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = activities, public AS $$
DECLARE
    e activities.events%ROWTYPE;
    v_ours TEXT := activities.txt(p, 'ourScore');
    v_theirs TEXT := activities.txt(p, 'opponentScore');
    v_result TEXT := activities.txt(p, 'result');
    v_winner TEXT := activities.txt(p, 'winner');
    v_correct BOOLEAN := COALESCE(activities.flag(p, 'correct'), FALSE);
    v JSONB;
BEGIN
    SELECT * INTO e FROM activities.events WHERE tenant_id = p_tenant_id AND event_id = p_event_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Event not found.' USING ERRCODE = 'P0002';
    END IF;
    PERFORM activities.ensure(e.status = 'scheduled' OR (e.status = 'completed' AND v_correct), 'This event is already ' || e.status || '.');
    PERFORM activities.ensure(length(COALESCE(activities.txt(p, 'notes'), '')) <= 2000, 'Notes must be at most 2,000 characters.');
    PERFORM activities.ensure(e.event_date <= activities.today(p_tenant_id), 'Results can be recorded once the event has taken place.');
    PERFORM activities.ensure(e.kind <> 'match' OR e.start_time IS NULL OR e.event_date + e.start_time <= activities.local_now(p_tenant_id),
        'This match has not started yet.');
    PERFORM activities.ensure(COALESCE(e.end_date, e.event_date) <= activities.today(p_tenant_id),
        format('Results can be recorded from the last day (%s).', to_char(e.end_date, 'DD Mon YYYY')));

    IF e.kind = 'match' THEN
        PERFORM activities.ensure(v_ours IS NOT NULL AND v_theirs IS NOT NULL, 'Enter both scores.');
        PERFORM activities.ensure(length(v_ours) <= 40 AND length(v_theirs) <= 40, 'Scores must be at most 40 characters.');
        -- Plain scores ("3") or cricket style ("182/6", "182/6 (19.4)"); no negatives or markup (QA S-008)
        PERFORM activities.ensure(v_ours ~ '^\d{1,4}(/\d{1,2})?( \(\d{1,3}(\.\d)?\))?$' AND v_theirs ~ '^\d{1,4}(/\d{1,2})?( \(\d{1,3}(\.\d)?\))?$',
            'Scores must be numbers, or cricket style like 182/6 or 182/6 (19.4).');
        IF v_ours ~ '^\d+$' AND v_theirs ~ '^\d+$' THEN
            v_result := CASE WHEN v_ours::int > v_theirs::int THEN 'won' WHEN v_ours::int < v_theirs::int THEN 'lost' ELSE 'draw' END;
        END IF;
        -- Scores like "182/6" (cricket) need the result chosen explicitly
        PERFORM activities.ensure(v_result IN ('won', 'lost', 'draw'), 'Choose whether the match was won, lost or drawn.');
        UPDATE activities.events SET status = 'completed', our_score = v_ours, opponent_score = v_theirs, result = v_result,
               notes = COALESCE(activities.txt(p, 'notes'), notes), updated_at = clock_timestamp()
        WHERE event_id = p_event_id;
    ELSE
        IF jsonb_typeof(p -> 'results') = 'array' THEN
            FOR v IN SELECT * FROM jsonb_array_elements(p -> 'results') LOOP
                PERFORM activities.ensure(length(COALESCE(activities.txt(v, 'result'), '')) <= 40, 'Each result must be at most 40 characters.');
                UPDATE activities.event_participants SET result = activities.txt(v, 'result')
                WHERE event_id = p_event_id AND student_id = activities.uid(v, 'studentId');
                IF NOT FOUND THEN
                    RAISE EXCEPTION 'A result was given for someone who is not registered for this event.' USING ERRCODE = '22023';
                END IF;
            END LOOP;
        END IF;
        PERFORM activities.ensure(length(COALESCE(v_winner, '')) <= 120, 'Winner must be at most 120 characters.');
        UPDATE activities.events SET status = 'completed', winner = CASE WHEN p ? 'winner' THEN v_winner ELSE winner END, notes = COALESCE(activities.txt(p, 'notes'), notes), updated_at = clock_timestamp()
        WHERE event_id = p_event_id;
    END IF;
    PERFORM activities.log(p_tenant_id, p_actor_id, CASE WHEN e.status = 'completed' THEN 'event.result_corrected' ELSE 'event.completed' END, 'event', p_event_id,
        jsonb_build_object('result', v_result, 'ourScore', v_ours, 'opponentScore', v_theirs, 'winner', v_winner,
            'before', CASE WHEN e.status = 'completed' THEN jsonb_build_object('result', e.result, 'ourScore', e.our_score, 'opponentScore', e.opponent_score, 'winner', e.winner) END));
    RETURN jsonb_build_object('event_id', p_event_id, 'result', v_result);
END;
$$;

CREATE OR REPLACE FUNCTION activities.fn_event_cancel(p_tenant_id UUID, p_actor_id UUID, p_event_id UUID, p_reason TEXT) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = activities, public AS $$
BEGIN
    PERFORM activities.ensure(length(COALESCE(p_reason, '')) <= 500, 'The reason must be at most 500 characters.');
    UPDATE activities.events
    -- The reason is added after the event's own notes instead of replacing them (QA BUG-C11)
    SET status = 'cancelled',
        notes = CASE WHEN NULLIF(btrim(p_reason), '') IS NULL THEN notes
                     WHEN NULLIF(btrim(notes), '') IS NULL THEN 'Cancelled: ' || btrim(p_reason)
                     ELSE left(notes, 1480) || E'\n' || 'Cancelled: ' || btrim(p_reason) END,
        updated_at = clock_timestamp()
    WHERE tenant_id = p_tenant_id AND event_id = p_event_id AND status = 'scheduled';
    IF NOT FOUND THEN
        IF EXISTS (SELECT 1 FROM activities.events WHERE tenant_id = p_tenant_id AND event_id = p_event_id) THEN
            RAISE EXCEPTION 'Only scheduled events can be cancelled.' USING ERRCODE = '22023';
        END IF;
        RAISE EXCEPTION 'Event not found.' USING ERRCODE = 'P0002';
    END IF;
    -- The fixtures of a cancelled tournament are not played either
    UPDATE activities.events SET status = 'cancelled', updated_at = clock_timestamp() WHERE tournament_id = p_event_id AND status = 'scheduled';
    PERFORM activities.log(p_tenant_id, p_actor_id, 'event.cancelled', 'event', p_event_id, jsonb_build_object('reason', p_reason));
    RETURN jsonb_build_object('event_id', p_event_id, 'status', 'cancelled');
END;
$$;

-- ===========================================================================
-- FACILITIES & BOOKINGS
-- ===========================================================================
CREATE OR REPLACE FUNCTION activities.fn_facility_list(p_tenant_id UUID, p_branch_id UUID, p_date DATE) RETURNS JSONB
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = activities, tenant, public AS $$
    SELECT COALESCE(jsonb_agg(to_jsonb(r) ORDER BY r.is_active DESC, r.name), '[]'::jsonb)
    FROM (
        SELECT f.facility_id, f.name, f.facility_type, f.capacity, f.hourly_rate, f.open_time, f.close_time, f.is_active,
               f.branch_id, b.name AS branch_name,
               COALESCE((SELECT jsonb_agg(jsonb_build_object(
                            'booking_id', k.booking_id, 'booking_date', k.booking_date, 'start_time', k.start_time,
                            'end_time', k.end_time, 'booked_for', k.booked_for, 'student_id', k.student_id,
                            'batch_id', k.batch_id, 'purpose', k.purpose, 'amount', k.amount, 'status', k.status)
                          ORDER BY k.start_time)
                         FROM activities.facility_bookings k
                         WHERE k.facility_id = f.facility_id AND k.booking_date = p_date), '[]'::jsonb) AS bookings,
               (SELECT COUNT(*) FROM activities.facility_bookings k
                WHERE k.facility_id = f.facility_id AND k.status = 'booked' AND k.booking_date >= activities.today(p_tenant_id)) AS upcoming_bookings
        FROM activities.facilities f
        LEFT JOIN tenant.branches b ON b.branch_id = f.branch_id
        WHERE f.tenant_id = p_tenant_id AND (p_branch_id IS NULL OR f.branch_id IS NULL OR f.branch_id = p_branch_id)
    ) r;
$$;

CREATE OR REPLACE FUNCTION activities.fn_facility_save(p_tenant_id UUID, p_actor_id UUID, p JSONB) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = activities, public AS $$
DECLARE
    v_id UUID := activities.uid(p, 'facilityId');
    v_name TEXT := activities.txt(p, 'name');
    v_type TEXT := activities.txt(p, 'facilityType');
    v_capacity NUMERIC := COALESCE(activities.num(p, 'capacity'), 1);
    v_rate NUMERIC := COALESCE(activities.money(p, 'hourlyRate', 'Hourly rate'), 0);
    v_open TIME := COALESCE(activities.tm(p, 'openTime'), '06:00');
    v_close TIME := COALESCE(activities.tm(p, 'closeTime'), '22:00');
    v_branch UUID := activities.uid(p, 'branchId');
    -- Read by the program / batch check below (only events store them)
    v_course UUID := activities.uid(p, 'courseId');
    v_batch UUID := activities.uid(p, 'batchId');
    v_active BOOLEAN := COALESCE(activities.flag(p, 'isActive'), TRUE);
BEGIN
    PERFORM activities.ensure(v_name IS NOT NULL AND length(v_name) BETWEEN 2 AND 120, 'Facility name must be 2–120 characters.');
    PERFORM activities.ensure(v_type IS NOT NULL AND length(v_type) <= 60, 'Choose a facility type.');
    PERFORM activities.ensure(v_capacity = trunc(v_capacity) AND v_capacity BETWEEN 1 AND 10000, 'Capacity must be 1–10,000.');
    PERFORM activities.ensure(v_rate BETWEEN 0 AND 1000000, 'Hourly rate must be between 0 and 10,00,000.');
    PERFORM activities.ensure(v_close > v_open, 'Closing time must be after opening time.');
    PERFORM activities.check_branch(p_tenant_id, v_branch);
    IF v_course IS NOT NULL AND NOT EXISTS (SELECT 1 FROM academics.courses WHERE tenant_id = p_tenant_id AND course_id = v_course) THEN
        RAISE EXCEPTION 'Program / course not found.' USING ERRCODE = 'P0002';
    END IF;
    IF v_batch IS NOT NULL THEN
        IF NOT EXISTS (SELECT 1 FROM academics.batches WHERE tenant_id = p_tenant_id AND batch_id = v_batch) THEN
            RAISE EXCEPTION 'Batch not found.' USING ERRCODE = 'P0002';
        END IF;
        IF v_course IS NOT NULL AND EXISTS (SELECT 1 FROM academics.batches WHERE batch_id = v_batch AND course_id <> v_course) THEN
            RAISE EXCEPTION 'Selected batch does not belong to the selected program / course.' USING ERRCODE = '22023';
        END IF;
        IF v_branch IS NOT NULL AND EXISTS (SELECT 1 FROM academics.batches WHERE batch_id = v_batch AND branch_id IS NOT NULL AND branch_id <> v_branch) THEN
            RAISE EXCEPTION 'Selected batch belongs to another branch.' USING ERRCODE = '22023';
        END IF;
    END IF;
    IF EXISTS (SELECT 1 FROM activities.facilities WHERE tenant_id = p_tenant_id AND lower(name) = lower(v_name) AND facility_id IS DISTINCT FROM v_id
               AND activities.same_place(branch_id, CASE WHEN v_id IS NULL OR p ? 'branchId' THEN v_branch ELSE (SELECT branch_id FROM activities.facilities WHERE facility_id = v_id AND tenant_id = p_tenant_id) END)) THEN
        RAISE EXCEPTION 'A facility named "%" already exists.', v_name USING ERRCODE = '23505';
    END IF;

    IF v_id IS NULL THEN
        INSERT INTO activities.facilities (tenant_id, branch_id, name, facility_type, capacity, hourly_rate, open_time, close_time)
        VALUES (p_tenant_id, v_branch, v_name, v_type, v_capacity::int, v_rate, v_open, v_close)
        RETURNING facility_id INTO v_id;
        PERFORM activities.log(p_tenant_id, p_actor_id, 'facility.created', 'facility', v_id, jsonb_build_object('name', v_name));
    ELSE
        IF NOT EXISTS (SELECT 1 FROM activities.facilities WHERE tenant_id = p_tenant_id AND facility_id = v_id) THEN
            RAISE EXCEPTION 'Facility not found.' USING ERRCODE = 'P0002';
        END IF;
        IF NOT p ? 'branchId' THEN SELECT branch_id INTO v_branch FROM activities.facilities WHERE facility_id = v_id; END IF;
        -- Future bookings must still fit the new hours, and a facility with future bookings stays open
        PERFORM activities.ensure(NOT EXISTS (
            SELECT 1 FROM activities.facility_bookings WHERE facility_id = v_id AND status = 'booked' AND booking_date >= activities.today(p_tenant_id)
              AND (NOT v_active OR start_time < v_open OR end_time > v_close)),
            'Upcoming bookings fall outside these hours or would be left without a facility. Cancel them first.');
        PERFORM activities.ensure(NOT EXISTS (
            SELECT 1 FROM activities.facility_bookings k JOIN academics.batches b ON b.batch_id = k.batch_id
            WHERE k.facility_id = v_id AND k.status = 'booked' AND k.booking_date >= activities.today(p_tenant_id)
              AND ((v_branch IS NOT NULL AND b.branch_id IS NOT NULL AND b.branch_id <> v_branch)
                   OR (SELECT COUNT(*) FROM academics.enrollments e WHERE e.batch_id = b.batch_id AND e.status IN ('enrolled', 'confirmed', 'active', 'approved')) > v_capacity)),
            'An upcoming training session booked here is of another branch or would not fit. Cancel that booking first.');
        UPDATE activities.facilities SET name = v_name, facility_type = v_type, capacity = v_capacity::int, hourly_rate = v_rate,
               open_time = v_open, close_time = v_close, branch_id = v_branch, is_active = v_active
        WHERE facility_id = v_id;
        PERFORM activities.log(p_tenant_id, p_actor_id, 'facility.updated', 'facility', v_id, jsonb_build_object('name', v_name, 'active', v_active));
    END IF;
    RETURN jsonb_build_object('facility_id', v_id);
END;
$$;

CREATE OR REPLACE FUNCTION activities.fn_booking_create(p_tenant_id UUID, p_actor_id UUID, p JSONB) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = activities, academics, public AS $$
DECLARE
    f activities.facilities%ROWTYPE;
    v_facility UUID := activities.uid(p, 'facilityId');
    v_date DATE := activities.dt(p, 'bookingDate');
    v_start TIME := activities.tm(p, 'startTime');
    v_end TIME := activities.tm(p, 'endTime');
    v_student UUID := activities.uid(p, 'studentId');
    v_batch UUID := activities.uid(p, 'batchId');
    v_for TEXT := activities.txt(p, 'bookedFor');
    v_clash RECORD;
    v_minutes INT;
    v_id UUID;
    v_amount NUMERIC;
    v_now TIMESTAMP := activities.local_now(p_tenant_id);
BEGIN
    PERFORM activities.ensure(v_facility IS NOT NULL, 'Choose a facility.');
    -- Locking the facility serialises bookings of it, so two overlapping requests cannot both succeed
    SELECT * INTO f FROM activities.facilities WHERE tenant_id = p_tenant_id AND facility_id = v_facility FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Facility not found.' USING ERRCODE = 'P0002';
    END IF;
    PERFORM activities.ensure(f.is_active, f.name || ' is not available for booking.');
    PERFORM activities.ensure(v_date IS NOT NULL AND v_start IS NOT NULL AND v_end IS NOT NULL, 'Date, start time and end time are required.');
    PERFORM activities.ensure(v_date >= v_now::date, 'Bookings cannot be made for a past date.');
    PERFORM activities.ensure(v_date <= v_now::date + 180, 'Bookings can be made up to 180 days ahead.');
    PERFORM activities.ensure(v_end > v_start, 'End time must be after start time.');
    PERFORM activities.ensure(v_date > v_now::date OR v_start > v_now::time, 'This time has already passed today.');
    v_minutes := EXTRACT(EPOCH FROM (v_end - v_start))::int / 60;
    PERFORM activities.ensure(v_minutes >= 30, 'A booking must be at least 30 minutes.');
    PERFORM activities.ensure(v_minutes <= 720, 'A booking cannot be longer than 12 hours.');
    PERFORM activities.ensure(v_start >= f.open_time AND v_end <= f.close_time,
        format('%s is open %s–%s.', f.name, to_char(f.open_time, 'HH24:MI'), to_char(f.close_time, 'HH24:MI')));

    IF v_student IS NOT NULL THEN
        v_for := COALESCE(v_for, activities.active_student(p_tenant_id, v_student));
        PERFORM activities.active_student(p_tenant_id, v_student);
    END IF;
    IF v_batch IS NOT NULL THEN
        SELECT COALESCE(v_for, name) INTO v_for FROM academics.batches WHERE tenant_id = p_tenant_id AND batch_id = v_batch;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Batch not found in this academy.' USING ERRCODE = 'P0002';
        END IF;
        PERFORM activities.ensure(NOT EXISTS (SELECT 1 FROM academics.batches WHERE batch_id = v_batch AND status IN ('completed', 'cancelled', 'inactive')),
            'This training session has ended or was cancelled.');
        IF f.branch_id IS NOT NULL AND EXISTS (SELECT 1 FROM academics.batches WHERE batch_id = v_batch AND branch_id IS NOT NULL AND branch_id <> f.branch_id) THEN
            RAISE EXCEPTION '% is in another branch than this training session.', f.name USING ERRCODE = '22023';
        END IF;
        IF (SELECT COUNT(*) FROM academics.enrollments WHERE batch_id = v_batch AND status IN ('enrolled', 'confirmed', 'active', 'approved')) > f.capacity THEN
            RAISE EXCEPTION '% holds % people; this training session has more.', f.name, f.capacity USING ERRCODE = '22023';
        END IF;
    END IF;
    PERFORM activities.ensure(v_for IS NOT NULL AND length(v_for) BETWEEN 2 AND 120, 'Say who the booking is for (2–120 characters).');
    PERFORM activities.ensure(length(COALESCE(activities.txt(p, 'purpose'), '')) <= 160, 'Purpose must be at most 160 characters.');

    SELECT booked_for, start_time, end_time INTO v_clash FROM activities.facility_bookings
    WHERE facility_id = v_facility AND booking_date = v_date AND status = 'booked' AND start_time < v_end AND end_time > v_start
    ORDER BY start_time LIMIT 1;
    IF FOUND THEN
        RAISE EXCEPTION '% is already booked %–% for %.', f.name, to_char(v_clash.start_time, 'HH24:MI'), to_char(v_clash.end_time, 'HH24:MI'), v_clash.booked_for
            USING ERRCODE = '23505';
    END IF;

    v_amount := round(f.hourly_rate * v_minutes / 60.0, 2);
    INSERT INTO activities.facility_bookings (tenant_id, facility_id, booking_date, start_time, end_time, booked_for, student_id, batch_id, purpose, amount, created_by)
    VALUES (p_tenant_id, v_facility, v_date, v_start, v_end, v_for, v_student, v_batch, activities.txt(p, 'purpose'), v_amount, p_actor_id)
    RETURNING booking_id INTO v_id;
    PERFORM activities.log(p_tenant_id, p_actor_id, 'facility.booked', 'facility_booking', v_id,
        jsonb_build_object('facility', f.name, 'date', v_date, 'start', v_start, 'end', v_end, 'for', v_for));
    RETURN jsonb_build_object('booking_id', v_id, 'amount', v_amount);
END;
$$;

CREATE OR REPLACE FUNCTION activities.fn_booking_cancel(p_tenant_id UUID, p_actor_id UUID, p_booking_id UUID) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = activities, public AS $$
DECLARE
    k activities.facility_bookings%ROWTYPE;
    v_now TIMESTAMP := activities.local_now(p_tenant_id);
BEGIN
    SELECT * INTO k FROM activities.facility_bookings WHERE tenant_id = p_tenant_id AND booking_id = p_booking_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Booking not found.' USING ERRCODE = 'P0002';
    END IF;
    PERFORM activities.ensure(k.status = 'booked', 'This booking is already cancelled.');
    PERFORM activities.ensure(k.booking_date > v_now::date OR (k.booking_date = v_now::date AND k.start_time > v_now::time),
        'A booking that has already started cannot be cancelled.');
    UPDATE activities.facility_bookings SET status = 'cancelled' WHERE booking_id = p_booking_id;
    PERFORM activities.log(p_tenant_id, p_actor_id, 'facility.booking_cancelled', 'facility_booking', p_booking_id, jsonb_build_object('for', k.booked_for));
    RETURN jsonb_build_object('booking_id', p_booking_id, 'status', 'cancelled');
END;
$$;

-- ===========================================================================
-- ASSESSMENTS (skills, belt grading, grade exams, practice logs, videos, portfolio)
-- ===========================================================================
CREATE OR REPLACE FUNCTION activities.fn_assessment_list(p_tenant_id UUID, p_branch_id UUID, p_kind TEXT, p_student_id UUID) RETURNS JSONB
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = activities, academics, identity_app, public AS $$
    SELECT COALESCE(jsonb_agg(to_jsonb(r) ORDER BY r.assessed_on DESC, r.created_at DESC), '[]'::jsonb)
    FROM (
        SELECT a.assessment_id, a.kind, a.student_id, s.first_name || ' ' || s.last_name AS student_name, s.enrollment_number,
               a.title, a.assessed_on, a.assessor_user_id, u.full_name AS assessor_name, a.scores, a.overall_score,
               a.current_level, a.target_level, a.result, a.remarks, a.created_at
        FROM activities.assessments a
        JOIN academics.students s ON s.student_id = a.student_id
        LEFT JOIN identity_app.users u ON u.user_id = a.assessor_user_id
        WHERE a.tenant_id = p_tenant_id AND (p_kind IS NULL OR a.kind = p_kind) AND (p_student_id IS NULL OR a.student_id = p_student_id)
          AND activities.student_in_branch(s.student_id, s.branch_id, p_branch_id)
    ) r;
$$;

CREATE OR REPLACE FUNCTION activities.fn_assessment_save(p_tenant_id UUID, p_actor_id UUID, p JSONB) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = activities, public AS $$
DECLARE
    v_id UUID := activities.uid(p, 'assessmentId');
    v_kind TEXT := activities.txt(p, 'kind');
    v_student UUID := activities.uid(p, 'studentId');
    v_title TEXT := activities.txt(p, 'title');
    v_on DATE := COALESCE(activities.dt(p, 'assessedOn'), activities.today(p_tenant_id));
    v_result TEXT := COALESCE(activities.txt(p, 'result'), 'pending');
    v_scores JSONB := COALESCE(p -> 'scores', '[]'::jsonb);
    v_clean JSONB := '[]'::jsonb;
    v JSONB;
    v_skill TEXT;
    v_score NUMERIC;
    v_overall NUMERIC;
BEGIN
    IF v_id IS NOT NULL THEN
        SELECT kind, student_id INTO v_kind, v_student FROM activities.assessments WHERE tenant_id = p_tenant_id AND assessment_id = v_id;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Assessment not found.' USING ERRCODE = 'P0002';
        END IF;
    END IF;
    PERFORM activities.ensure(v_kind IN ('skill', 'belt-grading', 'grade-exam', 'practice', 'video', 'portfolio'), 'Unknown assessment type.');
    PERFORM activities.ensure(v_student IS NOT NULL, 'Choose a student.');
    -- A saved assessment can still be corrected after the student has left
    IF v_id IS NULL THEN
        PERFORM activities.active_student(p_tenant_id, v_student);
    END IF;
    PERFORM activities.ensure(length(COALESCE(activities.txt(p, 'remarks'), '')) <= 500, 'Remarks must be at most 500 characters.');
    PERFORM activities.ensure(v_title IS NOT NULL AND length(v_title) BETWEEN 2 AND 160, 'Title must be 2–160 characters.');
    -- A grade exam can be booked ahead (board exams are registered weeks before) and stays Pending until it is taken (QA BUG-C03)
    IF v_kind = 'grade-exam' AND v_on > activities.today(p_tenant_id) THEN
        PERFORM activities.ensure(v_on <= activities.today(p_tenant_id) + 365, 'An exam can be booked at most one year ahead.');
        PERFORM activities.ensure(v_result = 'pending', 'An upcoming exam stays Pending. Record the result once it has taken place.');
    ELSE
        PERFORM activities.ensure(v_on <= activities.today(p_tenant_id), 'Assessment date cannot be in the future.');
    END IF;
    PERFORM activities.ensure(v_on >= activities.today(p_tenant_id) - 730, 'Assessment date cannot be more than 2 years ago.');
    PERFORM activities.ensure(v_result IN ('pending', 'pass', 'fail', 'reviewed'), 'Result must be pending, pass, fail or reviewed.');
    PERFORM activities.ensure(length(COALESCE(activities.txt(p, 'currentLevel'), '')) <= 60 AND length(COALESCE(activities.txt(p, 'targetLevel'), '')) <= 60,
        'Levels must be at most 60 characters.');
    PERFORM activities.ensure(jsonb_typeof(v_scores) = 'array', 'scores must be a list.');
    PERFORM activities.ensure(jsonb_array_length(v_scores) <= 20, 'At most 20 skills can be scored.');

    FOR v IN SELECT * FROM jsonb_array_elements(v_scores) LOOP
        v_skill := activities.txt(v, 'skill');
        v_score := activities.num(v, 'score');
        PERFORM activities.ensure(v_skill IS NOT NULL AND length(v_skill) <= 60, 'Each skill needs a name (up to 60 characters).');
        PERFORM activities.ensure(v_score IS NOT NULL AND v_score BETWEEN 1 AND 10, format('Score for "%s" must be 1–10.', v_skill));
        PERFORM activities.ensure(v_score = round(v_score, 1), format('Score for "%s" can have one decimal at most.', v_skill));
        PERFORM activities.ensure(NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_clean) c WHERE lower(c ->> 'skill') = lower(v_skill)),
            format('"%s" is scored twice.', v_skill));
        v_clean := v_clean || jsonb_build_array(jsonb_build_object('skill', v_skill, 'score', v_score));
    END LOOP;
    IF v_kind = 'skill' THEN
        PERFORM activities.ensure(jsonb_array_length(v_clean) >= 1, 'Score at least one skill.');
    END IF;
    IF v_kind <> 'practice' AND EXISTS (SELECT 1 FROM activities.assessments WHERE tenant_id = p_tenant_id AND student_id = v_student AND kind = v_kind
               AND lower(title) = lower(v_title) AND assessed_on = v_on AND assessment_id IS DISTINCT FROM v_id) THEN
        RAISE EXCEPTION '"%" is already recorded for this student on that date.', v_title USING ERRCODE = '23505';
    END IF;
    SELECT round(AVG((c ->> 'score')::numeric), 1) INTO v_overall FROM jsonb_array_elements(v_clean) c;

    IF v_id IS NULL THEN
        INSERT INTO activities.assessments (tenant_id, student_id, kind, title, assessed_on, assessor_user_id, scores, overall_score,
                                            current_level, target_level, result, remarks)
        VALUES (p_tenant_id, v_student, v_kind, v_title, v_on, p_actor_id, v_clean, v_overall,
                activities.txt(p, 'currentLevel'), activities.txt(p, 'targetLevel'), v_result, activities.txt(p, 'remarks'))
        RETURNING assessment_id INTO v_id;
        PERFORM activities.log(p_tenant_id, p_actor_id, 'assessment.created', 'assessment', v_id, jsonb_build_object('kind', v_kind, 'title', v_title));
    ELSE
        UPDATE activities.assessments SET title = v_title, assessed_on = v_on, scores = v_clean, overall_score = v_overall,
               current_level = activities.txt(p, 'currentLevel'), target_level = activities.txt(p, 'targetLevel'),
               result = v_result, remarks = activities.txt(p, 'remarks'), updated_at = clock_timestamp()
        WHERE assessment_id = v_id;
        PERFORM activities.log(p_tenant_id, p_actor_id, 'assessment.updated', 'assessment', v_id, jsonb_build_object('result', v_result));
    END IF;
    RETURN jsonb_build_object('assessment_id', v_id, 'overall_score', v_overall);
END;
$$;

CREATE OR REPLACE FUNCTION activities.fn_assessment_delete(p_tenant_id UUID, p_actor_id UUID, p_assessment_id UUID) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = activities, public AS $$
BEGIN
    DELETE FROM activities.assessments WHERE tenant_id = p_tenant_id AND assessment_id = p_assessment_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Assessment not found.' USING ERRCODE = 'P0002';
    END IF;
    PERFORM activities.log(p_tenant_id, p_actor_id, 'assessment.deleted', 'assessment', p_assessment_id, '{}'::jsonb);
    RETURN jsonb_build_object('deleted', true);
END;
$$;

-- ===========================================================================
-- INVENTORY (equipment, uniforms, costumes, instruments, kits)
-- ===========================================================================
CREATE OR REPLACE FUNCTION activities.fn_inventory_list(p_tenant_id UUID, p_branch_id UUID, p_kind TEXT) RETURNS JSONB
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = activities, academics, identity_app, public AS $$
    SELECT COALESCE(jsonb_agg(to_jsonb(r) ORDER BY r.name, r.size_spec), '[]'::jsonb)
    FROM (
        SELECT i.item_id, i.kind, i.name, i.category, i.size_spec, i.total_quantity, i.unit_cost, i.condition, i.notes, i.branch_id,
               COALESCE(o.issued, 0) AS issued_quantity,
               i.total_quantity - COALESCE(o.issued, 0) AS available_quantity,
               COALESCE((SELECT jsonb_agg(jsonb_build_object(
                            'issue_id', x.issue_id, 'student_id', x.student_id, 'staff_user_id', x.staff_user_id,
                            'student_name', COALESCE(s.first_name || ' ' || s.last_name, u.full_name), 'enrollment_number', s.enrollment_number, 'quantity', x.quantity, 'issued_on', x.issued_on,
                            'due_on', x.due_on, 'is_overdue', x.due_on IS NOT NULL AND x.due_on < activities.today(p_tenant_id))
                          ORDER BY x.issued_on)
                         FROM activities.inventory_issues x LEFT JOIN academics.students s ON s.student_id = x.student_id
                         LEFT JOIN identity_app.users u ON u.user_id = x.staff_user_id
                         WHERE x.item_id = i.item_id AND x.status = 'issued'), '[]'::jsonb) AS issues,
               COALESCE((SELECT jsonb_agg(jsonb_build_object(
                            'issue_id', h.issue_id, 'student_id', h.student_id, 'staff_user_id', h.staff_user_id, 'student_name', h.holder,
                            'quantity', h.quantity, 'issued_on', h.issued_on, 'returned_on', h.returned_on, 'status', h.status)
                          ORDER BY h.returned_on DESC, h.created_at DESC)
                         FROM (SELECT x.*, COALESCE(s.first_name || ' ' || s.last_name, u.full_name) AS holder
                               FROM activities.inventory_issues x LEFT JOIN academics.students s ON s.student_id = x.student_id
                               LEFT JOIN identity_app.users u ON u.user_id = x.staff_user_id
                               WHERE x.item_id = i.item_id AND x.status <> 'issued' ORDER BY x.returned_on DESC, x.created_at DESC LIMIT 50) h), '[]'::jsonb) AS history,
               (SELECT COALESCE(SUM(quantity), 0) FROM activities.inventory_issues WHERE item_id = i.item_id AND status = 'lost') AS lost_quantity,
               (SELECT COALESCE(SUM(quantity), 0) FROM activities.inventory_issues WHERE item_id = i.item_id AND status = 'damaged') AS damaged_quantity
        FROM activities.inventory_items i
        LEFT JOIN LATERAL (SELECT SUM(quantity) AS issued FROM activities.inventory_issues WHERE item_id = i.item_id AND status = 'issued') o ON TRUE
        WHERE i.tenant_id = p_tenant_id AND (p_kind IS NULL OR i.kind = p_kind)
          AND (p_branch_id IS NULL OR i.branch_id IS NULL OR i.branch_id = p_branch_id)
    ) r;
$$;

CREATE OR REPLACE FUNCTION activities.fn_inventory_item_save(p_tenant_id UUID, p_actor_id UUID, p JSONB) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = activities, public AS $$
DECLARE
    v_id UUID := activities.uid(p, 'itemId');
    v_kind TEXT := activities.txt(p, 'kind');
    v_name TEXT := activities.txt(p, 'name');
    v_size TEXT := activities.txt(p, 'sizeSpec');
    v_total NUMERIC := activities.num(p, 'totalQuantity');
    v_cost NUMERIC := COALESCE(activities.money(p, 'unitCost', 'Unit cost'), 0);
    v_condition TEXT := COALESCE(activities.txt(p, 'condition'), 'good');
    v_branch UUID := activities.uid(p, 'branchId');
    -- Read by the program / batch check below (only events store them)
    v_course UUID := activities.uid(p, 'courseId');
    v_batch UUID := activities.uid(p, 'batchId');
    v_issued INT;
BEGIN
    IF v_id IS NOT NULL THEN
        SELECT kind, CASE WHEN p ? 'branchId' THEN v_branch ELSE branch_id END INTO v_kind, v_branch
          FROM activities.inventory_items WHERE tenant_id = p_tenant_id AND item_id = v_id FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Item not found.' USING ERRCODE = 'P0002';
        END IF;
    END IF;
    PERFORM activities.ensure(v_kind IN ('equipment', 'uniform', 'costume', 'instrument', 'kit'), 'Unknown inventory type.');
    PERFORM activities.ensure(v_name IS NOT NULL AND length(v_name) BETWEEN 2 AND 120, 'Item name must be 2–120 characters.');
    PERFORM activities.ensure(length(COALESCE(v_size, '')) <= 80 AND length(COALESCE(activities.txt(p, 'category'), '')) <= 80,
        'Category and size must be at most 80 characters.');
    PERFORM activities.ensure(v_total IS NOT NULL AND v_total = trunc(v_total) AND v_total BETWEEN 0 AND 100000, 'Quantity must be a whole number from 0 to 1,00,000.');
    PERFORM activities.ensure(v_cost BETWEEN 0 AND 10000000, 'Unit cost must be between 0 and 1,00,00,000.');
    PERFORM activities.ensure(v_condition IN ('new', 'good', 'fair', 'damaged'), 'Condition must be new, good, fair or damaged.');
    PERFORM activities.ensure(length(COALESCE(activities.txt(p, 'notes'), '')) <= 500, 'Notes must be at most 500 characters.');
    PERFORM activities.check_branch(p_tenant_id, v_branch);
    IF v_course IS NOT NULL AND NOT EXISTS (SELECT 1 FROM academics.courses WHERE tenant_id = p_tenant_id AND course_id = v_course) THEN
        RAISE EXCEPTION 'Program / course not found.' USING ERRCODE = 'P0002';
    END IF;
    IF v_batch IS NOT NULL THEN
        IF NOT EXISTS (SELECT 1 FROM academics.batches WHERE tenant_id = p_tenant_id AND batch_id = v_batch) THEN
            RAISE EXCEPTION 'Batch not found.' USING ERRCODE = 'P0002';
        END IF;
        IF v_course IS NOT NULL AND EXISTS (SELECT 1 FROM academics.batches WHERE batch_id = v_batch AND course_id <> v_course) THEN
            RAISE EXCEPTION 'Selected batch does not belong to the selected program / course.' USING ERRCODE = '22023';
        END IF;
        IF v_branch IS NOT NULL AND EXISTS (SELECT 1 FROM academics.batches WHERE batch_id = v_batch AND branch_id IS NOT NULL AND branch_id <> v_branch) THEN
            RAISE EXCEPTION 'Selected batch belongs to another branch.' USING ERRCODE = '22023';
        END IF;
    END IF;
    IF EXISTS (SELECT 1 FROM activities.inventory_items WHERE tenant_id = p_tenant_id AND kind = v_kind AND lower(name) = lower(v_name)
               AND activities.same_place(branch_id, v_branch) AND lower(COALESCE(size_spec, '')) = lower(COALESCE(v_size, '')) AND item_id IS DISTINCT FROM v_id) THEN
        RAISE EXCEPTION '"%"% is already in the inventory. Update its quantity instead.', v_name, COALESCE(' (' || v_size || ')', '') USING ERRCODE = '23505';
    END IF;

    IF v_id IS NULL THEN
        INSERT INTO activities.inventory_items (tenant_id, branch_id, kind, name, category, size_spec, total_quantity, unit_cost, condition, notes)
        VALUES (p_tenant_id, v_branch, v_kind, v_name, activities.txt(p, 'category'), v_size, v_total::int, v_cost, v_condition, activities.txt(p, 'notes'))
        RETURNING item_id INTO v_id;
        PERFORM activities.log(p_tenant_id, p_actor_id, 'inventory.created', 'inventory_item', v_id, jsonb_build_object('name', v_name, 'quantity', v_total));
    ELSE
        SELECT COALESCE(SUM(quantity), 0) INTO v_issued FROM activities.inventory_issues WHERE item_id = v_id AND status = 'issued';
        PERFORM activities.ensure(v_total >= v_issued, format('%s are issued right now; quantity cannot be lower than that.', v_issued));
        UPDATE activities.inventory_items SET name = v_name, category = activities.txt(p, 'category'), size_spec = v_size,
               total_quantity = v_total::int, unit_cost = v_cost, condition = v_condition, notes = activities.txt(p, 'notes'), branch_id = v_branch
        WHERE item_id = v_id;
        PERFORM activities.log(p_tenant_id, p_actor_id, 'inventory.updated', 'inventory_item', v_id, jsonb_build_object('quantity', v_total));
    END IF;
    RETURN jsonb_build_object('item_id', v_id);
END;
$$;

CREATE OR REPLACE FUNCTION activities.fn_inventory_issue(p_tenant_id UUID, p_actor_id UUID, p JSONB) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = activities, public AS $$
DECLARE
    i activities.inventory_items%ROWTYPE;
    v_item UUID := activities.uid(p, 'itemId');
    v_student UUID := activities.uid(p, 'studentId');
    v_staff UUID := activities.uid(p, 'staffUserId');
    v_qty NUMERIC := COALESCE(activities.num(p, 'quantity'), 1);
    v_due DATE := activities.dt(p, 'dueOn');
    v_available INT;
    v_id UUID;
    v_name TEXT;
BEGIN
    PERFORM activities.ensure(v_item IS NOT NULL, 'Choose an item.');
    SELECT * INTO i FROM activities.inventory_items WHERE tenant_id = p_tenant_id AND item_id = v_item FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Item not found.' USING ERRCODE = 'P0002';
    END IF;
    PERFORM activities.ensure(num_nonnulls(v_student, v_staff) = 1, 'Choose who receives the item.');
    IF v_staff IS NOT NULL THEN
        -- Staff of this academy, of the item's branch or of all branches
        SELECT u.full_name INTO v_name FROM tenant.memberships m JOIN identity_app.users u ON u.user_id = m.user_id
        WHERE m.tenant_id = p_tenant_id AND m.user_id = v_staff AND m.is_active AND m.role <> 'Guardian'
          AND (m.branch_id IS NULL OR i.branch_id IS NULL OR m.branch_id = i.branch_id) LIMIT 1;
        IF v_name IS NULL THEN
            RAISE EXCEPTION 'Choose a staff member of this item''s branch.' USING ERRCODE = '22023';
        END IF;
    ELSE
        v_name := activities.active_student(p_tenant_id, v_student);
    END IF;
    PERFORM activities.ensure(length(COALESCE(activities.txt(p, 'notes'), '')) <= 500, 'Notes must be at most 500 characters.');
    PERFORM activities.ensure(v_qty = trunc(v_qty) AND v_qty BETWEEN 1 AND 1000, 'Quantity must be a whole number from 1 to 1,000.');
    PERFORM activities.ensure(i.condition <> 'damaged', i.name || ' is marked damaged and cannot be issued.');
    SELECT i.total_quantity - COALESCE(SUM(quantity), 0) INTO v_available FROM activities.inventory_issues WHERE item_id = v_item AND status = 'issued';
    PERFORM activities.ensure(v_qty <= v_available, format('Only %s %s available.', v_available, i.name));
    PERFORM activities.ensure(v_due IS NULL OR v_due >= activities.today(p_tenant_id), 'Return date cannot be in the past.');
    PERFORM activities.ensure(v_due IS NULL OR v_due <= activities.today(p_tenant_id) + 730, 'Return date cannot be more than 2 years ahead.');

    INSERT INTO activities.inventory_issues (tenant_id, item_id, student_id, staff_user_id, quantity, issued_on, due_on, notes, created_by)
    VALUES (p_tenant_id, v_item, v_student, v_staff, v_qty::int, activities.today(p_tenant_id), v_due, activities.txt(p, 'notes'), p_actor_id)
    RETURNING issue_id INTO v_id;
    PERFORM activities.log(p_tenant_id, p_actor_id, 'inventory.issued', 'inventory_issue', v_id, jsonb_build_object('item', i.name, 'to', v_name, 'quantity', v_qty));
    RETURN jsonb_build_object('issue_id', v_id, 'available_quantity', v_available - v_qty::int);
END;
$$;

-- Closes an issue as returned, lost or damaged (lost and damaged stock is written off the total). With p_quantity only
-- that many are closed and the rest stays issued.
DROP FUNCTION IF EXISTS activities.fn_inventory_return(UUID, UUID, UUID, TEXT);
CREATE OR REPLACE FUNCTION activities.fn_inventory_return(p_tenant_id UUID, p_actor_id UUID, p_issue_id UUID, p_status TEXT, p_quantity INT DEFAULT NULL) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = activities, public AS $$
DECLARE
    x activities.inventory_issues%ROWTYPE;
    v_qty INT;
BEGIN
    PERFORM activities.ensure(p_status IN ('returned', 'lost', 'damaged'), 'Status must be returned, lost or damaged.');
    SELECT * INTO x FROM activities.inventory_issues WHERE tenant_id = p_tenant_id AND issue_id = p_issue_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Issued item not found.' USING ERRCODE = 'P0002';
    END IF;
    PERFORM activities.ensure(x.status = 'issued', 'This item was already marked ' || x.status || '.');
    v_qty := COALESCE(p_quantity, x.quantity);
    PERFORM activities.ensure(v_qty BETWEEN 1 AND x.quantity, format('Quantity must be 1–%s.', x.quantity));
    IF v_qty < x.quantity THEN
        UPDATE activities.inventory_issues SET quantity = quantity - v_qty WHERE issue_id = p_issue_id;
        INSERT INTO activities.inventory_issues (tenant_id, item_id, student_id, staff_user_id, quantity, issued_on, due_on, returned_on, status, notes, created_by)
        VALUES (x.tenant_id, x.item_id, x.student_id, x.staff_user_id, v_qty, x.issued_on, x.due_on, GREATEST(activities.today(p_tenant_id), x.issued_on), p_status, x.notes, x.created_by);
    ELSE
        UPDATE activities.inventory_issues SET status = p_status, returned_on = GREATEST(activities.today(p_tenant_id), x.issued_on) WHERE issue_id = p_issue_id;
    END IF;
    IF p_status IN ('lost', 'damaged') THEN
        UPDATE activities.inventory_items SET total_quantity = total_quantity - v_qty WHERE item_id = x.item_id;
    END IF;
    PERFORM activities.log(p_tenant_id, p_actor_id, 'inventory.' || p_status, 'inventory_issue', p_issue_id, jsonb_build_object('quantity', v_qty, 'of', x.quantity));
    RETURN jsonb_build_object('issue_id', p_issue_id, 'status', p_status, 'quantity', v_qty, 'still_issued', x.quantity - v_qty);
END;
$$;

CREATE OR REPLACE FUNCTION activities.fn_inventory_item_delete(p_tenant_id UUID, p_actor_id UUID, p_item_id UUID) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = activities, public AS $$
DECLARE v_name TEXT;
BEGIN
    SELECT name INTO v_name FROM activities.inventory_items WHERE tenant_id = p_tenant_id AND item_id = p_item_id FOR UPDATE;
    IF v_name IS NULL THEN
        RAISE EXCEPTION 'Item not found.' USING ERRCODE = 'P0002';
    END IF;
    PERFORM activities.ensure(NOT EXISTS (SELECT 1 FROM activities.inventory_issues WHERE item_id = p_item_id AND status = 'issued'),
        v_name || ' is still issued to someone. Record the return first.');
    DELETE FROM activities.inventory_items WHERE item_id = p_item_id;
    PERFORM activities.log(p_tenant_id, p_actor_id, 'inventory.deleted', 'inventory_item', p_item_id, jsonb_build_object('name', v_name));
    RETURN jsonb_build_object('deleted', true);
END;
$$;

-- ===========================================================================
-- Branch of a module record, for branch-scope checks in the API (NULL = all branches)
-- ===========================================================================
CREATE OR REPLACE FUNCTION activities.fn_record_branch(p_tenant_id UUID, p_entity TEXT, p_id UUID) RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = activities, academics, public AS $$
DECLARE v_found BOOLEAN := FALSE; v_branch UUID;
BEGIN
    IF p_entity = 'team' THEN
        SELECT TRUE, branch_id INTO v_found, v_branch FROM activities.teams WHERE tenant_id = p_tenant_id AND team_id = p_id;
    ELSIF p_entity = 'event' THEN
        SELECT TRUE, branch_id INTO v_found, v_branch FROM activities.events WHERE tenant_id = p_tenant_id AND event_id = p_id;
    ELSIF p_entity = 'facility' THEN
        SELECT TRUE, branch_id INTO v_found, v_branch FROM activities.facilities WHERE tenant_id = p_tenant_id AND facility_id = p_id;
    ELSIF p_entity = 'booking' THEN
        SELECT TRUE, f.branch_id INTO v_found, v_branch FROM activities.facility_bookings k
        JOIN activities.facilities f ON f.facility_id = k.facility_id WHERE k.tenant_id = p_tenant_id AND k.booking_id = p_id;
    ELSIF p_entity = 'item' THEN
        SELECT TRUE, branch_id INTO v_found, v_branch FROM activities.inventory_items WHERE tenant_id = p_tenant_id AND item_id = p_id;
    ELSIF p_entity = 'issue' THEN
        SELECT TRUE, i.branch_id INTO v_found, v_branch FROM activities.inventory_issues x
        JOIN activities.inventory_items i ON i.item_id = x.item_id WHERE x.tenant_id = p_tenant_id AND x.issue_id = p_id;
    ELSIF p_entity = 'membership' THEN
        SELECT TRUE, student_id INTO v_found, v_branch FROM activities.memberships WHERE tenant_id = p_tenant_id AND membership_id = p_id;
        RETURN jsonb_build_object('found', COALESCE(v_found, FALSE), 'student_id', v_branch);
    ELSIF p_entity = 'assessment' THEN
        SELECT TRUE, student_id INTO v_found, v_branch FROM activities.assessments WHERE tenant_id = p_tenant_id AND assessment_id = p_id;
        RETURN jsonb_build_object('found', COALESCE(v_found, FALSE), 'student_id', v_branch);
    ELSE
        RAISE EXCEPTION 'Unknown record type.' USING ERRCODE = '22023';
    END IF;
    RETURN jsonb_build_object('found', COALESCE(v_found, FALSE), 'branch_id', v_branch);
END;
$$;

-- ===========================================================================
-- ANALYTICS: one summary of every category module for dashboards and reports
-- ===========================================================================
CREATE OR REPLACE FUNCTION activities.fn_activity_summary(p_tenant_id UUID, p_branch_id UUID) RETURNS JSONB
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = activities, academics, public AS $$
    WITH
    stu AS (
        SELECT student_id, first_name || ' ' || last_name AS name, status FROM academics.students
        WHERE tenant_id = p_tenant_id AND activities.student_in_branch(student_id, branch_id, p_branch_id)
    ),
    mem AS (
        SELECT m.*, s.name AS student_name,
               CASE WHEN m.status = 'cancelled' THEN 'cancelled' WHEN m.status = 'paused' THEN 'paused'
                    WHEN m.end_date < activities.today(p_tenant_id) THEN 'expired' WHEN m.start_date > activities.today(p_tenant_id) THEN 'upcoming'
                    WHEN m.end_date <= activities.today(p_tenant_id) + 7 THEN 'expiring' ELSE 'active' END AS state
        FROM activities.memberships m JOIN stu s ON s.student_id = m.student_id
        WHERE m.tenant_id = p_tenant_id AND s.status NOT IN ('withdrawn', 'completed')
    ),
    ev AS (
        SELECT e.event_id, e.kind, e.title, e.event_date, e.start_time, e.venue, e.opponent, e.capacity, e.status, e.our_score, e.opponent_score, e.result,
               COALESCE(t.name, e.team_name) AS team_name FROM activities.events e LEFT JOIN activities.teams t ON t.team_id = e.team_id
        WHERE e.tenant_id = p_tenant_id AND (p_branch_id IS NULL OR e.branch_id IS NULL OR e.branch_id = p_branch_id)
    ),
    fac AS (
        SELECT * FROM activities.facilities
        WHERE tenant_id = p_tenant_id AND (p_branch_id IS NULL OR branch_id IS NULL OR branch_id = p_branch_id)
    ),
    bk AS (
        SELECT k.*, EXTRACT(EPOCH FROM (k.end_time - k.start_time)) / 3600.0 AS hours
        FROM activities.facility_bookings k JOIN fac f ON f.facility_id = k.facility_id
        WHERE k.status = 'booked'
    ),
    inv AS (
        SELECT i.*, COALESCE((SELECT SUM(quantity) FROM activities.inventory_issues x WHERE x.item_id = i.item_id AND x.status = 'issued'), 0) AS issued
        FROM activities.inventory_items i
        WHERE i.tenant_id = p_tenant_id AND (p_branch_id IS NULL OR i.branch_id IS NULL OR i.branch_id = p_branch_id)
    ),
    asm AS (
        SELECT a.*, s.name AS student_name FROM activities.assessments a JOIN stu s ON s.student_id = a.student_id
        WHERE a.tenant_id = p_tenant_id
    ),
    months AS (
        SELECT (date_trunc('month', activities.today(p_tenant_id)) - make_interval(months => n))::date AS month_start FROM generate_series(5, 0, -1) n
    )
    SELECT jsonb_build_object(
        'memberships', jsonb_build_object(
            'active', (SELECT COUNT(*) FROM mem WHERE state = 'active'),
            'expiring', (SELECT COUNT(*) FROM mem WHERE state = 'expiring'),
            'expired', (SELECT COUNT(*) FROM mem WHERE state = 'expired'),
            'paused', (SELECT COUNT(*) FROM mem WHERE state = 'paused'),
            'upcoming', (SELECT COUNT(*) FROM mem WHERE state = 'upcoming'),
            'cancelled', (SELECT COUNT(*) FROM mem WHERE state = 'cancelled'),
            'active_value', (SELECT COALESCE(SUM(amount), 0) FROM mem WHERE state IN ('active', 'expiring')),
            'new_this_month', (SELECT COUNT(*) FROM mem WHERE created_at >= date_trunc('month', activities.local_now(p_tenant_id))),
            'by_plan', COALESCE((SELECT jsonb_agg(jsonb_build_object('name', plan_name, 'value', n) ORDER BY n DESC)
                                 FROM (SELECT plan_name, COUNT(*) AS n FROM mem WHERE state IN ('active', 'expiring')
                                       GROUP BY plan_name ORDER BY n DESC LIMIT 6) p), '[]'::jsonb),
            'renewals_due', COALESCE((SELECT jsonb_agg(jsonb_build_object('membership_id', membership_id, 'student_name', student_name,
                                          'plan_name', plan_name, 'end_date', end_date, 'days_left', end_date - activities.today(p_tenant_id), 'state', state) ORDER BY end_date)
                                      FROM (SELECT * FROM mem WHERE state IN ('expiring', 'expired') AND end_date >= activities.today(p_tenant_id) - 30
                                            ORDER BY end_date LIMIT 8) r), '[]'::jsonb)
        ),
        'matches', (
            SELECT jsonb_build_object(
                'played', COUNT(*), 'won', COUNT(*) FILTER (WHERE result = 'won'),
                'lost', COUNT(*) FILTER (WHERE result = 'lost'), 'drawn', COUNT(*) FILTER (WHERE result = 'draw'),
                'win_rate', CASE WHEN COUNT(*) > 0 THEN ROUND(COUNT(*) FILTER (WHERE result = 'won') * 100.0 / COUNT(*)) ELSE NULL END,
                'recent', COALESCE((SELECT jsonb_agg(jsonb_build_object('event_id', event_id, 'title', title, 'team_name', team_name, 'opponent', opponent,
                                        'our_score', our_score, 'opponent_score', opponent_score, 'result', result, 'event_date', event_date) ORDER BY event_date DESC)
                                    FROM (SELECT * FROM ev WHERE kind = 'match' AND status = 'completed' ORDER BY event_date DESC LIMIT 5) r), '[]'::jsonb)
            )
            FROM ev WHERE kind = 'match' AND status = 'completed'
        ),
        'events', jsonb_build_object(
            'upcoming', COALESCE((SELECT jsonb_agg(jsonb_build_object('event_id', event_id, 'kind', kind, 'title', title, 'event_date', event_date,
                                      'start_time', start_time, 'venue', venue, 'team_name', team_name, 'opponent', opponent,
                                      'participants', (SELECT COUNT(*) FROM activities.event_participants p WHERE p.event_id = u.event_id), 'capacity', capacity)
                                      ORDER BY event_date, start_time NULLS LAST)
                                  FROM (SELECT * FROM ev WHERE status = 'scheduled' AND event_date >= activities.today(p_tenant_id)
                                        ORDER BY event_date, start_time NULLS LAST LIMIT 30) u), '[]'::jsonb),
            'results_due', (SELECT COUNT(*) FROM ev WHERE status = 'scheduled' AND event_date < activities.today(p_tenant_id)),
            'by_kind', COALESCE((SELECT jsonb_object_agg(kind, jsonb_build_object('scheduled', s, 'completed', c, 'cancelled', x))
                                 FROM (SELECT kind, COUNT(*) FILTER (WHERE status = 'scheduled') s, COUNT(*) FILTER (WHERE status = 'completed') c,
                                              COUNT(*) FILTER (WHERE status = 'cancelled') x FROM ev GROUP BY kind) k), '{}'::jsonb),
            'entries', (SELECT COUNT(*) FROM activities.event_participants p JOIN ev ON ev.event_id = p.event_id),
            'podiums', (SELECT COUNT(*) FROM activities.event_participants p JOIN ev ON ev.event_id = p.event_id
                        WHERE p.result ~* '^(gold|silver|bronze|winner|runner[- ]?up|1st|2nd|3rd|first|second|third)')
        ),
        'facilities', jsonb_build_object(
            'count', (SELECT COUNT(*) FROM fac WHERE is_active),
            'bookings_today', (SELECT COUNT(*) FROM bk WHERE booking_date = activities.today(p_tenant_id)),
            'bookings_next_7_days', (SELECT COUNT(*) FROM bk WHERE booking_date BETWEEN activities.today(p_tenant_id) AND activities.today(p_tenant_id) + 6),
            'bookings_this_month', (SELECT COUNT(*) FROM bk WHERE date_trunc('month', booking_date) = date_trunc('month', activities.today(p_tenant_id))),
            'hours_this_month', (SELECT COALESCE(ROUND(SUM(hours)::numeric, 1), 0) FROM bk WHERE date_trunc('month', booking_date) = date_trunc('month', activities.today(p_tenant_id))),
            'revenue_this_month', (SELECT COALESCE(SUM(amount), 0) FROM bk WHERE date_trunc('month', booking_date) = date_trunc('month', activities.today(p_tenant_id))),
            'utilisation', COALESCE((SELECT jsonb_agg(jsonb_build_object('name', f.name, 'booked_hours', ROUND(COALESCE(u.h, 0)::numeric, 1),
                                         'open_hours', ROUND(EXTRACT(EPOCH FROM (f.close_time - f.open_time)) / 3600.0 * 30, 1),
                                         'rate', ROUND(COALESCE(u.h, 0) * 100.0 / NULLIF(EXTRACT(EPOCH FROM (f.close_time - f.open_time)) / 3600.0 * 30, 0))) ORDER BY u.h DESC NULLS LAST)
                                     FROM fac f LEFT JOIN (SELECT facility_id, SUM(hours) h FROM bk WHERE booking_date BETWEEN activities.today(p_tenant_id) - 29 AND activities.today(p_tenant_id) GROUP BY facility_id) u
                                       ON u.facility_id = f.facility_id WHERE f.is_active), '[]'::jsonb),
            'trend', (SELECT jsonb_agg(jsonb_build_object('month', to_char(m.month_start, 'Mon'),
                                  'bookings', (SELECT COUNT(*) FROM bk WHERE date_trunc('month', booking_date) = m.month_start),
                                  'hours', (SELECT COALESCE(ROUND(SUM(hours)::numeric, 1), 0) FROM bk WHERE date_trunc('month', booking_date) = m.month_start),
                                  'revenue', (SELECT COALESCE(SUM(amount), 0) FROM bk WHERE date_trunc('month', booking_date) = m.month_start))
                              ORDER BY m.month_start) FROM months m)
        ),
        'inventory', jsonb_build_object(
            'items', (SELECT COUNT(*) FROM inv),
            'total_units', (SELECT COALESCE(SUM(total_quantity), 0) FROM inv),
            'issued_units', (SELECT COALESCE(SUM(issued), 0) FROM inv),
            'stock_value', (SELECT COALESCE(SUM(total_quantity * unit_cost), 0) FROM inv),
            'damaged', (SELECT COUNT(*) FROM inv WHERE condition = 'damaged'),
            'overdue', (SELECT COUNT(*) FROM activities.inventory_issues x JOIN inv ON inv.item_id = x.item_id
                        WHERE x.status = 'issued' AND x.due_on < activities.today(p_tenant_id)),
            'out_of_stock', COALESCE((SELECT jsonb_agg(jsonb_build_object('name', name, 'size_spec', size_spec, 'kind', kind, 'total', total_quantity, 'issued', issued) ORDER BY name)
                                      FROM inv WHERE total_quantity - issued <= 0), '[]'::jsonb),
            'overdue_list', COALESCE((SELECT jsonb_agg(jsonb_build_object('item', inv.name, 'student_name', s.name, 'quantity', x.quantity, 'due_on', x.due_on,
                                          'days_overdue', activities.today(p_tenant_id) - x.due_on) ORDER BY x.due_on)
                                      FROM activities.inventory_issues x JOIN inv ON inv.item_id = x.item_id
                                      LEFT JOIN academics.students st ON st.student_id = x.student_id
                                      LEFT JOIN identity_app.users su ON su.user_id = x.staff_user_id
                                      CROSS JOIN LATERAL (SELECT COALESCE(st.first_name || ' ' || st.last_name, su.full_name) AS name) s
                                      WHERE x.status = 'issued' AND x.due_on < activities.today(p_tenant_id)), '[]'::jsonb)
        ),
        'assessments', jsonb_build_object(
            'total', (SELECT COUNT(*) FROM asm),
            'last_30_days', (SELECT COUNT(*) FROM asm WHERE assessed_on >= activities.today(p_tenant_id) - 29),
            'average_score', (SELECT ROUND(AVG(overall_score), 1) FROM asm WHERE overall_score IS NOT NULL AND assessed_on >= activities.today(p_tenant_id) - 89),
            'pass_rate', (SELECT CASE WHEN COUNT(*) FILTER (WHERE result IN ('pass', 'fail')) > 0
                                      THEN ROUND(COUNT(*) FILTER (WHERE result = 'pass') * 100.0 / COUNT(*) FILTER (WHERE result IN ('pass', 'fail'))) END FROM asm),
            'pending', (SELECT COUNT(*) FROM asm WHERE result = 'pending'),
            'trend', (SELECT jsonb_agg(jsonb_build_object('month', to_char(m.month_start, 'Mon'),
                                  'count', (SELECT COUNT(*) FROM asm WHERE date_trunc('month', assessed_on) = m.month_start),
                                  'average', (SELECT ROUND(AVG(overall_score), 1) FROM asm WHERE date_trunc('month', assessed_on) = m.month_start))
                              ORDER BY m.month_start) FROM months m),
            'skills', COALESCE((SELECT jsonb_agg(jsonb_build_object('skill', skill, 'average', avg, 'count', n) ORDER BY avg DESC)
                                FROM (SELECT sc ->> 'skill' AS skill, ROUND(AVG((sc ->> 'score')::numeric), 1) AS avg, COUNT(*) AS n
                                      FROM asm CROSS JOIN LATERAL jsonb_array_elements(asm.scores) sc
                                      WHERE asm.assessed_on >= activities.today(p_tenant_id) - 89 GROUP BY sc ->> 'skill' ORDER BY n DESC LIMIT 8) k), '[]'::jsonb),
            'top_students', COALESCE((SELECT jsonb_agg(jsonb_build_object('student_name', student_name, 'average', avg, 'count', n) ORDER BY avg DESC)
                                      FROM (SELECT student_name, ROUND(AVG(overall_score), 1) AS avg, COUNT(*) AS n FROM asm
                                            WHERE overall_score IS NOT NULL AND assessed_on >= activities.today(p_tenant_id) - 89
                                            GROUP BY student_id, student_name ORDER BY avg DESC LIMIT 5) t), '[]'::jsonb)
        )
    );
$$;
