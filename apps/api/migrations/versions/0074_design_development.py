# ruff: noqa: S608 -- SQL interpolation is limited to fixed migration constants.
"""Keep reviewed design and development baselines and controlled changes."""

from alembic import op

revision = "0074_design_development"
down_revision = "0073_operational_releases"
branch_labels = None
depends_on = None

CAPABILITIES = tuple(f"design_development.{key}" for key in ("read", "manage", "approve"))
ACTIONS = tuple(
    f"design_development.{key}" for key in ("created", "revised", "approved", "returned")
)


def _extend_constraints(*, downgrade: bool = False) -> None:
    operator = "AND" if downgrade else "OR"
    membership = "NOT IN" if downgrade else "IN"
    for table, column, values in (
        ("qms_access_grants", "capability", CAPABILITIES),
        ("audit_events", "action", ACTIONS),
    ):
        entries = ",".join(f"''{value}''" for value in values)
        constraint = f"{table}_{column}_check"
        op.execute(f"""
DO $$ DECLARE definition text; BEGIN
    SELECT pg_get_constraintdef(oid) INTO STRICT definition FROM pg_constraint
    WHERE conrelid='public.{table}'::regclass AND conname='{constraint}';
    ALTER TABLE public.{table} DROP CONSTRAINT {constraint};
    definition := left(definition, length(definition) - 1)
        || ' {operator} {column} {membership} ({entries}))';
    EXECUTE 'ALTER TABLE public.{table} ADD CONSTRAINT {constraint} ' || definition;
END $$;
""")
    base = "''customer_requirements.read'',''product_releases.read''"
    expanded = f"{base},''design_development.read''"
    before, after = (expanded, base) if downgrade else (base, expanded)
    for signature in ("validate_qms_access_grant()", "qms_has_capability(text,uuid)"):
        op.execute(f"""
DO $$ DECLARE definition text; BEGIN
    SELECT pg_get_functiondef('public.{signature}'::regprocedure) INTO definition;
    IF position('{before}' IN definition)=0 THEN
        RAISE EXCEPTION 'auditor capability definition changed unexpectedly';
    END IF;
    EXECUTE replace(definition,'{before}','{after}');
END $$;
""")


