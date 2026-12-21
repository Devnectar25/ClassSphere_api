-- 036: Expense tracker and staff salaries (payroll). Idempotent.
--
-- billing.expenses          money the academy spends (rent, utilities, equipment, salaries, …), per branch or academy-wide
-- tenant.staff_salaries     a staff member's salary structure; one current row per membership, older rows kept as history
-- billing.salary_payouts    one payslip per staff member and month: gross, allowances, deductions, net, paid status.
--                           Paying a payout records it as an expense (category 'Salaries') so the tracker shows payroll.

CREATE TABLE IF NOT EXISTS billing.expenses (
    expense_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenant.organizations(tenant_id) ON DELETE CASCADE,
    branch_id UUID REFERENCES tenant.branches(branch_id) ON DELETE SET NULL,
    category VARCHAR(60) NOT NULL CHECK (length(btrim(category)) >= 2),
    title VARCHAR(160) NOT NULL CHECK (length(btrim(title)) >= 2),
    amount NUMERIC(12, 2) NOT NULL CHECK (amount > 0),
    expense_date DATE NOT NULL,
    payment_method VARCHAR(30) NOT NULL DEFAULT 'Cash',
    vendor VARCHAR(120),
    reference VARCHAR(80),
    notes TEXT,
    source VARCHAR(20) NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'payroll')),
    is_void BOOLEAN NOT NULL DEFAULT FALSE,
    void_reason VARCHAR(200),
    created_by UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS idx_expenses_tenant_date ON billing.expenses (tenant_id, expense_date DESC);

CREATE TABLE IF NOT EXISTS tenant.staff_salaries (
    salary_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenant.organizations(tenant_id) ON DELETE CASCADE,
    membership_id UUID NOT NULL REFERENCES tenant.memberships(membership_id) ON DELETE CASCADE,
    pay_type VARCHAR(20) NOT NULL DEFAULT 'monthly' CHECK (pay_type IN ('monthly', 'hourly', 'per_session')),
    base_amount NUMERIC(12, 2) NOT NULL CHECK (base_amount >= 0),
    -- [{ "name": "HRA", "amount": 2000 }]
    allowances JSONB NOT NULL DEFAULT '[]'::jsonb,
    deductions JSONB NOT NULL DEFAULT '[]'::jsonb,
    effective_from DATE NOT NULL,
    payment_method VARCHAR(30) NOT NULL DEFAULT 'Bank Transfer',
    notes VARCHAR(500),
    is_current BOOLEAN NOT NULL DEFAULT TRUE,
    created_by UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_staff_salary_current ON tenant.staff_salaries (membership_id) WHERE is_current;

CREATE TABLE IF NOT EXISTS billing.salary_payouts (
    payout_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenant.organizations(tenant_id) ON DELETE CASCADE,
    membership_id UUID NOT NULL REFERENCES tenant.memberships(membership_id) ON DELETE CASCADE,
    salary_id UUID REFERENCES tenant.staff_salaries(salary_id) ON DELETE SET NULL,
    branch_id UUID REFERENCES tenant.branches(branch_id) ON DELETE SET NULL,
    period_month DATE NOT NULL CHECK (period_month = date_trunc('month', period_month)::date),
    units NUMERIC(8, 2),                       -- hours or sessions for hourly / per-session pay
    gross_amount NUMERIC(12, 2) NOT NULL CHECK (gross_amount >= 0),
    allowances JSONB NOT NULL DEFAULT '[]'::jsonb,
    deductions JSONB NOT NULL DEFAULT '[]'::jsonb,
    net_amount NUMERIC(12, 2) NOT NULL CHECK (net_amount >= 0),
    status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'cancelled')),
    paid_on DATE,
    payment_method VARCHAR(30),
    reference VARCHAR(80),
    notes VARCHAR(500),
    expense_id UUID REFERENCES billing.expenses(expense_id) ON DELETE SET NULL,
    created_by UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_salary_payout_month ON billing.salary_payouts (membership_id, period_month) WHERE status <> 'cancelled';
CREATE INDEX IF NOT EXISTS idx_salary_payouts_tenant_month ON billing.salary_payouts (tenant_id, period_month);
