# ruff: noqa: S608 -- fixed schema identifiers and audit actions.
"""Company training catalog and individual learning records."""

from alembic import op

revision = "0066_employee_training"
down_revision = "0065_employee_portraits"
branch_labels = None
depends_on = None

AUDIT_ACTIONS = (
    "training_course.created",
    "training_course.updated",
    "training_course.archived",
    "training_course.restored",
    "training_assignment.created",
    "training_assignment.completed",
    "training_assignment.cancelled",
)


def _update_audit_constraint(*, downgrade: bool = False) -> None:
    actions = ", ".join(f"''{action}''" for action in AUDIT_ACTIONS)
    operator = "AND action NOT IN" if downgrade else "OR action IN"
    op.execute(f"""
DO $$ DECLARE definition text; BEGIN
    SELECT pg_get_constraintdef(oid) INTO STRICT definition FROM pg_constraint
    WHERE conrelid = 'public.audit_events'::regclass AND conname = 'audit_events_action_check';
    ALTER TABLE public.audit_events DROP CONSTRAINT audit_events_action_check;
    definition := left(definition, length(definition) - 1) || ' {operator} ({actions}))';
    EXECUTE 'ALTER TABLE public.audit_events ADD CONSTRAINT audit_events_action_check '
        || definition;
END $$;
""")


