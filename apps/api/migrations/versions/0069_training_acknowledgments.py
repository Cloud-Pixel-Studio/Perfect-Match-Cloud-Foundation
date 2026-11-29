# ruff: noqa: S608 -- fixed schema names and audit action.
"""Preserve documentary acknowledgments and restrict access to their evidence."""

from alembic import op

revision = "0069_training_acknowledgments"
down_revision = "0068_training_assessments"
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
        || ' {operator} (''training_acknowledgment.recorded''))';
    EXECUTE 'ALTER TABLE public.audit_events ADD CONSTRAINT audit_events_action_check '
        || definition;
END $$;
""")


def upgrade() -> None:
    _audit_constraint()
    op.execute("""
CREATE TABLE public.training_acknowledgments (
    id uuid PRIMARY KEY,
    tenant_id uuid NOT NULL,
    assignment_id uuid NOT NULL UNIQUE,
    unit_id uuid NOT NULL,
    acknowledged_on date NOT NULL,
    recorded_by_user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
    recorded_by_name varchar(160) NOT NULL,
    created_at timestamptz NOT NULL,
    UNIQUE (id, tenant_id, unit_id),
    FOREIGN KEY (assignment_id, tenant_id) REFERENCES public.training_assignments(id, tenant_id)
        ON DELETE RESTRICT
);
CREATE TABLE public.training_acknowledgment_evidence (
    id uuid PRIMARY KEY,
    tenant_id uuid NOT NULL,
    unit_id uuid NOT NULL,
    document_id uuid NOT NULL,
    revision_id uuid NOT NULL,
    document_code varchar(40) NOT NULL,
    document_title varchar(200) NOT NULL,
    document_revision varchar(40) NOT NULL,
    file_sha256 varchar(64) NOT NULL CHECK (file_sha256 ~ '^[a-f0-9]{64}$'),
    UNIQUE (id, tenant_id),
    FOREIGN KEY (id, tenant_id, unit_id) REFERENCES public.training_acknowledgments(
        id, tenant_id, unit_id
    ) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY (document_id, tenant_id, unit_id)
        REFERENCES public.qms_documents(id, tenant_id, unit_id) ON DELETE RESTRICT,
    FOREIGN KEY (revision_id, document_id, tenant_id)
        REFERENCES public.qms_document_revisions(id, document_id, tenant_id) ON DELETE RESTRICT
);
ALTER TABLE public.training_acknowledgments ADD CONSTRAINT training_acknowledgment_requires_proof
    FOREIGN KEY (id, tenant_id) REFERENCES public.training_acknowledgment_evidence(id, tenant_id)
    DEFERRABLE INITIALLY DEFERRED;
CREATE INDEX training_assignment_due_follow_up
    ON public.training_assignments(tenant_id, due_on, id)
    WHERE status = 'assigned' AND due_on IS NOT NULL;
""")
    for table, document_visibility in (
        ("training_acknowledgments", ""),
        (
            "training_acknowledgment_evidence",
            "AND public.qms_has_capability('documents.read', unit_id)",
        ),
    ):
        op.execute(f"""
REVOKE ALL ON public.{table} FROM PUBLIC, pmcloud_app;
GRANT SELECT, INSERT ON public.{table} TO pmcloud_app;
ALTER TABLE public.{table} ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.{table} FORCE ROW LEVEL SECURITY;
CREATE POLICY training_acknowledgment_company ON public.{table} TO pmcloud_app USING (
    tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid
    AND public.qms_access_actor_is_active()
    {document_visibility}
    AND EXISTS (
        SELECT 1 FROM public.memberships AS m
        WHERE m.tenant_id = {table}.tenant_id
          AND m.user_id = NULLIF(current_setting('app.user_id', true), '')::uuid
          AND m.status = 'active' AND m.role IN ('owner', 'admin')
    )
);
""")
    op.execute("""
CREATE FUNCTION public.guard_training_acknowledgment() RETURNS trigger LANGUAGE plpgsql
SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    assigned_on date;
    today date := (clock_timestamp() AT TIME ZONE 'UTC')::date;
