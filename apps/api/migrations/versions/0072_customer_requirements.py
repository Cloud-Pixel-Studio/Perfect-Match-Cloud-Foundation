# ruff: noqa: S608 -- only fixed migration constants are interpolated.
"""Preserve reviewed product and service requirements and customer communications."""

from alembic import op

revision = "0072_customer_requirements"
down_revision = "0071_management_reviews"
branch_labels = None
depends_on = None

CAPABILITIES = tuple(f"customer_requirements.{key}" for key in ("read", "manage", "review"))
ACTIONS = tuple(
    f"customer_requirement.{key}"
    for key in ("created", "revised", "approved", "returned", "communication_recorded")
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
    base = "''audits.read'',''audits.execute'',''projects.read'',''context.read''"
    expanded = f"{base},''customer_requirements.read''"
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
CREATE TABLE public.qms_customer_requirement_versions (
    tenant_id uuid NOT NULL,
    unit_id uuid NOT NULL,
    requirement_id uuid NOT NULL,
    row_version integer NOT NULL CHECK (row_version > 0),
    cycle integer NOT NULL CHECK (cycle > 0),
    status text NOT NULL CHECK (status IN ('draft', 'approved', 'changes_requested')),
    title varchar(160) NOT NULL CHECK (title ~ '[^[:space:]]'),
    customer_name varchar(160) NOT NULL CHECK (customer_name ~ '[^[:space:]]'),
    offering varchar(160) NOT NULL CHECK (offering ~ '[^[:space:]]'),
    source_type text NOT NULL CHECK (source_type IN ('written', 'verbal')),
    source_reference varchar(160) CHECK (source_reference ~ '[^[:space:]]'),
    requirements jsonb NOT NULL CHECK (jsonb_typeof(requirements) = 'object'),
    feasibility varchar(1200) CHECK (feasibility ~ '[^[:space:]]'),
    change_reason varchar(1200) CHECK (change_reason ~ '[^[:space:]]'),
    document_updates varchar(1200) CHECK (document_updates ~ '[^[:space:]]'),
    review_note varchar(1200) CHECK (review_note ~ '[^[:space:]]'),
    actor_user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
    actor_name varchar(160) NOT NULL,
    created_at timestamptz NOT NULL,
    PRIMARY KEY (tenant_id, unit_id, requirement_id, row_version),
    FOREIGN KEY (unit_id, tenant_id) REFERENCES public.organization_units(id, tenant_id)
        ON DELETE RESTRICT,
    CHECK ((status = 'draft') = (review_note IS NULL))
);
CREATE INDEX customer_requirement_approvals ON public.qms_customer_requirement_versions
    (tenant_id, unit_id, requirement_id, row_version DESC)
    WHERE status = 'approved';
CREATE INDEX customer_requirement_contributors ON public.qms_customer_requirement_versions
    (tenant_id, unit_id, requirement_id, cycle, actor_user_id)
    WHERE status = 'draft';

CREATE TABLE public.qms_customer_requirement_communications (
    tenant_id uuid NOT NULL,
    unit_id uuid NOT NULL,
    requirement_id uuid NOT NULL,
    id uuid NOT NULL,
    version integer NOT NULL,
    kind text NOT NULL CHECK (kind IN (
        'product_information', 'inquiry_contract_order', 'feedback_complaint',
        'customer_property', 'contingency', 'requirements_confirmation', 'changes_distributed'
    )),
    occurred_on date NOT NULL CHECK (isfinite(occurred_on)),
    channel varchar(80) NOT NULL CHECK (channel ~ '[^[:space:]]'),
    counterpart varchar(160) NOT NULL CHECK (counterpart ~ '[^[:space:]]'),
    summary varchar(1200) NOT NULL CHECK (summary ~ '[^[:space:]]'),
    reference varchar(160) NOT NULL CHECK (reference ~ '[^[:space:]]'),
    actor_user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
    actor_name varchar(160) NOT NULL,
    created_at timestamptz NOT NULL,
    PRIMARY KEY (tenant_id, unit_id, requirement_id, id),
    FOREIGN KEY (tenant_id, unit_id, requirement_id, version)
        REFERENCES public.qms_customer_requirement_versions
            (tenant_id, unit_id, requirement_id, row_version)
        ON DELETE RESTRICT
);
CREATE INDEX customer_requirement_communication_timeline
    ON public.qms_customer_requirement_communications
        (tenant_id, unit_id, requirement_id, occurred_on DESC, created_at DESC, id);
CREATE INDEX customer_requirement_communication_kind
    ON public.qms_customer_requirement_communications
        (tenant_id, unit_id, requirement_id, version, kind);
""")
    for table, capability in (
        (
            "qms_customer_requirement_versions",
            "CASE WHEN status = 'draft' THEN 'customer_requirements.manage' "
            "ELSE 'customer_requirements.review' END",
        ),
        ("qms_customer_requirement_communications", "'customer_requirements.manage'"),
    ):
        op.execute(f"""
REVOKE ALL ON public.{table} FROM PUBLIC, pmcloud_app;
GRANT SELECT, INSERT ON public.{table} TO pmcloud_app;
ALTER TABLE public.{table} ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.{table} FORCE ROW LEVEL SECURITY;
CREATE POLICY customer_requirement_read ON public.{table} FOR SELECT TO pmcloud_app USING (
    tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid
    AND public.qms_has_capability('customer_requirements.read', unit_id)
);
CREATE POLICY customer_requirement_insert ON public.{table} FOR INSERT TO pmcloud_app WITH CHECK (
    tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid
    AND actor_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid
    AND public.qms_has_capability('customer_requirements.read', unit_id)
    AND public.qms_has_capability({capability}, unit_id)
);
""")
    op.execute("""
CREATE FUNCTION public.guard_customer_requirement_version() RETURNS trigger LANGUAGE plpgsql
SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    previous public.qms_customer_requirement_versions%ROWTYPE;
    requirement_keys constant text[] := ARRAY[
        'customer', 'intended_use', 'organization', 'regulatory', 'differences'
    ];
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(
        'customer-requirement:' || NEW.tenant_id || ':' || NEW.unit_id || ':' || NEW.requirement_id,
        0
    ));
    SELECT * INTO previous FROM public.qms_customer_requirement_versions
    WHERE tenant_id=NEW.tenant_id AND unit_id=NEW.unit_id AND requirement_id=NEW.requirement_id
    ORDER BY row_version DESC LIMIT 1;
    IF NEW.row_version <> COALESCE(previous.row_version, 0) + 1 THEN
        RAISE EXCEPTION 'customer requirement version changed' USING ERRCODE='23514';
    END IF;
    NEW.cycle := COALESCE(previous.cycle, 1);
    IF NEW.status='draft' AND previous.status='approved' THEN
        NEW.cycle := NEW.cycle+1;
    END IF;
    IF EXISTS (SELECT FROM jsonb_each(NEW.requirements) AS item WHERE
        NOT (item.key=ANY(requirement_keys)) OR jsonb_typeof(item.value)<>'string'
        OR item.value #>> '{}' !~ '[^[:space:]]' OR length(item.value #>> '{}')>1200) THEN
        RAISE EXCEPTION 'customer requirement notes are invalid' USING ERRCODE='23514';
    END IF;
    IF NEW.status<>'draft' AND (
        previous.status IS DISTINCT FROM 'draft'
        OR (NEW.title, NEW.customer_name, NEW.offering, NEW.source_type, NEW.source_reference,
            NEW.requirements, NEW.feasibility, NEW.change_reason, NEW.document_updates)
           IS DISTINCT FROM
           (previous.title, previous.customer_name, previous.offering, previous.source_type,
            previous.source_reference, previous.requirements, previous.feasibility,
            previous.change_reason, previous.document_updates)
        OR EXISTS (SELECT FROM public.qms_customer_requirement_versions AS contributor
                   WHERE contributor.tenant_id=NEW.tenant_id AND contributor.unit_id=NEW.unit_id
                     AND contributor.requirement_id=NEW.requirement_id
                     AND contributor.cycle=NEW.cycle AND contributor.status='draft'
                     AND contributor.actor_user_id=NEW.actor_user_id)
    ) THEN
        RAISE EXCEPTION 'decision requires the current draft and an independent reviewer'
            USING ERRCODE='23514';
    END IF;
    IF NEW.status='approved' AND (
        NOT (NEW.requirements ?& requirement_keys) OR NEW.feasibility IS NULL
        OR (NEW.cycle>1 AND (NEW.change_reason IS NULL OR NEW.document_updates IS NULL))
        OR (NEW.source_type='written' AND NEW.source_reference IS NULL)
        OR (NEW.source_type='verbal' AND NOT EXISTS (
            SELECT FROM public.qms_customer_requirement_communications AS contact
            WHERE contact.tenant_id=NEW.tenant_id AND contact.unit_id=NEW.unit_id
              AND contact.requirement_id=NEW.requirement_id AND contact.version=previous.row_version
              AND contact.kind='requirements_confirmation'
        ))
    ) THEN
        RAISE EXCEPTION 'approval requires completed checks and a confirmed customer source'
            USING ERRCODE='23514';
    END IF;
    SELECT display_name INTO STRICT NEW.actor_name FROM public.organization_member_directory()
    WHERE user_id=NEW.actor_user_id;
    NEW.created_at := clock_timestamp();
    RETURN NEW;
END;
$$;

CREATE FUNCTION public.guard_customer_requirement_communication() RETURNS trigger LANGUAGE plpgsql
SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    record_status text;
    record_cycle integer;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(
        'customer-requirement:' || NEW.tenant_id || ':' || NEW.unit_id || ':' || NEW.requirement_id,
        0
    ));
    SELECT status, cycle INTO record_status, record_cycle
    FROM public.qms_customer_requirement_versions
    WHERE tenant_id=NEW.tenant_id AND unit_id=NEW.unit_id
      AND requirement_id=NEW.requirement_id AND row_version=NEW.version;
    IF NOT FOUND OR NEW.occurred_on>(clock_timestamp() AT TIME ZONE 'UTC')::date
       OR (NEW.kind='requirements_confirmation' AND record_status<>'draft')
       OR (NEW.kind='changes_distributed' AND (record_status<>'approved' OR record_cycle=1)) THEN
        RAISE EXCEPTION 'communication does not match the selected requirement version'
            USING ERRCODE='23514';
    END IF;
    SELECT display_name INTO STRICT NEW.actor_name FROM public.organization_member_directory()
    WHERE user_id=NEW.actor_user_id;
    NEW.created_at := clock_timestamp();
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.guard_customer_requirement_version(),
    public.guard_customer_requirement_communication() FROM PUBLIC, pmcloud_app;
CREATE TRIGGER customer_requirement_version_guard BEFORE INSERT
    ON public.qms_customer_requirement_versions FOR EACH ROW
    EXECUTE FUNCTION public.guard_customer_requirement_version();
CREATE TRIGGER customer_requirement_communication_guard BEFORE INSERT
    ON public.qms_customer_requirement_communications FOR EACH ROW
    EXECUTE FUNCTION public.guard_customer_requirement_communication();
""")


def downgrade() -> None:
    op.execute("""
LOCK TABLE public.qms_customer_requirement_versions, public.qms_customer_requirement_communications
    IN ACCESS EXCLUSIVE MODE;
CREATE POLICY customer_requirement_downgrade ON public.qms_customer_requirement_versions
    FOR SELECT TO CURRENT_USER USING (true);
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM public.qms_customer_requirement_versions) THEN
        RAISE EXCEPTION 'cannot discard customer requirement history' USING ERRCODE='55000';
    END IF;
END $$;
DROP TABLE public.qms_customer_requirement_communications, public.qms_customer_requirement_versions;
DROP FUNCTION public.guard_customer_requirement_communication(),
    public.guard_customer_requirement_version();
""")
    _extend_constraints(downgrade=True)