def upgrade() -> None:
    _update_audit_constraint()
    op.execute("""
ALTER TABLE public.employee_profiles
    ADD CONSTRAINT employee_profile_company_key UNIQUE (id, tenant_id);

CREATE TABLE public.training_courses (
    id uuid PRIMARY KEY,
    tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE RESTRICT,
    code varchar(32) NOT NULL CHECK (code ~ '^[A-Z0-9][A-Z0-9_-]{0,31}$'),
    title varchar(160) NOT NULL CHECK (length(btrim(title)) > 0),
    description varchar(1200) NOT NULL,
    status varchar(10) NOT NULL CHECK (status IN ('active', 'archived')),
    row_version integer NOT NULL CHECK (row_version > 0),
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    UNIQUE (id, tenant_id),
    UNIQUE (tenant_id, code)
);
CREATE INDEX training_courses_catalog ON public.training_courses(tenant_id, lower(title), id);

CREATE TABLE public.training_assignments (
    id uuid PRIMARY KEY,
    tenant_id uuid NOT NULL,
    employee_id uuid NOT NULL,
    course_id uuid NOT NULL,
    course_code varchar(32) NOT NULL,
    course_title varchar(160) NOT NULL,
    status varchar(10) NOT NULL CHECK (status IN ('assigned', 'completed', 'cancelled')),
    due_on date,
    completed_on date,
    row_version integer NOT NULL CHECK (row_version > 0),
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    FOREIGN KEY (employee_id, tenant_id)
        REFERENCES public.employee_profiles(id, tenant_id) ON DELETE RESTRICT,
    FOREIGN KEY (course_id, tenant_id)
        REFERENCES public.training_courses(id, tenant_id) ON DELETE RESTRICT,
    CHECK ((status = 'completed') = (completed_on IS NOT NULL)),
    CHECK (due_on IS NULL OR due_on >= (created_at AT TIME ZONE 'UTC')::date),
    CHECK (completed_on IS NULL OR completed_on >= (created_at AT TIME ZONE 'UTC')::date)
);
CREATE UNIQUE INDEX training_assignment_single_open
    ON public.training_assignments(tenant_id, employee_id, course_id) WHERE status = 'assigned';
CREATE INDEX training_assignment_timeline
    ON public.training_assignments(tenant_id, employee_id, created_at DESC, id);
CREATE INDEX training_assignment_by_course
    ON public.training_assignments(tenant_id, course_id);

REVOKE ALL ON public.training_courses, public.training_assignments FROM PUBLIC, pmcloud_app;
GRANT SELECT, INSERT, UPDATE (title, description, status, row_version, updated_at)
    ON public.training_courses TO pmcloud_app;
GRANT SELECT, INSERT, UPDATE (status, completed_on, row_version, updated_at)
    ON public.training_assignments TO pmcloud_app;
""")
    for table in ("training_courses", "training_assignments"):
        op.execute(f"""
ALTER TABLE public.{table} ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.{table} FORCE ROW LEVEL SECURITY;
CREATE POLICY training_company_admin ON public.{table} TO pmcloud_app USING (
    tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid
    AND public.qms_access_actor_is_active()
    AND EXISTS (
        SELECT 1 FROM public.memberships AS m
        WHERE m.tenant_id = {table}.tenant_id
          AND m.user_id = NULLIF(current_setting('app.user_id', true), '')::uuid
          AND m.status = 'active' AND m.role IN ('owner', 'admin')
    )
);
""")
    op.execute("""
CREATE FUNCTION public.guard_training_course() RETURNS trigger LANGUAGE plpgsql
SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'active' OR NEW.row_version <> 1 THEN
            RAISE EXCEPTION 'invalid initial course state' USING ERRCODE = '23514';
        END IF;
    ELSIF NEW.row_version <> OLD.row_version + 1
        OR (OLD.status = 'archived' AND NEW.status = 'archived')
        OR (OLD.status <> NEW.status AND (NEW.title, NEW.description)
            IS DISTINCT FROM (OLD.title, OLD.description)) THEN
        RAISE EXCEPTION 'invalid course change' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;
CREATE FUNCTION public.guard_training_assignment() RETURNS trigger LANGUAGE plpgsql
SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'assigned' OR NEW.row_version <> 1 THEN
            RAISE EXCEPTION 'invalid initial training assignment' USING ERRCODE = '23514';
        END IF;
        SELECT c.code, c.title INTO NEW.course_code, NEW.course_title
        FROM public.training_courses AS c
        WHERE c.tenant_id = NEW.tenant_id AND c.id = NEW.course_id AND c.status = 'active'
        FOR SHARE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'active company course required' USING ERRCODE = '23514';
        END IF;
        PERFORM 1 FROM public.employee_profiles AS e
        WHERE e.tenant_id = NEW.tenant_id AND e.id = NEW.employee_id AND e.status = 'active'
        FOR SHARE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'active company employee required' USING ERRCODE = '23514';
        END IF;
    ELSIF OLD.status <> 'assigned' OR NEW.status NOT IN ('completed', 'cancelled')
        OR NEW.row_version <> OLD.row_version + 1
        OR NEW.completed_on > (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date THEN
        RAISE EXCEPTION 'invalid training assignment transition' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.guard_training_course(), public.guard_training_assignment()
    FROM PUBLIC, pmcloud_app;
CREATE TRIGGER training_course_guard BEFORE INSERT OR UPDATE ON public.training_courses
    FOR EACH ROW EXECUTE FUNCTION public.guard_training_course();
CREATE TRIGGER training_assignment_guard BEFORE INSERT OR UPDATE ON public.training_assignments
    FOR EACH ROW EXECUTE FUNCTION public.guard_training_assignment();
""")


def downgrade() -> None:
    op.execute("""
LOCK TABLE public.training_courses, public.training_assignments IN ACCESS EXCLUSIVE MODE;
CREATE POLICY training_course_downgrade ON public.training_courses
    FOR SELECT TO CURRENT_USER USING (true);
CREATE POLICY training_assignment_downgrade ON public.training_assignments
    FOR SELECT TO CURRENT_USER USING (true);
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM public.training_courses)
       OR EXISTS (SELECT 1 FROM public.training_assignments) THEN
        RAISE EXCEPTION 'cannot discard training records' USING ERRCODE = '55000';
    END IF;
END $$;
DROP TABLE public.training_assignments, public.training_courses;
DROP FUNCTION public.guard_training_assignment(), public.guard_training_course();
ALTER TABLE public.employee_profiles DROP CONSTRAINT employee_profile_company_key;
""")
    _update_audit_constraint(downgrade=True)