def upgrade() -> None:
    _extend_constraints()
    op.execute("""
CREATE TABLE public.qms_design_versions (
    tenant_id uuid NOT NULL,
    unit_id uuid NOT NULL,
    requirement_id uuid NOT NULL,
    design_id uuid NOT NULL,
    row_version integer NOT NULL CHECK (row_version>0),
    source_version integer NOT NULL,
    cycle integer NOT NULL CHECK (cycle>0),
    is_change boolean NOT NULL,
    status text NOT NULL CHECK (status IN ('draft','approved','changes_requested')),
    reference varchar(80) NOT NULL
        CHECK (reference=btrim(reference) AND reference ~ '[^[:space:]]'),
    title varchar(160) NOT NULL CHECK (title ~ '[^[:space:]]'),
    notes jsonb NOT NULL CHECK (jsonb_typeof(notes)='object'),
    controls jsonb NOT NULL CHECK (jsonb_typeof(controls)='object'),
    decision_note varchar(1200) CHECK (decision_note ~ '[^[:space:]]'),
    actor_user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
    actor_name varchar(160) NOT NULL,
    created_at timestamptz NOT NULL,
    PRIMARY KEY (tenant_id,unit_id,requirement_id,design_id,row_version),
    FOREIGN KEY (tenant_id,unit_id,requirement_id,source_version)
        REFERENCES public.qms_customer_requirement_versions
            (tenant_id,unit_id,requirement_id,row_version) ON DELETE RESTRICT,
    CHECK ((status='draft')=(decision_note IS NULL))
);
CREATE UNIQUE INDEX design_reference_per_requirement
    ON public.qms_design_versions
        (tenant_id,unit_id,requirement_id,lower(reference)) WHERE row_version=1;
CREATE INDEX design_latest_approval ON public.qms_design_versions
    (tenant_id,unit_id,requirement_id,design_id,row_version DESC) WHERE status='approved';
CREATE INDEX design_contributors ON public.qms_design_versions
    (tenant_id,unit_id,requirement_id,design_id,cycle,actor_user_id) WHERE status='draft';
CREATE INDEX design_source_version ON public.qms_design_versions
    (tenant_id,unit_id,requirement_id,source_version);

REVOKE ALL ON public.qms_design_versions FROM PUBLIC,pmcloud_app;
GRANT SELECT,INSERT ON public.qms_design_versions TO pmcloud_app;
ALTER TABLE public.qms_design_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.qms_design_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY design_version_read ON public.qms_design_versions
    FOR SELECT TO pmcloud_app USING (
        tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid
        AND public.qms_has_capability('customer_requirements.read',unit_id)
        AND public.qms_has_capability('design_development.read',unit_id)
    );
CREATE POLICY design_version_insert ON public.qms_design_versions
    FOR INSERT TO pmcloud_app WITH CHECK (
        tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid
        AND actor_user_id=NULLIF(current_setting('app.user_id',true),'')::uuid
        AND public.qms_has_capability('customer_requirements.read',unit_id)
        AND public.qms_has_capability('design_development.read',unit_id)
        AND public.qms_has_capability(
            CASE WHEN status='draft' THEN 'design_development.manage'
                 ELSE 'design_development.approve' END,unit_id)
    );

CREATE FUNCTION public.guard_design_version() RETURNS trigger LANGUAGE plpgsql
SECURITY INVOKER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    previous public.qms_design_versions%ROWTYPE;
    approved_source integer;
    new_baseline boolean;
    core_notes constant text[] := ARRAY[
        'stages', 'responsibilities', 'resources_interfaces', 'participation_delivery', 'records',
        'functional_performance', 'prior_designs', 'legal_regulatory', 'standards',
        'failure_consequences', 'conflicts', 'input_alignment', 'handoff', 'acceptance', 'safe_use'
    ];
    change_notes constant text[] := ARRAY['change_reason','conformity_impact','preventive_actions'];
    control_keys constant text[] := ARRAY['review','verification','validation'];
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(
        'customer-requirement:' || NEW.tenant_id || ':' || NEW.unit_id || ':' || NEW.requirement_id,
        0
    ));
    SELECT * INTO previous FROM public.qms_design_versions
    WHERE tenant_id=NEW.tenant_id AND unit_id=NEW.unit_id AND requirement_id=NEW.requirement_id
      AND design_id=NEW.design_id
    ORDER BY row_version DESC LIMIT 1;
    IF NEW.row_version<>COALESCE(previous.row_version,0)+1
       OR (previous.row_version IS NULL AND NEW.status<>'draft')
       OR (previous.row_version IS NOT NULL AND NEW.reference<>previous.reference) THEN
        RAISE EXCEPTION 'design history changed' USING ERRCODE='23514';
    END IF;
    new_baseline := previous.row_version IS NOT NULL AND
        (previous.status='approved' OR previous.source_version<>NEW.source_version);
    NEW.cycle := COALESCE(previous.cycle,1);
    IF NEW.status='draft' AND previous.status='approved' THEN
        NEW.cycle := NEW.cycle+1;
    END IF;
    NEW.is_change := COALESCE(previous.is_change,false) OR new_baseline;
    IF NEW.status='draft' AND new_baseline AND NEW.controls<>'{}'::jsonb THEN
        RAISE EXCEPTION 'new design baselines require fresh controls' USING ERRCODE='23514';
    END IF;
    IF EXISTS (SELECT FROM jsonb_each(NEW.notes) AS item WHERE
        NOT (item.key=ANY(core_notes || change_notes))
        OR jsonb_typeof(item.value)<>'string' OR item.value #>> '{}' !~ '[^[:space:]]'
        OR length(item.value #>> '{}')>1200)
       OR EXISTS (SELECT FROM jsonb_each(NEW.controls) AS item WHERE
        NOT (item.key=ANY(control_keys))
        OR jsonb_typeof(item.value) IS DISTINCT FROM 'object'
        OR NOT (item.value ?& ARRAY['result','evidence','actions'])
        OR (item.value - ARRAY['result','evidence','actions'])<>'{}'::jsonb
        OR jsonb_typeof(item.value->'result') IS DISTINCT FROM 'string'
        OR item.value->>'result' NOT IN ('pending','passed','failed')
        OR jsonb_typeof(item.value->'evidence') NOT IN ('null','string')
        OR (jsonb_typeof(item.value->'evidence')='string' AND (
            item.value->>'evidence' !~ '[^[:space:]]' OR length(item.value->>'evidence')>1200))
        OR jsonb_typeof(item.value->'actions') NOT IN ('null','string')
        OR (jsonb_typeof(item.value->'actions')='string' AND (
            item.value->>'actions' !~ '[^[:space:]]' OR length(item.value->>'actions')>1200))
        OR (item.value->>'result'<>'pending' AND jsonb_typeof(item.value->'evidence')<>'string')
        OR (item.value->>'result'='failed' AND jsonb_typeof(item.value->'actions')<>'string')
       ) THEN
        RAISE EXCEPTION 'invalid design notes or controls' USING ERRCODE='23514';
    END IF;
    IF NEW.status<>'changes_requested' THEN
        SELECT row_version INTO approved_source FROM public.qms_customer_requirement_versions
        WHERE tenant_id=NEW.tenant_id AND unit_id=NEW.unit_id AND requirement_id=NEW.requirement_id
          AND status='approved'
        ORDER BY row_version DESC LIMIT 1;
        IF NEW.source_version IS DISTINCT FROM approved_source THEN
            RAISE EXCEPTION 'approved customer requirement changed' USING ERRCODE='23514';
        END IF;
    END IF;
    IF NEW.status<>'draft' AND (
        previous.status IS DISTINCT FROM 'draft'
        OR (NEW.source_version,NEW.title,NEW.notes,NEW.controls)
           IS DISTINCT FROM
           (previous.source_version,previous.title,previous.notes,previous.controls)
        OR EXISTS (SELECT FROM public.qms_design_versions AS contributor
                   WHERE contributor.tenant_id=NEW.tenant_id AND contributor.unit_id=NEW.unit_id
                     AND contributor.requirement_id=NEW.requirement_id
                     AND contributor.design_id=NEW.design_id AND contributor.cycle=NEW.cycle
                     AND contributor.status='draft' AND contributor.actor_user_id=NEW.actor_user_id)
    ) THEN
        RAISE EXCEPTION 'a design decision requires an independent reviewer and the current draft'
            USING ERRCODE='23514';
    END IF;
    IF NEW.status='approved' AND (
        NOT (NEW.notes ?& core_notes)
        OR (NEW.is_change AND NOT (NEW.notes ?& change_notes))
        OR NOT (NEW.controls ?& control_keys)
        OR EXISTS (SELECT FROM jsonb_each(NEW.controls) AS item
                   WHERE item.value->>'result'<>'passed')
    ) THEN
        RAISE EXCEPTION 'approval requires complete design inputs, outputs, controls and changes'
            USING ERRCODE='23514';
    END IF;
    SELECT display_name INTO STRICT NEW.actor_name FROM public.organization_member_directory()
    WHERE user_id=NEW.actor_user_id;
    NEW.created_at:=clock_timestamp();
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.guard_design_version() FROM PUBLIC,pmcloud_app;
CREATE TRIGGER design_version_guard BEFORE INSERT
    ON public.qms_design_versions FOR EACH ROW EXECUTE FUNCTION public.guard_design_version();
""")


def downgrade() -> None:
    op.execute("""
LOCK TABLE public.qms_design_versions IN ACCESS EXCLUSIVE MODE;
CREATE POLICY design_version_downgrade ON public.qms_design_versions
    FOR SELECT TO CURRENT_USER USING (true);
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM public.qms_design_versions) THEN
        RAISE EXCEPTION 'cannot discard design development history' USING ERRCODE='55000';
    END IF;
END $$;
DROP TABLE public.qms_design_versions;
DROP FUNCTION public.guard_design_version();
""")
    _extend_constraints(downgrade=True)
