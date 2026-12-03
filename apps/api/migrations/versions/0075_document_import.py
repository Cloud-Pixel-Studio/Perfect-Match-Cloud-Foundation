"""Retain immutable source provenance for imported document drafts."""

from alembic import op

revision = "0075_document_import"
down_revision = "0074_design_development"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
CREATE TABLE public.qms_document_import_entries (
    tenant_id uuid NOT NULL,
    unit_id uuid NOT NULL,
    actor_user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
    batch_id uuid NOT NULL,
    ordinal integer NOT NULL CHECK (ordinal BETWEEN 1 AND 50),
    payload_sha256 varchar(64) NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
    source_system varchar(80) NOT NULL CHECK (length(btrim(source_system))>0),
    source_id varchar(120) NOT NULL CHECK (length(btrim(source_id))>0),
    source_revision varchar(60) NOT NULL CHECK (length(btrim(source_revision))>0),
    source_process varchar(120) NOT NULL CHECK (length(btrim(source_process))>0),
    document_id uuid NOT NULL UNIQUE,
    revision_id uuid NOT NULL UNIQUE,
    created_at timestamptz NOT NULL,
    PRIMARY KEY (tenant_id,unit_id,actor_user_id,batch_id,ordinal),
    FOREIGN KEY (document_id,tenant_id,unit_id)
        REFERENCES public.qms_documents(id,tenant_id,unit_id) ON DELETE RESTRICT,
    FOREIGN KEY (revision_id,document_id,tenant_id)
        REFERENCES public.qms_document_revisions(id,document_id,tenant_id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX document_import_source_unique ON public.qms_document_import_entries
    (tenant_id,unit_id,lower(source_system),source_id);
REVOKE ALL ON public.qms_document_import_entries FROM PUBLIC,pmcloud_app;
GRANT SELECT,INSERT ON public.qms_document_import_entries TO pmcloud_app;
ALTER TABLE public.qms_document_import_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.qms_document_import_entries FORCE ROW LEVEL SECURITY;
CREATE POLICY document_import_read ON public.qms_document_import_entries FOR SELECT TO pmcloud_app
USING (
    tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid
    AND actor_user_id=NULLIF(current_setting('app.user_id',true),'')::uuid
    AND public.qms_has_capability('projects.manage',unit_id)
    AND public.qms_has_capability('documents.author',unit_id)
    AND public.qms_has_capability('processes.read',unit_id)
);
CREATE POLICY document_import_insert ON public.qms_document_import_entries FOR INSERT TO pmcloud_app
WITH CHECK (
    tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid
    AND actor_user_id=NULLIF(current_setting('app.user_id',true),'')::uuid
    AND public.qms_has_capability('projects.manage',unit_id)
    AND public.qms_has_capability('documents.author',unit_id)
    AND public.qms_has_capability('processes.read',unit_id)
    AND EXISTS (
        SELECT 1 FROM public.qms_documents d
        JOIN public.qms_document_revisions r ON r.document_id=d.id AND r.tenant_id=d.tenant_id
        JOIN public.qms_processes p
            ON (p.id,p.tenant_id,p.unit_id)=(d.process_id,d.tenant_id,d.unit_id)
        WHERE d.id=qms_document_import_entries.document_id
          AND r.id=qms_document_import_entries.revision_id
          AND d.tenant_id=qms_document_import_entries.tenant_id
          AND d.unit_id=qms_document_import_entries.unit_id
          AND d.created_by_user_id=qms_document_import_entries.actor_user_id
          AND r.prepared_by_user_id=qms_document_import_entries.actor_user_id
          AND p.status='active'
          AND d.xmin=pg_current_xact_id()::xid AND r.xmin=pg_current_xact_id()::xid
          AND d.status='draft' AND r.status='draft' AND r.file_state='missing'
          AND d.current_revision_id IS NULL AND d.row_version=1 AND r.row_version=1
    )
);
""")


def downgrade() -> None:
    op.execute("""
LOCK TABLE public.qms_document_import_entries IN ACCESS EXCLUSIVE MODE;
ALTER TABLE public.qms_document_import_entries NO FORCE ROW LEVEL SECURITY;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM public.qms_document_import_entries) THEN
        RAISE EXCEPTION 'Cannot remove recorded document import provenance';
    END IF;
END $$;
DROP TABLE public.qms_document_import_entries;
""")
