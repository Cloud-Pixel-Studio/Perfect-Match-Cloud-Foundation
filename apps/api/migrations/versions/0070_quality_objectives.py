# ruff: noqa: S608 -- fixed schema identifiers and audit actions.
"""Versioned quality objectives and measurements for their exact plans."""

from alembic import op

revision = "0070_quality_objectives"
down_revision = "0069_training_acknowledgments"
branch_labels = None
depends_on = None


def _audit_constraint(*, downgrade: bool = False) -> None:
    operator = "AND action NOT IN" if downgrade else "OR action IN"
    op.execute(f"""
DO $$ DECLARE definition text; BEGIN
    SELECT pg_get_constraintdef(oid) INTO STRICT definition FROM pg_constraint
    WHERE conrelid = 'public.audit_events'::regclass AND conname = 'audit_events_action_check';
    ALTER TABLE public.audit_events DROP CONSTRAINT audit_events_action_check;
    definition := left(definition, length(definition) - 1)
        || ' {operator} (''quality_objective.created'', ''quality_objective.revised'', '
        || '''quality_objective.measured''))';
    EXECUTE 'ALTER TABLE public.audit_events ADD CONSTRAINT audit_events_action_check '
        || definition;
END $$;
""")


def upgrade() -> None:
    _audit_constraint()
    op.execute("""
CREATE TABLE public.qms_quality_objective_plans (
    id uuid PRIMARY KEY,
    tenant_id uuid NOT NULL,
    unit_id uuid NOT NULL,
    objective_id uuid NOT NULL,
    row_version integer NOT NULL CHECK (row_version > 0),
    code varchar(32) NOT NULL CHECK (code ~ '^[A-Z0-9][A-Z0-9_-]{0,31}$'),
    title varchar(160) NOT NULL CHECK (length(btrim(title)) > 0),
    indicator varchar(160) NOT NULL CHECK (length(btrim(indicator)) > 0),
    measurement_unit varchar(32) NOT NULL CHECK (length(btrim(measurement_unit)) > 0),
    baseline numeric(16, 4) NOT NULL CHECK (baseline <> 'NaN'::numeric),
    target numeric(16, 4) NOT NULL CHECK (target <> 'NaN'::numeric),
    direction varchar(8) NOT NULL CHECK (direction IN ('at_least', 'at_most')),
    owner_user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
    owner_name varchar(160) NOT NULL,
    alignment varchar(1200) NOT NULL CHECK (length(btrim(alignment)) > 0),
    actions varchar(1200) NOT NULL CHECK (length(btrim(actions)) > 0),
    resources varchar(1200) NOT NULL CHECK (length(btrim(resources)) > 0),
    evaluation varchar(1200) NOT NULL CHECK (length(btrim(evaluation)) > 0),
    communication varchar(1200) NOT NULL CHECK (length(btrim(communication)) > 0),
    due_on date NOT NULL,
    status varchar(8) NOT NULL CHECK (status IN ('active', 'retired')),
    created_by_user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
    created_at timestamptz NOT NULL,
    UNIQUE (tenant_id, unit_id, objective_id, row_version),
    UNIQUE (tenant_id, unit_id, code, row_version),
    UNIQUE (id, tenant_id, unit_id, objective_id),
    FOREIGN KEY (unit_id, tenant_id) REFERENCES public.organization_units(id, tenant_id)
        ON DELETE RESTRICT
);
CREATE TABLE public.qms_quality_objective_measurements (
    id uuid PRIMARY KEY,
    tenant_id uuid NOT NULL,
    unit_id uuid NOT NULL,
    objective_id uuid NOT NULL,
    plan_id uuid NOT NULL,
    measured_on date NOT NULL,
    value numeric(16, 4) NOT NULL CHECK (value <> 'NaN'::numeric),
    notes varchar(1200) NOT NULL,
    created_by_user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
    created_at timestamptz NOT NULL,
    FOREIGN KEY (plan_id, tenant_id, unit_id, objective_id)
        REFERENCES public.qms_quality_objective_plans(id, tenant_id, unit_id, objective_id)
        ON DELETE RESTRICT
);
CREATE INDEX quality_objective_measurement_timeline ON public.qms_quality_objective_measurements
    (tenant_id, unit_id, objective_id, measured_on DESC, created_at DESC, id);
""")
    for table in ("qms_quality_objective_plans", "qms_quality_objective_measurements"):
        op.execute(f"""
REVOKE ALL ON public.{table} FROM PUBLIC, pmcloud_app;
GRANT SELECT, INSERT ON public.{table} TO pmcloud_app;
ALTER TABLE public.{table} ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.{table} FORCE ROW LEVEL SECURITY;
CREATE POLICY quality_objective_read ON public.{table} FOR SELECT TO pmcloud_app USING (
    tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid
    AND public.qms_has_capability('context.read', unit_id)
);
CREATE POLICY quality_objective_create ON public.{table} FOR INSERT TO pmcloud_app WITH CHECK (
    tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid
    AND public.qms_has_capability('context.read', unit_id)
    AND public.qms_has_capability('context.manage', unit_id)
    AND created_by_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid
);
""")
    op.execute("""
CREATE FUNCTION public.guard_quality_objective() RETURNS trigger LANGUAGE plpgsql
SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    previous public.qms_quality_objective_plans%ROWTYPE;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('quality-objective:' || NEW.objective_id, 0));
    SELECT * INTO previous FROM public.qms_quality_objective_plans
    WHERE tenant_id = NEW.tenant_id AND unit_id = NEW.unit_id AND objective_id = NEW.objective_id
    ORDER BY row_version DESC LIMIT 1;
    IF TG_TABLE_NAME = 'qms_quality_objective_plans' THEN
        IF NEW.row_version <> COALESCE(previous.row_version, 0) + 1
           OR (previous.id IS NOT NULL AND NEW.code <> previous.code)
           OR (previous.id IS NULL AND NEW.status <> 'active') THEN
            RAISE EXCEPTION 'quality objective plan history changed' USING ERRCODE = '23514';
        END IF;
        SELECT display_name INTO NEW.owner_name FROM public.organization_member_directory()
        WHERE user_id = NEW.owner_user_id;
        IF NOT FOUND AND NEW.status = 'retired' AND NEW.owner_user_id = previous.owner_user_id THEN
            NEW.owner_name := previous.owner_name;
        ELSIF NOT FOUND THEN
            RAISE EXCEPTION 'objective owner must have active membership' USING ERRCODE = '23514';
        END IF;
    ELSIF previous.id IS DISTINCT FROM NEW.plan_id OR previous.status <> 'active'
          OR NEW.measured_on > (clock_timestamp() AT TIME ZONE 'UTC')::date THEN
        RAISE EXCEPTION 'measurement requires the current active plan and a valid date'
            USING ERRCODE = '23514';
    END IF;
    NEW.created_at := clock_timestamp();
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.guard_quality_objective() FROM PUBLIC, pmcloud_app;
CREATE TRIGGER quality_objective_plan_guard BEFORE INSERT ON public.qms_quality_objective_plans
    FOR EACH ROW EXECUTE FUNCTION public.guard_quality_objective();
CREATE TRIGGER quality_objective_measurement_guard
    BEFORE INSERT ON public.qms_quality_objective_measurements
    FOR EACH ROW EXECUTE FUNCTION public.guard_quality_objective();
""")


def downgrade() -> None:
    op.execute("""
LOCK TABLE public.qms_quality_objective_plans, public.qms_quality_objective_measurements
    IN ACCESS EXCLUSIVE MODE;
CREATE POLICY quality_objective_downgrade ON public.qms_quality_objective_plans
    FOR SELECT TO CURRENT_USER USING (true);
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM public.qms_quality_objective_plans) THEN
        RAISE EXCEPTION 'cannot discard quality objective history' USING ERRCODE = '55000';
    END IF;
END $$;
DROP TABLE public.qms_quality_objective_measurements, public.qms_quality_objective_plans;
DROP FUNCTION public.guard_quality_objective();
""")
    _audit_constraint(downgrade=True)