BEGIN
    SELECT (a.created_at AT TIME ZONE 'UTC')::date INTO assigned_on
    FROM public.training_assignments AS a JOIN public.employee_profiles AS e
        ON e.id = a.employee_id AND e.tenant_id = a.tenant_id
    WHERE a.id = NEW.assignment_id AND a.tenant_id = NEW.tenant_id
        AND a.status IN ('assigned', 'completed') AND e.status = 'active'
        AND e.unit_id = NEW.unit_id
    FOR UPDATE OF a FOR SHARE OF e;
    IF NOT FOUND OR NEW.acknowledged_on < assigned_on OR NEW.acknowledged_on > today THEN
        RAISE EXCEPTION 'valid acknowledgment date for an active employee is required'
            USING ERRCODE = '23514';
    END IF;
    IF NOT public.qms_has_capability('documents.read', NEW.unit_id) THEN
        RAISE EXCEPTION 'document read authority required' USING ERRCODE = '42501';
    END IF;
    NEW.recorded_by_user_id := NULLIF(current_setting('app.user_id', true), '')::uuid;
    SELECT person.display_name INTO NEW.recorded_by_name
    FROM public.organization_member_directory() AS person
    WHERE person.user_id = NEW.recorded_by_user_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'active acknowledgment recorder required' USING ERRCODE = '42501';
    END IF;
    NEW.created_at := clock_timestamp();
    RETURN NEW;
END;
$$;
CREATE FUNCTION public.guard_training_acknowledgment_evidence() RETURNS trigger LANGUAGE plpgsql
SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    SELECT d.code, d.title, r.revision, r.file_sha256
        INTO NEW.document_code, NEW.document_title, NEW.document_revision, NEW.file_sha256
    FROM public.qms_documents AS d JOIN public.qms_document_revisions AS r
        ON r.tenant_id = d.tenant_id AND r.document_id = d.id
    WHERE d.id = NEW.document_id AND d.tenant_id = NEW.tenant_id AND d.unit_id = NEW.unit_id
        AND d.status = 'active' AND d.current_revision_id = r.id
        AND r.id = NEW.revision_id AND r.status = 'active' AND r.file_state = 'clean'
        AND r.file_media_type = 'application/pdf' AND r.file_sha256 IS NOT NULL
        AND r.file_object_key IS NOT NULL
        AND r.effective_date <= (clock_timestamp() AT TIME ZONE 'UTC')::date;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'active released PDF is required for the acknowledgment'
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.guard_training_acknowledgment(),
    public.guard_training_acknowledgment_evidence() FROM PUBLIC, pmcloud_app;
CREATE TRIGGER training_acknowledgment_guard BEFORE INSERT ON public.training_acknowledgments
    FOR EACH ROW EXECUTE FUNCTION public.guard_training_acknowledgment();
CREATE TRIGGER training_acknowledgment_evidence_guard
    BEFORE INSERT ON public.training_acknowledgment_evidence
    FOR EACH ROW EXECUTE FUNCTION public.guard_training_acknowledgment_evidence();
""")


def downgrade() -> None:
    op.execute("""
LOCK TABLE public.training_acknowledgments, public.training_acknowledgment_evidence
    IN ACCESS EXCLUSIVE MODE;
CREATE POLICY training_acknowledgment_downgrade ON public.training_acknowledgments
    FOR SELECT TO CURRENT_USER USING (true);
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM public.training_acknowledgments) THEN
        RAISE EXCEPTION 'cannot discard training acknowledgments' USING ERRCODE = '55000';
    END IF;
END $$;
DROP TABLE public.training_acknowledgment_evidence, public.training_acknowledgments;
DROP INDEX public.training_assignment_due_follow_up;
DROP FUNCTION public.guard_training_acknowledgment_evidence(),
    public.guard_training_acknowledgment();
""")
    _audit_constraint(downgrade=True)
