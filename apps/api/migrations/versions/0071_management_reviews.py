"""Versioned management review minutes with independent approval."""

from alembic import op

revision = "0071_management_reviews"
down_revision = "0070_quality_objectives"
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
        || ' {operator} (''management_review.created'', ''management_review.revised'', '
        || '''management_review.approved''))';
    EXECUTE 'ALTER TABLE public.audit_events ADD CONSTRAINT audit_events_action_check '
        || definition;
END $$;
""")  # noqa: S608


def upgrade() -> None:
    _audit_constraint()
    op.execute("""
CREATE TABLE public.qms_management_review_versions (
    tenant_id uuid NOT NULL,
    unit_id uuid NOT NULL,
    review_id uuid NOT NULL,
    row_version integer NOT NULL CHECK (row_version > 0),
    status varchar(8) NOT NULL CHECK (status IN ('draft', 'approved')),
    title varchar(160) NOT NULL CHECK (title ~ '[^[:space:]]'),
    meeting_on date NOT NULL CHECK (isfinite(meeting_on)),
    next_review_on date CHECK (isfinite(next_review_on) AND next_review_on > meeting_on),
    attendees varchar(1200) CHECK (attendees ~ '[^[:space:]]'),
    conclusion varchar(1200) CHECK (conclusion ~ '[^[:space:]]'),
    inputs jsonb NOT NULL CHECK (jsonb_typeof(inputs) = 'object'),
    results jsonb NOT NULL CHECK (jsonb_typeof(results) = 'object'),
    actor_user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
    actor_name varchar(160) NOT NULL,
    created_at timestamptz NOT NULL,
    PRIMARY KEY (tenant_id, unit_id, review_id, row_version),
    FOREIGN KEY (unit_id, tenant_id) REFERENCES public.organization_units(id, tenant_id)
        ON DELETE RESTRICT
);
CREATE INDEX management_review_contributors ON public.qms_management_review_versions
    (tenant_id, unit_id, review_id, actor_user_id);

REVOKE ALL ON public.qms_management_review_versions FROM PUBLIC, pmcloud_app;
GRANT SELECT, INSERT ON public.qms_management_review_versions TO pmcloud_app;
ALTER TABLE public.qms_management_review_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.qms_management_review_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY management_review_read ON public.qms_management_review_versions
    FOR SELECT TO pmcloud_app USING (
        tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid
        AND public.qms_has_capability('context.read', unit_id)
    );
CREATE POLICY management_review_create ON public.qms_management_review_versions
    FOR INSERT TO pmcloud_app WITH CHECK (
        tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid
        AND actor_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid
        AND public.qms_has_capability('context.read', unit_id)
        AND public.qms_has_capability(
            CASE WHEN status = 'approved' THEN 'context.review' ELSE 'context.manage' END,
            unit_id
        )
    );

CREATE FUNCTION public.guard_management_review_version() RETURNS trigger LANGUAGE plpgsql
SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    previous public.qms_management_review_versions%ROWTYPE;
    input_keys constant text[] := ARRAY[
        'previous_actions', 'context_changes', 'interested_parties', 'corrective_actions',
        'measurements', 'audit_results', 'customer_feedback', 'quality_objectives',
        'process_and_conformity', 'external_providers', 'improvement_opportunities',
        'resource_adequacy', 'risk_action_effectiveness', 'opportunity_action_effectiveness'
    ];
    result_keys constant text[] := ARRAY['improvements', 'system_changes', 'resource_needs'];
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(
        'management-review:' || NEW.tenant_id || ':' || NEW.unit_id || ':' || NEW.review_id, 0
    ));
    SELECT * INTO previous FROM public.qms_management_review_versions
    WHERE tenant_id = NEW.tenant_id AND unit_id = NEW.unit_id AND review_id = NEW.review_id
    ORDER BY row_version DESC LIMIT 1;
    IF NEW.row_version <> COALESCE(previous.row_version, 0) + 1
       OR previous.status = 'approved' THEN
        RAISE EXCEPTION 'management review history changed' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT FROM jsonb_each(NEW.inputs) AS item WHERE
        NOT (item.key = ANY(input_keys)) OR jsonb_typeof(item.value) <> 'string'
        OR item.value #>> '{}' !~ '[^[:space:]]' OR length(item.value #>> '{}') > 1200)
       OR EXISTS (SELECT FROM jsonb_each(NEW.results) AS item WHERE
        NOT (item.key = ANY(result_keys)) OR jsonb_typeof(item.value) <> 'string'
        OR item.value #>> '{}' !~ '[^[:space:]]' OR length(item.value #>> '{}') > 1200) THEN
        RAISE EXCEPTION 'management review notes are invalid' USING ERRCODE = '23514';
    END IF;
    IF NEW.status = 'approved' THEN
        IF previous.row_version IS NULL
           OR NEW.meeting_on > (clock_timestamp() AT TIME ZONE 'UTC')::date
           OR NEW.next_review_on IS NULL OR NEW.attendees IS NULL OR NEW.conclusion IS NULL
           OR NOT (NEW.inputs ?& input_keys) OR NOT (NEW.results ?& result_keys)
           OR (NEW.title, NEW.meeting_on, NEW.next_review_on, NEW.attendees, NEW.conclusion,
               NEW.inputs, NEW.results)
             IS DISTINCT FROM
              (previous.title, previous.meeting_on, previous.next_review_on, previous.attendees,
               previous.conclusion, previous.inputs, previous.results)
           OR EXISTS (SELECT FROM public.qms_management_review_versions AS v
                     WHERE v.tenant_id = NEW.tenant_id AND v.unit_id = NEW.unit_id
                       AND v.review_id = NEW.review_id AND v.actor_user_id = NEW.actor_user_id) THEN
            RAISE EXCEPTION 'approval requires complete minutes and an independent reviewer'
                USING ERRCODE = '23514';
        END IF;
    END IF;
    SELECT display_name INTO STRICT NEW.actor_name FROM public.organization_member_directory()
    WHERE user_id = NEW.actor_user_id;
    NEW.created_at := clock_timestamp();
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.guard_management_review_version() FROM PUBLIC, pmcloud_app;
CREATE TRIGGER management_review_version_guard BEFORE INSERT
    ON public.qms_management_review_versions FOR EACH ROW
    EXECUTE FUNCTION public.guard_management_review_version();
""")


def downgrade() -> None:
    op.execute("""
LOCK TABLE public.qms_management_review_versions IN ACCESS EXCLUSIVE MODE;
CREATE POLICY management_review_downgrade ON public.qms_management_review_versions
    FOR SELECT TO CURRENT_USER USING (true);
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM public.qms_management_review_versions) THEN
        RAISE EXCEPTION 'cannot discard management review history' USING ERRCODE = '55000';
    END IF;
END $$;
DROP TABLE public.qms_management_review_versions;
DROP FUNCTION public.guard_management_review_version();
""")
    _audit_constraint(downgrade=True)
