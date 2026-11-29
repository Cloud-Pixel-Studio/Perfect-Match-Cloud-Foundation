# ruff: noqa: S608 -- fixed schema identifiers and audit actions.
"""Preserve scheduled training sessions and employee attendance."""

from alembic import op

revision = "0067_training_sessions"
down_revision = "0066_employee_training"
branch_labels = None
depends_on = None


def _audit_constraint(*, downgrade: bool = False) -> None:
    actions = (
        "''training_session.created'', ''training_session.rescheduled'', "
        "''training_session.closed'', ''training_session.cancelled'', "
        "''training_attendance.enrolled'', ''training_attendance.recorded''"
    )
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
    _audit_constraint()
    op.execute("""
ALTER TABLE public.training_assignments
    ADD CONSTRAINT training_assignment_company_key UNIQUE (id, tenant_id);

CREATE TABLE public.training_sessions (
    id uuid PRIMARY KEY,
    tenant_id uuid NOT NULL,
    course_id uuid NOT NULL,
    course_code varchar(32) NOT NULL,
    course_title varchar(160) NOT NULL,
    starts_at timestamptz NOT NULL,
    ends_at timestamptz NOT NULL CHECK (ends_at > starts_at),
    location varchar(160) NOT NULL,
    status varchar(10) NOT NULL CHECK (status IN ('scheduled', 'closed', 'cancelled')),
    row_version integer NOT NULL CHECK (row_version > 0),
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    UNIQUE(id, tenant_id),
    FOREIGN KEY (course_id, tenant_id) REFERENCES public.training_courses(id, tenant_id)
        ON DELETE RESTRICT
);
CREATE INDEX training_session_calendar ON public.training_sessions(tenant_id, starts_at DESC, id);

CREATE TABLE public.training_attendance (
    id uuid PRIMARY KEY,
    tenant_id uuid NOT NULL,
    session_id uuid NOT NULL,
    assignment_id uuid NOT NULL,
    employee_id uuid NOT NULL,
    status varchar(10) NOT NULL CHECK (status IN ('pending', 'present', 'absent', 'excused')),
    row_version integer NOT NULL CHECK (row_version > 0),
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    UNIQUE(session_id, employee_id),
    FOREIGN KEY (session_id, tenant_id) REFERENCES public.training_sessions(id, tenant_id)
        ON DELETE RESTRICT,
    FOREIGN KEY (assignment_id, tenant_id) REFERENCES public.training_assignments(id, tenant_id)
        ON DELETE RESTRICT,
    FOREIGN KEY (employee_id, tenant_id) REFERENCES public.employee_profiles(id, tenant_id)
        ON DELETE RESTRICT
);
CREATE INDEX training_attendance_roster ON public.training_attendance(tenant_id, session_id, id);

REVOKE ALL ON public.training_sessions, public.training_attendance FROM PUBLIC, pmcloud_app;
GRANT SELECT, INSERT, UPDATE (starts_at, ends_at, location, status, row_version, updated_at)
    ON public.training_sessions TO pmcloud_app;
GRANT SELECT, INSERT, UPDATE (status, row_version, updated_at)
    ON public.training_attendance TO pmcloud_app;
""")
    for table in ("training_sessions", "training_attendance"):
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
CREATE FUNCTION public.guard_training_session() RETURNS trigger LANGUAGE plpgsql
SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    has_records boolean;
    has_pending boolean;
    has_roster boolean;
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'scheduled' OR NEW.row_version <> 1 THEN
            RAISE EXCEPTION 'invalid initial training session' USING ERRCODE = '23514';
        END IF;
        SELECT c.code, c.title INTO NEW.course_code, NEW.course_title
        FROM public.training_courses AS c
        WHERE c.id = NEW.course_id AND c.tenant_id = NEW.tenant_id AND c.status = 'active'
        FOR SHARE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'active company course required' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
    END IF;
    IF OLD.status <> 'scheduled' OR NEW.row_version <> OLD.row_version + 1
       OR (NEW.status <> OLD.status AND (NEW.starts_at, NEW.ends_at, NEW.location)
           IS DISTINCT FROM (OLD.starts_at, OLD.ends_at, OLD.location)) THEN
        RAISE EXCEPTION 'invalid training session transition' USING ERRCODE = '23514';
    END IF;
    SELECT count(*) > 0, COALESCE(bool_or(status <> 'pending'), false),
        COALESCE(bool_or(status = 'pending'), false)
    INTO has_roster, has_records, has_pending FROM public.training_attendance
    WHERE tenant_id = OLD.tenant_id AND session_id = OLD.id;
    IF (NEW.status IN ('scheduled', 'cancelled') AND has_records)
       OR (NEW.status = 'closed'
           AND (NOT has_roster OR has_pending OR OLD.ends_at > clock_timestamp())) THEN
        RAISE EXCEPTION 'session has incompatible attendance or time' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE FUNCTION public.guard_training_attendance() RETURNS trigger LANGUAGE plpgsql
SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    session_row public.training_sessions%ROWTYPE;
BEGIN
    -- Serialize enrollment and attendance with edits, cancellation and closure.
    SELECT * INTO session_row FROM public.training_sessions
    WHERE id = NEW.session_id AND tenant_id = NEW.tenant_id AND status = 'scheduled'
    FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'scheduled company session required' USING ERRCODE = '23514';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'pending' OR NEW.row_version <> 1 THEN
            RAISE EXCEPTION 'invalid initial attendance status' USING ERRCODE = '23514';
        END IF;
        SELECT a.employee_id INTO NEW.employee_id FROM public.training_assignments AS a
        JOIN public.employee_profiles AS e ON e.id = a.employee_id AND e.tenant_id = a.tenant_id
        WHERE a.id = NEW.assignment_id AND a.tenant_id = NEW.tenant_id
            AND a.course_id = session_row.course_id
            AND a.status = 'assigned' AND e.status = 'active'
        FOR SHARE OF a, e;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'open assignment for this course and employee required'
                USING ERRCODE = '23514';
        END IF;
    ELSIF NEW.status = 'pending' OR NEW.row_version <> OLD.row_version + 1
          OR session_row.starts_at > clock_timestamp() THEN
        RAISE EXCEPTION 'attendance may only be recorded after the session starts'
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.guard_training_session(), public.guard_training_attendance()
    FROM PUBLIC, pmcloud_app;
CREATE TRIGGER training_session_guard BEFORE INSERT OR UPDATE ON public.training_sessions
    FOR EACH ROW EXECUTE FUNCTION public.guard_training_session();
CREATE TRIGGER training_attendance_guard BEFORE INSERT OR UPDATE ON public.training_attendance
    FOR EACH ROW EXECUTE FUNCTION public.guard_training_attendance();
""")


def downgrade() -> None:
    op.execute("""
LOCK TABLE public.training_sessions, public.training_attendance IN ACCESS EXCLUSIVE MODE;
CREATE POLICY training_session_downgrade ON public.training_sessions
    FOR SELECT TO CURRENT_USER USING (true);
CREATE POLICY training_attendance_downgrade ON public.training_attendance
    FOR SELECT TO CURRENT_USER USING (true);
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM public.training_sessions)
        OR EXISTS (SELECT 1 FROM public.training_attendance) THEN
        RAISE EXCEPTION 'cannot discard training sessions and attendance' USING ERRCODE = '55000';
    END IF;
END $$;
DROP TABLE public.training_attendance, public.training_sessions;
DROP FUNCTION public.guard_training_attendance(), public.guard_training_session();
ALTER TABLE public.training_assignments DROP CONSTRAINT training_assignment_company_key;
""")
    _audit_constraint(downgrade=True)
