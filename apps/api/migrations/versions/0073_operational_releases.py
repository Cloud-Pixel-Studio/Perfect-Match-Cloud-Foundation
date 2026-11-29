# ruff: noqa: S608 -- interpolation uses fixed migration constants.
"""Record acceptance evidence and independent authorization for customer deliveries."""

from alembic import op

revision = "0073_operational_releases"
down_revision = "0072_customer_requirements"
branch_labels = None
depends_on = None

CAPABILITIES = tuple(f"product_releases.{key}" for key in ("read", "manage", "authorize"))
ACTIONS = tuple(
    f"product_release.{key}" for key in ("created", "revised", "authorized", "cancelled")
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
    base = "''projects.read'',''context.read'',''customer_requirements.read''"
    expanded = f"{base},''product_releases.read''"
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
CREATE TABLE public.qms_operational_release_versions (
    tenant_id uuid NOT NULL,
    unit_id uuid NOT NULL,
    requirement_id uuid NOT NULL,
    release_id uuid NOT NULL,
    row_version integer NOT NULL CHECK (row_version>0),
    source_version integer NOT NULL,
    status text NOT NULL CHECK (status IN ('draft','authorized','cancelled')),
    delivery_reference varchar(160) NOT NULL
        CHECK (delivery_reference=btrim(delivery_reference)
            AND delivery_reference ~ '[^[:space:]]'),
    delivery_scope varchar(1200) NOT NULL CHECK (delivery_scope ~ '[^[:space:]]'),
    checks jsonb NOT NULL CHECK (jsonb_typeof(checks)='array'),
    decision_note varchar(1200) CHECK (decision_note ~ '[^[:space:]]'),
    actor_user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
    actor_name varchar(160) NOT NULL,
    created_at timestamptz NOT NULL,
    PRIMARY KEY (tenant_id,unit_id,requirement_id,release_id,row_version),
    FOREIGN KEY (tenant_id,unit_id,requirement_id,source_version)
        REFERENCES public.qms_customer_requirement_versions
            (tenant_id,unit_id,requirement_id,row_version) ON DELETE RESTRICT,
    CHECK ((status='draft')=(decision_note IS NULL))
);
CREATE UNIQUE INDEX operational_release_unique_delivery
    ON public.qms_operational_release_versions
        (tenant_id,unit_id,requirement_id,lower(delivery_reference)) WHERE status='authorized';
CREATE INDEX operational_release_contributors ON public.qms_operational_release_versions
    (tenant_id,unit_id,requirement_id,release_id,actor_user_id) WHERE status='draft';
CREATE INDEX operational_release_source ON public.qms_operational_release_versions
    (tenant_id,unit_id,requirement_id,source_version);

REVOKE ALL ON public.qms_operational_release_versions FROM PUBLIC,pmcloud_app;
GRANT SELECT,INSERT ON public.qms_operational_release_versions TO pmcloud_app;
ALTER TABLE public.qms_operational_release_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.qms_operational_release_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY operational_release_read ON public.qms_operational_release_versions
    FOR SELECT TO pmcloud_app USING (
        tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid
        AND public.qms_has_capability('customer_requirements.read',unit_id)
        AND public.qms_has_capability('product_releases.read',unit_id)
    );
CREATE POLICY operational_release_insert ON public.qms_operational_release_versions
    FOR INSERT TO pmcloud_app WITH CHECK (
        tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid
        AND actor_user_id=NULLIF(current_setting('app.user_id',true),'')::uuid
        AND public.qms_has_capability('customer_requirements.read',unit_id)
        AND public.qms_has_capability('product_releases.read',unit_id)
        AND public.qms_has_capability(
            CASE WHEN status='authorized' THEN 'product_releases.authorize'
                 ELSE 'product_releases.manage' END,unit_id)
    );

CREATE FUNCTION public.guard_operational_release() RETURNS trigger LANGUAGE plpgsql
SECURITY INVOKER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    previous public.qms_operational_release_versions%ROWTYPE;
    approved_version integer;
    approved_cycle integer;
BEGIN
    -- Share the source lock with requirement version changes and communications.
    PERFORM pg_advisory_xact_lock(hashtextextended(
        'customer-requirement:' || NEW.tenant_id || ':' || NEW.unit_id || ':' || NEW.requirement_id,
        0
    ));
    SELECT * INTO previous FROM public.qms_operational_release_versions
    WHERE tenant_id=NEW.tenant_id AND unit_id=NEW.unit_id AND requirement_id=NEW.requirement_id
      AND release_id=NEW.release_id
    ORDER BY row_version DESC LIMIT 1;
    IF NEW.row_version<>COALESCE(previous.row_version,0)+1
       OR (previous.row_version IS NULL AND NEW.status<>'draft')
       OR (previous.row_version IS NOT NULL AND (
            previous.status<>'draft' OR previous.source_version<>NEW.source_version
       )) THEN
        RAISE EXCEPTION 'operational release history changed' USING ERRCODE='23514';
    END IF;
    IF jsonb_array_length(NEW.checks) NOT BETWEEN 1 AND 20
       OR EXISTS (SELECT FROM jsonb_array_elements(NEW.checks) AS item WHERE
          jsonb_typeof(item.value) IS DISTINCT FROM 'object'
          OR NOT (item.value ?& ARRAY['criterion','stage','result','evidence'])
          OR (item.value - ARRAY['criterion','stage','result','evidence'])<>'{}'::jsonb
          OR jsonb_typeof(item.value->'criterion') IS DISTINCT FROM 'string'
          OR item.value->>'criterion' !~ '[^[:space:]]' OR length(item.value->>'criterion')>500
          OR jsonb_typeof(item.value->'stage') IS DISTINCT FROM 'string'
          OR item.value->>'stage' !~ '[^[:space:]]' OR length(item.value->>'stage')>160
          OR jsonb_typeof(item.value->'result') IS DISTINCT FROM 'string'
          OR item.value->>'result' NOT IN ('pending','passed','failed')
          OR jsonb_typeof(item.value->'evidence') NOT IN ('null','string')
          OR (jsonb_typeof(item.value->'evidence')='string' AND (
              item.value->>'evidence' !~ '[^[:space:]]' OR length(item.value->>'evidence')>500
          ))
          OR (item.value->>'result'<>'pending' AND jsonb_typeof(item.value->'evidence')<>'string')
       ) THEN
        RAISE EXCEPTION 'invalid operational release checks' USING ERRCODE='23514';
    END IF;

    IF NEW.status<>'cancelled' THEN
        SELECT row_version,cycle INTO approved_version,approved_cycle
        FROM public.qms_customer_requirement_versions
        WHERE tenant_id=NEW.tenant_id AND unit_id=NEW.unit_id AND requirement_id=NEW.requirement_id
          AND status='approved'
        ORDER BY row_version DESC LIMIT 1;
        IF NEW.source_version IS DISTINCT FROM approved_version THEN
            RAISE EXCEPTION 'the approved customer requirement version changed'
                USING ERRCODE='23514';
        END IF;
    END IF;
    IF NEW.status<>'draft' AND (
        (NEW.delivery_reference,NEW.delivery_scope,NEW.checks) IS DISTINCT FROM
        (previous.delivery_reference,previous.delivery_scope,previous.checks)
    ) THEN
        RAISE EXCEPTION 'a release decision must preserve the reviewed content'
            USING ERRCODE='23514';
    END IF;
    IF NEW.status='authorized' AND (
        EXISTS (SELECT FROM jsonb_array_elements(NEW.checks) AS item
                WHERE item.value->>'result'<>'passed')
        OR EXISTS (SELECT FROM public.qms_operational_release_versions AS contributor
                   WHERE contributor.tenant_id=NEW.tenant_id AND contributor.unit_id=NEW.unit_id
                     AND contributor.requirement_id=NEW.requirement_id
                     AND contributor.release_id=NEW.release_id AND contributor.status='draft'
                     AND contributor.actor_user_id=NEW.actor_user_id)
        OR (approved_cycle>1 AND NOT EXISTS (
            SELECT FROM public.qms_customer_requirement_communications AS contact
            WHERE contact.tenant_id=NEW.tenant_id AND contact.unit_id=NEW.unit_id
              AND contact.requirement_id=NEW.requirement_id AND contact.version=NEW.source_version
              AND contact.kind='changes_distributed'
        ))
    ) THEN
        RAISE EXCEPTION 'authorization requires passing evidence and an independent approver'
            USING ERRCODE='23514';
    END IF;
    SELECT display_name INTO STRICT NEW.actor_name FROM public.organization_member_directory()
    WHERE user_id=NEW.actor_user_id;
    NEW.created_at:=clock_timestamp();
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.guard_operational_release() FROM PUBLIC,pmcloud_app;
CREATE TRIGGER operational_release_version_guard BEFORE INSERT
    ON public.qms_operational_release_versions FOR EACH ROW
    EXECUTE FUNCTION public.guard_operational_release();
""")


def downgrade() -> None:
    op.execute("""
LOCK TABLE public.qms_operational_release_versions IN ACCESS EXCLUSIVE MODE;
CREATE POLICY operational_release_downgrade ON public.qms_operational_release_versions
    FOR SELECT TO CURRENT_USER USING (true);
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM public.qms_operational_release_versions) THEN
        RAISE EXCEPTION 'cannot discard operational release history' USING ERRCODE='55000';
    END IF;
END $$;
DROP TABLE public.qms_operational_release_versions;
DROP FUNCTION public.guard_operational_release();
""")
    _extend_constraints(downgrade=True)
