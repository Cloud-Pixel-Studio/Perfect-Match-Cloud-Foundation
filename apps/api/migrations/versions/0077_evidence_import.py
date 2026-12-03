"""Keep immutable provenance for imported control evidence drafts."""

from alembic import op

revision = "0077_evidence_import"
down_revision = "0076_document_import_review"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
CREATE TABLE public.qms_evidence_import_entries (
    tenant_id uuid NOT NULL,
    unit_id uuid NOT NULL,
    actor_user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
    batch_id uuid NOT NULL,
    ordinal integer NOT NULL CHECK (ordinal BETWEEN 1 AND 50),
    control_instance_id uuid NOT NULL,
    evidence_id uuid NOT NULL UNIQUE,
    source_system varchar(80) NOT NULL CHECK (length(btrim(source_system))>0),
    source_id varchar(120) NOT NULL CHECK (length(btrim(source_id))>0),
    source_control varchar(120) NOT NULL CHECK (length(btrim(source_control))>0),
    payload_sha256 varchar(64) NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
    imported_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    PRIMARY KEY (tenant_id,unit_id,actor_user_id,batch_id,ordinal),
    FOREIGN KEY (evidence_id,tenant_id,unit_id)
        REFERENCES public.qms_control_instance_evidence(id,tenant_id,unit_id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX evidence_import_source_unique ON public.qms_evidence_import_entries
    (tenant_id,unit_id,lower(source_system),source_id);
REVOKE ALL ON public.qms_evidence_import_entries FROM PUBLIC,pmcloud_app;
GRANT SELECT,INSERT ON public.qms_evidence_import_entries TO pmcloud_app;
ALTER TABLE public.qms_evidence_import_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.qms_evidence_import_entries FORCE ROW LEVEL SECURITY;
CREATE POLICY evidence_import_read ON public.qms_evidence_import_entries FOR SELECT TO pmcloud_app
USING (
    tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid
    AND actor_user_id=NULLIF(current_setting('app.user_id',true),'')::uuid
    AND public.qms_has_capability('projects.manage',unit_id)
    AND public.qms_has_capability('control_instances.manage',unit_id)
);
CREATE POLICY evidence_import_insert ON public.qms_evidence_import_entries FOR INSERT TO pmcloud_app
WITH CHECK (
    tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid
    AND actor_user_id=NULLIF(current_setting('app.user_id',true),'')::uuid
    AND public.qms_has_capability('projects.manage',unit_id)
    AND public.qms_has_capability('control_instances.manage',unit_id)
    AND EXISTS (
        SELECT 1 FROM public.qms_control_instance_evidence e
        WHERE (e.id,e.tenant_id,e.unit_id,e.control_instance_id)=
              (qms_evidence_import_entries.evidence_id,qms_evidence_import_entries.tenant_id,
               qms_evidence_import_entries.unit_id,qms_evidence_import_entries.control_instance_id)
          AND e.status='draft' AND e.row_version=2
          AND e.submitted_by_user_id IS NULL AND e.reviewed_by_user_id IS NULL
          AND (length(btrim(e.evidence_summary))>0 OR e.document_revision_id IS NOT NULL)
          AND e.xmin=pg_current_xact_id()::xid
    )
);
""")


def downgrade() -> None:
    op.execute("""
LOCK TABLE public.qms_evidence_import_entries IN ACCESS EXCLUSIVE MODE;
ALTER TABLE public.qms_evidence_import_entries NO FORCE ROW LEVEL SECURITY;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM public.qms_evidence_import_entries) THEN
        RAISE EXCEPTION 'Cannot remove recorded evidence import provenance';
    END IF;
END $$;
DROP TABLE public.qms_evidence_import_entries;
""")
