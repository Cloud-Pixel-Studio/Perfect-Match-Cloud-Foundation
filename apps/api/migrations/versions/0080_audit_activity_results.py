# ruff: noqa: E501 -- static scoped migration SQL.
"""Append-only results and controlled evidence for the frozen audit agenda."""

from alembic import op

revision = "0080_audit_activity_results"
down_revision = "0079_internal_audit_start"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
ALTER TABLE public.qms_audit_agenda_items ADD CONSTRAINT audit_agenda_result_identity
 UNIQUE(id,audit_id,tenant_id,unit_id);
CREATE TABLE public.qms_audit_activity_results (
 id uuid PRIMARY KEY,
 agenda_item_id uuid NOT NULL, audit_id uuid NOT NULL, tenant_id uuid NOT NULL, unit_id uuid NOT NULL,
 result_version integer NOT NULL CHECK(result_version>0),
 source_audit_version integer NOT NULL CHECK(source_audit_version>0),
 source_agenda_version integer NOT NULL CHECK(source_agenda_version>0),
 outcome varchar(20) NOT NULL CHECK(outcome IN ('completed','not_performed')),
 notes text NOT NULL CHECK(length(btrim(notes))>0 AND length(notes)<=4000),
 actor_user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
 actor_name_snapshot varchar(160) NOT NULL,
 recorded_at timestamptz NOT NULL,
 document_id uuid, document_revision_id uuid,
 document_code_snapshot varchar(40), document_revision_snapshot varchar(40),
 file_sha256 varchar(64),
 FOREIGN KEY(agenda_item_id,audit_id,tenant_id,unit_id)
  REFERENCES public.qms_audit_agenda_items(id,audit_id,tenant_id,unit_id) ON DELETE RESTRICT,
 FOREIGN KEY(document_revision_id,document_id,tenant_id)
  REFERENCES public.qms_document_revisions(id,document_id,tenant_id) ON DELETE RESTRICT,
 UNIQUE(agenda_item_id,result_version),
 CHECK((document_revision_id IS NULL AND document_id IS NULL AND document_code_snapshot IS NULL
    AND document_revision_snapshot IS NULL AND file_sha256 IS NULL)
   OR (document_revision_id IS NOT NULL AND document_id IS NOT NULL AND document_code_snapshot IS NOT NULL
    AND document_revision_snapshot IS NOT NULL AND file_sha256 IS NOT NULL))
);

REVOKE ALL ON public.qms_audit_activity_results FROM PUBLIC,pmcloud_app;
GRANT SELECT,INSERT ON public.qms_audit_activity_results TO pmcloud_app;
ALTER TABLE public.qms_audit_activity_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.qms_audit_activity_results FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_activity_result_read ON public.qms_audit_activity_results FOR SELECT USING (
 tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid
 AND public.qms_has_capability('audits.read',unit_id)
 AND public.qms_has_capability('documents.read',unit_id)
);
CREATE POLICY audit_activity_result_insert ON public.qms_audit_activity_results FOR INSERT WITH CHECK (
 tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid
 AND actor_user_id=NULLIF(current_setting('app.user_id',true),'')::uuid
 AND public.qms_has_capability('audits.read',unit_id)
 AND public.qms_has_capability('documents.read',unit_id)
 AND public.qms_has_capability('audits.execute',unit_id)
);

CREATE FUNCTION public.validate_qms_audit_activity_result() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
DECLARE
 actor uuid := NULLIF(current_setting('app.user_id',true),'')::uuid;
 previous integer;
BEGIN
 -- The API uses this same transaction lock before checking for a replay.
 PERFORM pg_advisory_xact_lock(hashtextextended('audit-activity-result:'||NEW.agenda_item_id::text,0));
 IF actor IS NULL OR NEW.actor_user_id IS DISTINCT FROM actor
  OR NOT public.qms_has_capability('audits.read',NEW.unit_id)
  OR NOT public.qms_has_capability('documents.read',NEW.unit_id)
  OR NOT public.qms_has_capability('audits.execute',NEW.unit_id) THEN
  RAISE EXCEPTION 'audit execution authority required' USING ERRCODE='42501';
 END IF;

 SELECT a.row_version INTO NEW.source_agenda_version
 FROM public.qms_audit_agenda_items a
 JOIN public.qms_internal_audits p ON p.id=a.audit_id AND p.tenant_id=a.tenant_id AND p.unit_id=a.unit_id
 JOIN public.qms_audit_team_members t ON t.id=a.auditor_team_member_id AND t.audit_id=a.audit_id
  AND t.tenant_id=a.tenant_id AND t.unit_id=a.unit_id
 WHERE a.id=NEW.agenda_item_id AND a.audit_id=NEW.audit_id AND a.tenant_id=NEW.tenant_id
  AND a.unit_id=NEW.unit_id AND a.status='active' AND t.user_id=actor
  AND t.status='active' AND t.team_role='auditor'
  AND p.state='in_progress' AND p.start_readiness_id IS NOT NULL
  AND p.row_version=NEW.source_audit_version;
 IF NEW.source_agenda_version IS NULL THEN
  RAISE EXCEPTION 'audit activity must belong to the assigned auditor and current started plan' USING ERRCODE='23514';
 END IF;
 SELECT max(result_version) INTO previous FROM public.qms_audit_activity_results WHERE agenda_item_id=NEW.agenda_item_id;
 IF NEW.result_version<>COALESCE(previous,0)+1 THEN
  RAISE EXCEPTION 'audit activity result changed' USING ERRCODE='23514';
 END IF;

 NEW.document_id:=NULL;
 NEW.document_code_snapshot:=NULL;
 NEW.document_revision_snapshot:=NULL;
 NEW.file_sha256:=NULL;
 IF NEW.document_revision_id IS NOT NULL THEN
  SELECT d.id,d.code,r.revision,r.file_sha256
   INTO NEW.document_id,NEW.document_code_snapshot,NEW.document_revision_snapshot,NEW.file_sha256
  FROM public.qms_document_revisions r JOIN public.qms_documents d
   ON d.id=r.document_id AND d.tenant_id=r.tenant_id
  WHERE r.id=NEW.document_revision_id AND d.tenant_id=NEW.tenant_id AND d.unit_id=NEW.unit_id
   AND d.status='active' AND r.status='active' AND r.file_state='clean' AND r.file_sha256 IS NOT NULL;
  IF NEW.document_id IS NULL THEN
   RAISE EXCEPTION 'execution evidence must be a released clean document in this unit' USING ERRCODE='23514';
  END IF;
 END IF;
 SELECT d.display_name INTO NEW.actor_name_snapshot
 FROM public.organization_member_directory() d WHERE d.user_id=actor;
 NEW.recorded_at:=clock_timestamp();
 RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION public.validate_qms_audit_activity_result() FROM PUBLIC,pmcloud_app;
CREATE TRIGGER audit_activity_result_validate BEFORE INSERT ON public.qms_audit_activity_results
 FOR EACH ROW EXECUTE FUNCTION public.validate_qms_audit_activity_result();
""")


def downgrade() -> None:
    op.execute("""
ALTER TABLE public.qms_audit_activity_results NO FORCE ROW LEVEL SECURITY;
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM public.qms_audit_activity_results) THEN
  RAISE EXCEPTION 'cannot discard internal audit activity results';
 END IF;
END $$;
DROP TABLE public.qms_audit_activity_results;
DROP FUNCTION public.validate_qms_audit_activity_result();
ALTER TABLE public.qms_audit_agenda_items DROP CONSTRAINT audit_agenda_result_identity;
""")
