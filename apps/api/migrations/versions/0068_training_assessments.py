# ruff: noqa: S608 -- fixed audit constraint and schema names.
"""Append competency assessments with references to released evidence."""

from alembic import op

revision = "0068_training_assessments"
down_revision = "0067_training_sessions"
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
        || ' {operator} (''training_assessment.recorded''))';
    EXECUTE 'ALTER TABLE public.audit_events ADD CONSTRAINT audit_events_action_check '
        || definition;
END $$;
""")


def upgrade() -> None:
    _audit_constraint()
    op.execute("""
CREATE TABLE public.training_assessments (
    id uuid PRIMARY KEY,
    tenant_id uuid NOT NULL,
    assignment_id uuid NOT NULL,
    unit_id uuid NOT NULL,
    row_version integer NOT NULL CHECK (row_version > 0),
    assessed_on date NOT NULL,
    valid_until date,
    outcome varchar(20) NOT NULL CHECK (outcome IN ('competent', 'not_yet_competent')),
    method varchar(12) NOT NULL
        CHECK (method IN ('practical', 'knowledge', 'observation', 'other')),
    findings varchar(1500) NOT NULL CHECK (length(btrim(findings)) > 0),
    assessor_user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
    assessor_name varchar(160) NOT NULL,
    document_id uuid NOT NULL,
    revision_id uuid NOT NULL,
    document_code varchar(40) NOT NULL,
    document_title varchar(200) NOT NULL,
    document_revision varchar(40) NOT NULL,
    file_sha256 varchar(64) NOT NULL CHECK (file_sha256 ~ '^[a-f0-9]{64}$'),
    created_at timestamptz NOT NULL,
    UNIQUE (assignment_id, unit_id, row_version),
    FOREIGN KEY (assignment_id, tenant_id) REFERENCES public.training_assignments(id, tenant_id)
        ON DELETE RESTRICT,
    FOREIGN KEY (document_id, tenant_id, unit_id)
        REFERENCES public.qms_documents(id, tenant_id, unit_id) ON DELETE RESTRICT,
    FOREIGN KEY (revision_id, document_id, tenant_id)
        REFERENCES public.qms_document_revisions(id, document_id, tenant_id) ON DELETE RESTRICT,
    CHECK (valid_until IS NULL OR (outcome = 'competent' AND valid_until >= assessed_on))
);
CREATE INDEX training_assessment_history
    ON public.training_assessments(tenant_id, assignment_id, created_at DESC, id);

REVOKE ALL ON public.training_assessments FROM PUBLIC, pmcloud_app;
GRANT SELECT, INSERT ON public.training_assessments TO pmcloud_app;
ALTER TABLE public.training_assessments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.training_assessments FORCE ROW LEVEL SECURITY;
CREATE POLICY training_assessment_member ON public.training_assessments TO pmcloud_app USING (
    tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid
    AND public.qms_has_capability('documents.read', unit_id)
    AND EXISTS (
        SELECT 1 FROM public.memberships AS m
        WHERE m.tenant_id = training_assessments.tenant_id
          AND m.user_id = NULLIF(current_setting('app.user_id', true), '')::uuid
          AND m.status = 'active' AND m.role IN ('owner', 'admin')
    )
);

CREATE FUNCTION public.guard_training_assessment() RETURNS trigger LANGUAGE plpgsql
SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    completion date;
    current_version integer;
    today date := (clock_timestamp() AT TIME ZONE 'UTC')::date;
BEGIN
    -- The assignment lock serializes assessment versions and the employee lock
    -- linearizes a new assessment with transfers and archival.
    SELECT a.completed_on INTO completion
    FROM public.training_assignments AS a JOIN public.employee_profiles AS e
        ON e.id = a.employee_id AND e.tenant_id = a.tenant_id
    WHERE a.id = NEW.assignment_id AND a.tenant_id = NEW.tenant_id AND a.status = 'completed'
        AND e.unit_id = NEW.unit_id AND e.status = 'active'
    FOR UPDATE OF a FOR SHARE OF e;
    IF NOT FOUND OR NEW.assessed_on < completion OR NEW.assessed_on > today THEN
        RAISE EXCEPTION 'active employee and valid completed assignment required'
            USING ERRCODE = '23514';
    END IF;
    IF NOT public.qms_has_capability('documents.read', NEW.unit_id) THEN
        RAISE EXCEPTION 'document read authority required' USING ERRCODE = '42501';
    END IF;
    SELECT COALESCE(max(row_version), 0) INTO current_version
    FROM public.training_assessments
    WHERE tenant_id = NEW.tenant_id AND assignment_id = NEW.assignment_id AND unit_id = NEW.unit_id;
    IF NEW.row_version <> current_version + 1 THEN
        RAISE EXCEPTION 'assessment history changed' USING ERRCODE = '23514';
    END IF;
    NEW.assessor_user_id := NULLIF(current_setting('app.user_id', true), '')::uuid;
    SELECT person.display_name INTO NEW.assessor_name
    FROM public.organization_member_directory() AS person
    WHERE person.user_id = NEW.assessor_user_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'assessment requires an active actor' USING ERRCODE = '42501';
    END IF;
    SELECT d.code, d.title, r.revision, r.file_sha256
        INTO NEW.document_code, NEW.document_title, NEW.document_revision, NEW.file_sha256
    FROM public.qms_documents AS d JOIN public.qms_document_revisions AS r
        ON r.tenant_id = d.tenant_id AND r.document_id = d.id
    WHERE d.id = NEW.document_id AND d.tenant_id = NEW.tenant_id AND d.unit_id = NEW.unit_id
        AND d.status = 'active' AND d.current_revision_id = r.id
        AND r.id = NEW.revision_id AND r.status = 'active' AND r.file_state = 'clean'
        AND r.file_media_type = 'application/pdf' AND r.file_sha256 IS NOT NULL
        AND r.file_object_key IS NOT NULL AND r.effective_date <= today;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'active controlled PDF required in this employee unit'
            USING ERRCODE = '23514';
    END IF;
    NEW.created_at := clock_timestamp();
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.guard_training_assessment() FROM PUBLIC, pmcloud_app;
CREATE TRIGGER training_assessment_guard BEFORE INSERT ON public.training_assessments
    FOR EACH ROW EXECUTE FUNCTION public.guard_training_assessment();
""")


def downgrade() -> None:
    op.execute("""
LOCK TABLE public.training_assessments IN ACCESS EXCLUSIVE MODE;
CREATE POLICY training_assessment_downgrade ON public.training_assessments
    FOR SELECT TO CURRENT_USER USING (true);
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM public.training_assessments) THEN
        RAISE EXCEPTION 'cannot discard training assessments' USING ERRCODE = '55000';
    END IF;
END $$;
DROP TABLE public.training_assessments;
DROP FUNCTION public.guard_training_assessment();
""")
    _audit_constraint(downgrade=True)
