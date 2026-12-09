# ruff: noqa: E501 -- static migration SQL.
"""Preserve the scoped audit finding that originated each linked NCR."""

from alembic import op

revision = "0082_audit_finding_ncr"
down_revision = "0081_audit_findings"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
ALTER TABLE public.qms_audit_findings ADD CONSTRAINT audit_finding_unit_identity
 UNIQUE(id,tenant_id,unit_id);
CREATE TABLE public.qms_audit_finding_ncrs (
 finding_id uuid PRIMARY KEY,
 ncr_id uuid NOT NULL UNIQUE,
 tenant_id uuid NOT NULL, unit_id uuid NOT NULL, process_id uuid NOT NULL,
 actor_id uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 intake_code varchar(40) NOT NULL,
 intake_severity varchar(8) NOT NULL CHECK(intake_severity IN ('minor','major','critical')),
 intake_name_hash char(64) NOT NULL, intake_description_hash char(64) NOT NULL,
 FOREIGN KEY(finding_id,tenant_id,unit_id)
  REFERENCES public.qms_audit_findings(id,tenant_id,unit_id) ON DELETE RESTRICT,
 FOREIGN KEY(ncr_id,tenant_id,unit_id,process_id)
  REFERENCES public.qms_nonconformities(id,tenant_id,unit_id,process_id) ON DELETE RESTRICT
);
REVOKE ALL ON public.qms_audit_finding_ncrs FROM PUBLIC,pmcloud_app;
GRANT SELECT,INSERT ON public.qms_audit_finding_ncrs TO pmcloud_app;
ALTER TABLE public.qms_audit_finding_ncrs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.qms_audit_finding_ncrs FORCE ROW LEVEL SECURITY;
CREATE POLICY finding_ncr_read ON public.qms_audit_finding_ncrs FOR SELECT USING (
 tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid
 AND public.qms_has_capability('audits.read',unit_id)
 AND public.qms_has_capability('documents.read',unit_id)
 AND public.qms_has_capability('ncr.read',unit_id)
);
CREATE POLICY finding_ncr_insert ON public.qms_audit_finding_ncrs FOR INSERT WITH CHECK (
 tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid
 AND actor_id=NULLIF(current_setting('app.user_id',true),'')::uuid
 AND public.qms_has_capability('audits.read',unit_id)
 AND public.qms_has_capability('documents.read',unit_id)
 AND public.qms_has_capability('ncr.read',unit_id)
 AND public.qms_has_capability('ncr.manage',unit_id)
 AND public.qms_has_capability('processes.read',unit_id)
);

CREATE FUNCTION public.validate_audit_finding_ncr() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
DECLARE
 actor uuid:=NULLIF(current_setting('app.user_id',true),'')::uuid;
 activity_id uuid;
 draft_name text;
 draft_description text;
BEGIN
 SELECT agenda_item_id INTO activity_id FROM public.qms_audit_findings
 WHERE id=NEW.finding_id AND tenant_id=NEW.tenant_id AND unit_id=NEW.unit_id;
 IF activity_id IS NULL THEN
  RAISE EXCEPTION 'audit finding scope unavailable' USING ERRCODE='23514';
 END IF;
 -- Revalidate after serializing with both withdrawal and the other intake requests.
 PERFORM pg_advisory_xact_lock(hashtextextended('audit-activity-result:'||activity_id::text,0));
 SELECT n.name,n.description INTO draft_name,draft_description FROM public.qms_audit_findings f
  JOIN public.qms_audit_agenda_items a ON (a.id,a.audit_id,a.tenant_id,a.unit_id)=
   (f.agenda_item_id,f.audit_id,f.tenant_id,f.unit_id)
  JOIN public.qms_internal_audits p ON (p.id,p.tenant_id,p.unit_id)=(f.audit_id,f.tenant_id,f.unit_id)
  LEFT JOIN public.qms_audit_scopes s ON (s.id,s.audit_id,s.tenant_id,s.unit_id)=
   (a.scope_id,f.audit_id,f.tenant_id,f.unit_id)
  JOIN public.qms_nonconformities n ON (n.id,n.tenant_id,n.unit_id,n.process_id)=
   (NEW.ncr_id,f.tenant_id,f.unit_id,NEW.process_id)
  WHERE f.id=NEW.finding_id AND f.tenant_id=NEW.tenant_id AND f.unit_id=NEW.unit_id
   AND f.classification='nonconformity' AND f.withdrawn_at IS NULL
   AND a.status='active'
   AND p.state='in_progress' AND p.start_readiness_id IS NOT NULL
   AND (a.scope_id IS NULL OR (s.status='active' AND (s.process_id IS NULL OR s.process_id=NEW.process_id)))
   AND n.source_type='audit' AND n.state='draft' AND n.row_version=1 AND n.created_by_user_id=actor
   AND n.code=NEW.intake_code AND n.severity=NEW.intake_severity
   AND n.detected_date=(f.recorded_at AT TIME ZONE 'UTC')::date;
 IF NOT FOUND THEN
  RAISE EXCEPTION 'NCR requires an active nonconformity and original scoped draft' USING ERRCODE='23514';
 END IF;
 NEW.intake_name_hash:=encode(sha256(convert_to(draft_name,'UTF8')),'hex');
 NEW.intake_description_hash:=encode(sha256(convert_to(draft_description,'UTF8')),'hex');
 NEW.recorded_at:=clock_timestamp();
 RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION public.validate_audit_finding_ncr() FROM PUBLIC,pmcloud_app;
CREATE TRIGGER finding_ncr_validate BEFORE INSERT ON public.qms_audit_finding_ncrs
 FOR EACH ROW EXECUTE FUNCTION public.validate_audit_finding_ncr();
""")


def downgrade() -> None:
    op.execute("""
ALTER TABLE public.qms_audit_finding_ncrs NO FORCE ROW LEVEL SECURITY;
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM public.qms_audit_finding_ncrs) THEN
  RAISE EXCEPTION 'cannot discard audit finding NCR links';
 END IF;
END $$;
DROP TABLE public.qms_audit_finding_ncrs;
DROP FUNCTION public.validate_audit_finding_ncr();
ALTER TABLE public.qms_audit_findings DROP CONSTRAINT audit_finding_unit_identity;
""")
