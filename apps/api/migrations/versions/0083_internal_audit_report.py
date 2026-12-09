# ruff: noqa: E501 -- static migration SQL.
"""Capture fieldwork, report versions and independent closure decisions."""

from alembic import op

revision = "0083_internal_audit_report"
down_revision = "0082_audit_finding_ncr"
branch_labels = None
depends_on = None

_CAPTURE = """
CREATE FUNCTION public.qms_audit_report_snapshot(p_audit uuid,p_unit uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog,public AS $$
WITH parent AS (
 SELECT id,tenant_id,unit_id FROM public.qms_internal_audits
 WHERE id=p_audit AND unit_id=p_unit AND public.qms_has_capability('documents.read',unit_id)
), activities AS (
 SELECT a.id,a.sequence,a.title,r.id AS result_id,r.result_version,r.outcome,r.document_code_snapshot,
        r.document_revision_id,r.document_revision_snapshot,r.file_sha256
 FROM parent p JOIN public.qms_audit_agenda_items a ON (a.audit_id,a.tenant_id,a.unit_id)=(p.id,p.tenant_id,p.unit_id)
 LEFT JOIN LATERAL (
  SELECT * FROM public.qms_audit_activity_results r
  WHERE (r.agenda_item_id,r.audit_id,r.tenant_id,r.unit_id)=(a.id,a.audit_id,a.tenant_id,a.unit_id)
  ORDER BY r.result_version DESC LIMIT 1
 ) r ON true WHERE a.status='active'
), findings AS (
 SELECT f.id,f.agenda_item_id,f.title,f.classification,f.source_result_id,f.source_result_version,
        f.criterion_id,f.criterion_reference,f.withdrawn_at IS NOT NULL AS withdrawn
 FROM parent p JOIN public.qms_audit_findings f ON (f.audit_id,f.tenant_id,f.unit_id)=(p.id,p.tenant_id,p.unit_id)
)
SELECT jsonb_build_object(
 'activities',COALESCE((SELECT jsonb_agg(to_jsonb(a) ORDER BY a.sequence,a.id) FROM activities a),'[]'),
 'findings',COALESCE((SELECT jsonb_agg(to_jsonb(f) ORDER BY f.agenda_item_id,f.id) FROM findings f),'[]')
) FROM parent;
$$;
REVOKE ALL ON FUNCTION public.qms_audit_report_snapshot(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.qms_audit_report_snapshot(uuid,uuid) TO pmcloud_app;

CREATE FUNCTION public.qms_lock_audit_report(p_audit uuid,p_unit uuid) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
DECLARE activity uuid;
BEGIN
 IF NOT EXISTS(
  SELECT 1 FROM public.qms_internal_audits a WHERE a.id=p_audit AND a.unit_id=p_unit
   AND (public.qms_has_capability('audits.review',p_unit)
    OR (a.lead_auditor_user_id=NULLIF(current_setting('app.user_id',true),'')::uuid
        AND public.qms_has_capability('audits.execute',p_unit)))
 ) OR NOT public.qms_has_capability('documents.read',p_unit) THEN
  RAISE EXCEPTION 'audit report scope unavailable' USING ERRCODE='42501';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('audit-report:'||p_audit::text,0));
 FOR activity IN SELECT id FROM public.qms_audit_agenda_items
  WHERE audit_id=p_audit AND unit_id=p_unit AND status='active' ORDER BY id
 LOOP
  PERFORM pg_advisory_xact_lock(hashtextextended('audit-activity-result:'||activity::text,0));
 END LOOP;
END; $$;
REVOKE ALL ON FUNCTION public.qms_lock_audit_report(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.qms_lock_audit_report(uuid,uuid) TO pmcloud_app;

CREATE FUNCTION public.lock_audit_finding_withdrawal() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('audit-activity-result:'||OLD.agenda_item_id::text,0));
 RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION public.lock_audit_finding_withdrawal() FROM PUBLIC,pmcloud_app;
CREATE TRIGGER audit_findings_lock_withdrawal BEFORE UPDATE ON public.qms_audit_findings
 FOR EACH ROW EXECUTE FUNCTION public.lock_audit_finding_withdrawal();
"""

_TABLES = """
ALTER TABLE public.qms_internal_audits DROP CONSTRAINT qms_internal_audit_start_receipt;
ALTER TABLE public.qms_internal_audits ADD CONSTRAINT qms_internal_audit_start_receipt CHECK(
  (state IN ('in_progress','reporting','completed'))=(start_readiness_id IS NOT NULL)
  AND (start_readiness_id IS NULL OR actual_start IS NOT NULL)
);

CREATE TABLE public.qms_audit_reports (
 id uuid PRIMARY KEY, audit_id uuid NOT NULL, tenant_id uuid NOT NULL, unit_id uuid NOT NULL,
 source_audit_version integer NOT NULL CHECK(source_audit_version>0),
 report_version integer NOT NULL CHECK(report_version>0),
 author_id uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT, author_name varchar(160) NOT NULL,
 recorded_at timestamptz NOT NULL, snapshot jsonb NOT NULL, snapshot_digest char(64) NOT NULL,
 conclusion text NOT NULL CHECK(length(btrim(conclusion)) BETWEEN 1 AND 4000),
 follow_up text NOT NULL CHECK(length(follow_up)<=4000),
 UNIQUE(audit_id,report_version), UNIQUE(audit_id,source_audit_version), UNIQUE(id,audit_id,tenant_id,unit_id),
 FOREIGN KEY(audit_id,tenant_id,unit_id) REFERENCES public.qms_internal_audits(id,tenant_id,unit_id) ON DELETE RESTRICT
);
CREATE TABLE public.qms_audit_report_reviews (
 report_id uuid PRIMARY KEY, audit_id uuid NOT NULL, tenant_id uuid NOT NULL, unit_id uuid NOT NULL,
 source_audit_version integer NOT NULL CHECK(source_audit_version>0),
 reviewer_id uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT, reviewer_name varchar(160) NOT NULL,
 recorded_at timestamptz NOT NULL, decision varchar(10) NOT NULL CHECK(decision IN ('approve','return')),
 reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 1 AND 2000),
 FOREIGN KEY(report_id,audit_id,tenant_id,unit_id)
  REFERENCES public.qms_audit_reports(id,audit_id,tenant_id,unit_id) ON DELETE RESTRICT
);
REVOKE ALL ON public.qms_audit_reports,public.qms_audit_report_reviews FROM PUBLIC,pmcloud_app;
GRANT SELECT,INSERT ON public.qms_audit_reports,public.qms_audit_report_reviews TO pmcloud_app;
ALTER TABLE public.qms_audit_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.qms_audit_reports FORCE ROW LEVEL SECURITY;
ALTER TABLE public.qms_audit_report_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.qms_audit_report_reviews FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_report_read ON public.qms_audit_reports FOR SELECT USING (
 tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid
 AND public.qms_has_capability('audits.read',unit_id) AND public.qms_has_capability('documents.read',unit_id)
);
CREATE POLICY audit_report_submit ON public.qms_audit_reports FOR INSERT WITH CHECK (
 tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid
 AND author_id=NULLIF(current_setting('app.user_id',true),'')::uuid
 AND public.qms_has_capability('audits.read',unit_id) AND public.qms_has_capability('documents.read',unit_id)
 AND public.qms_has_capability('audits.execute',unit_id)
);
CREATE POLICY audit_report_review_read ON public.qms_audit_report_reviews FOR SELECT USING (
 tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid
 AND public.qms_has_capability('audits.read',unit_id) AND public.qms_has_capability('documents.read',unit_id)
);
CREATE POLICY audit_report_review_record ON public.qms_audit_report_reviews FOR INSERT WITH CHECK (
 tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid
 AND reviewer_id=NULLIF(current_setting('app.user_id',true),'')::uuid
 AND public.qms_has_capability('audits.read',unit_id) AND public.qms_has_capability('documents.read',unit_id)
 AND public.qms_has_capability('audits.review',unit_id)
);
CREATE POLICY qms_internal_audit_lead_report ON public.qms_internal_audits FOR UPDATE USING (
 tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid
 AND lead_auditor_user_id=NULLIF(current_setting('app.user_id',true),'')::uuid
 AND state='in_progress' AND public.qms_has_capability('audits.read',unit_id)
 AND public.qms_has_capability('audits.execute',unit_id) AND public.qms_has_capability('documents.read',unit_id)
) WITH CHECK (
 tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid
 AND lead_auditor_user_id=NULLIF(current_setting('app.user_id',true),'')::uuid
 AND state='reporting' AND public.qms_has_capability('audits.read',unit_id)
 AND public.qms_has_capability('audits.execute',unit_id) AND public.qms_has_capability('documents.read',unit_id)
);
"""

_VALIDATION = """
CREATE FUNCTION public.validate_audit_report_submission() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
DECLARE parent public.qms_internal_audits%ROWTYPE; expected_digest text;
BEGIN
 PERFORM public.qms_lock_audit_report(NEW.audit_id,NEW.unit_id);
 SELECT * INTO parent FROM public.qms_internal_audits
 WHERE (id,tenant_id,unit_id)=(NEW.audit_id,NEW.tenant_id,NEW.unit_id);
 IF NOT FOUND OR parent.state<>'in_progress' OR parent.row_version<>NEW.source_audit_version
    OR parent.start_readiness_id IS NULL THEN
  RAISE EXCEPTION 'report requires the current started audit version' USING ERRCODE='23514';
 END IF;
 IF parent.lead_auditor_user_id IS DISTINCT FROM NEW.author_id THEN
  RAISE EXCEPTION 'only the lead auditor may submit the report' USING ERRCODE='42501';
 END IF;
 NEW.snapshot:=public.qms_audit_report_snapshot(NEW.audit_id,NEW.unit_id);
 expected_digest:=encode(sha256(convert_to(NEW.snapshot::text,'UTF8')),'hex');
 IF NEW.snapshot_digest IS DISTINCT FROM expected_digest THEN
  RAISE EXCEPTION 'report evidence changed; reread the current snapshot' USING ERRCODE='23514';
 END IF;
 IF jsonb_array_length(NEW.snapshot->'activities')=0 OR EXISTS(
  SELECT 1 FROM jsonb_array_elements(NEW.snapshot->'activities') a WHERE a->>'result_id' IS NULL
 ) THEN
  RAISE EXCEPTION 'every active activity requires an execution outcome' USING ERRCODE='23514';
 END IF;
 IF length(btrim(NEW.follow_up))=0 AND (EXISTS(
  SELECT 1 FROM jsonb_array_elements(NEW.snapshot->'activities') a WHERE a->>'outcome'='not_performed'
 ) OR EXISTS(
  SELECT 1 FROM jsonb_array_elements(NEW.snapshot->'findings') f
  WHERE f->>'classification'='nonconformity' AND f->>'withdrawn'='false'
 )) THEN
  RAISE EXCEPTION 'report requires follow-up for exceptions and nonconformities' USING ERRCODE='23514';
 END IF;
 SELECT COALESCE(max(report_version),0)+1 INTO NEW.report_version FROM public.qms_audit_reports
 WHERE audit_id=NEW.audit_id AND tenant_id=NEW.tenant_id AND unit_id=NEW.unit_id;
 SELECT d.display_name INTO NEW.author_name FROM public.organization_member_directory() d WHERE d.user_id=NEW.author_id;
 NEW.recorded_at:=GREATEST(clock_timestamp(),parent.updated_at+interval '1 microsecond');
 RETURN NEW;
END; $$;

CREATE FUNCTION public.validate_audit_report_review() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
DECLARE parent public.qms_internal_audits%ROWTYPE; report public.qms_audit_reports%ROWTYPE;
BEGIN
 PERFORM public.qms_lock_audit_report(NEW.audit_id,NEW.unit_id);
 SELECT * INTO parent FROM public.qms_internal_audits
 WHERE (id,tenant_id,unit_id)=(NEW.audit_id,NEW.tenant_id,NEW.unit_id);
 IF NOT FOUND OR parent.state<>'reporting' OR parent.row_version<>NEW.source_audit_version THEN
  RAISE EXCEPTION 'review requires the current submitted report' USING ERRCODE='23514';
 END IF;
 SELECT * INTO report FROM public.qms_audit_reports
 WHERE (id,audit_id,tenant_id,unit_id)=(NEW.report_id,NEW.audit_id,NEW.tenant_id,NEW.unit_id)
   AND source_audit_version=parent.row_version-1;
 IF NOT FOUND THEN RAISE EXCEPTION 'review cannot target an earlier report' USING ERRCODE='23514'; END IF;
 IF report.author_id=NEW.reviewer_id OR EXISTS(
  SELECT 1 FROM public.qms_audit_team_members t WHERE (t.audit_id,t.tenant_id,t.unit_id)=(parent.id,parent.tenant_id,parent.unit_id)
  AND t.user_id=NEW.reviewer_id AND t.status='active'
 ) THEN RAISE EXCEPTION 'independent report review required' USING ERRCODE='42501'; END IF;
 SELECT d.display_name INTO NEW.reviewer_name FROM public.organization_member_directory() d WHERE d.user_id=NEW.reviewer_id;
 NEW.recorded_at:=GREATEST(clock_timestamp(),parent.updated_at+interval '1 microsecond');
 RETURN NEW;
END; $$;

CREATE FUNCTION public.validate_qms_audit_reporting() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
DECLARE
 actor uuid:=NULLIF(current_setting('app.user_id',true),'')::uuid;
 report public.qms_audit_reports%ROWTYPE;
 verdict public.qms_audit_report_reviews%ROWTYPE;
BEGIN
 IF NEW.row_version<>OLD.row_version+1 OR
  (to_jsonb(NEW)-ARRAY['state','row_version','updated_at']) IS DISTINCT FROM
  (to_jsonb(OLD)-ARRAY['state','row_version','updated_at']) THEN
  RAISE EXCEPTION 'report workflow cannot change the original plan' USING ERRCODE='23514';
 END IF;
 IF OLD.state='in_progress' AND NEW.state='reporting' THEN
  SELECT * INTO report FROM public.qms_audit_reports
   WHERE (audit_id,tenant_id,unit_id,source_audit_version,author_id)=(OLD.id,OLD.tenant_id,OLD.unit_id,OLD.row_version,actor);
  IF NOT FOUND THEN RAISE EXCEPTION 'report submission receipt required' USING ERRCODE='23514'; END IF;
  NEW.updated_at:=report.recorded_at;
  NEW.actual_end:=(report.recorded_at AT TIME ZONE 'UTC')::date;
  RETURN NEW;
 END IF;
 IF OLD.state='reporting' AND NEW.state IN ('in_progress','completed') THEN
  SELECT * INTO report FROM public.qms_audit_reports
    WHERE (audit_id,tenant_id,unit_id,source_audit_version)=(OLD.id,OLD.tenant_id,OLD.unit_id,OLD.row_version-1);
  SELECT * INTO verdict FROM public.qms_audit_report_reviews
    WHERE (report_id,audit_id,tenant_id,unit_id,source_audit_version,reviewer_id)=(report.id,OLD.id,OLD.tenant_id,OLD.unit_id,OLD.row_version,actor);
  IF NOT FOUND OR (NEW.state='completed') IS DISTINCT FROM (verdict.decision='approve') THEN
   RAISE EXCEPTION 'independent report decision required' USING ERRCODE='23514';
  END IF;
  NEW.updated_at:=verdict.recorded_at;
  IF verdict.decision='approve' THEN
   NEW.completed_at:=verdict.recorded_at;
   NEW.completed_by_user_id:=verdict.reviewer_id;
   NEW.conclusion:=report.conclusion;
  ELSE
   NEW.actual_end:=NULL;
  END IF;
  RETURN NEW;
 END IF;
 RAISE EXCEPTION 'invalid report workflow transition' USING ERRCODE='23514';
END; $$;

CREATE FUNCTION public.apply_qms_audit_report_transition() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
DECLARE target varchar;
BEGIN
 IF TG_TABLE_NAME='qms_audit_reports' THEN target:='reporting';
 ELSIF NEW.decision='approve' THEN target:='completed';
 ELSE target:='in_progress'; END IF;
 UPDATE public.qms_internal_audits SET state=target,row_version=row_version+1
 WHERE (id,tenant_id,unit_id,row_version)=(NEW.audit_id,NEW.tenant_id,NEW.unit_id,NEW.source_audit_version);
 IF NOT FOUND THEN RAISE EXCEPTION 'audit report transition lost its source version' USING ERRCODE='23514'; END IF;
 RETURN NULL;
END; $$;
REVOKE ALL ON FUNCTION public.validate_audit_report_submission(),public.validate_audit_report_review(),
 public.validate_qms_audit_reporting(),public.apply_qms_audit_report_transition() FROM PUBLIC,pmcloud_app;

CREATE TRIGGER audit_report_validate BEFORE INSERT ON public.qms_audit_reports
 FOR EACH ROW EXECUTE FUNCTION public.validate_audit_report_submission();
CREATE TRIGGER audit_report_review_validate BEFORE INSERT ON public.qms_audit_report_reviews
 FOR EACH ROW EXECUTE FUNCTION public.validate_audit_report_review();
CREATE TRIGGER audit_report_submit_transition AFTER INSERT ON public.qms_audit_reports
 FOR EACH ROW EXECUTE FUNCTION public.apply_qms_audit_report_transition();
CREATE TRIGGER audit_report_review_transition AFTER INSERT ON public.qms_audit_report_reviews
 FOR EACH ROW EXECUTE FUNCTION public.apply_qms_audit_report_transition();

DROP TRIGGER qms_internal_audit_validate ON public.qms_internal_audits;
DROP TRIGGER qms_internal_audit_start_validate ON public.qms_internal_audits;
CREATE TRIGGER qms_internal_audit_validate BEFORE UPDATE ON public.qms_internal_audits
 FOR EACH ROW WHEN (OLD.state NOT IN ('in_progress','reporting') AND NEW.state NOT IN ('in_progress','reporting'))
 EXECUTE FUNCTION public.validate_qms_internal_audit();
CREATE TRIGGER qms_internal_audit_start_validate BEFORE UPDATE ON public.qms_internal_audits
 FOR EACH ROW WHEN (OLD.state<>'reporting' AND NEW.state<>'reporting' AND (OLD.state='in_progress' OR NEW.state='in_progress'))
 EXECUTE FUNCTION public.validate_qms_internal_audit_start();
CREATE TRIGGER qms_internal_audit_reporting_validate BEFORE UPDATE ON public.qms_internal_audits
 FOR EACH ROW WHEN (OLD.state='reporting' OR NEW.state='reporting')
 EXECUTE FUNCTION public.validate_qms_audit_reporting();
"""


_NCR_SCOPE = """
CREATE OR REPLACE FUNCTION public.validate_audit_finding_ncr() RETURNS trigger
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
   AND p.state IN ({states}) AND p.start_readiness_id IS NOT NULL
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
"""


def upgrade() -> None:
    op.execute(_CAPTURE)
    op.execute(_TABLES)
    op.execute(_VALIDATION)
    op.execute(_NCR_SCOPE.format(states="'in_progress','reporting','completed'"))


def downgrade() -> None:
    op.execute("""
ALTER TABLE public.qms_audit_reports NO FORCE ROW LEVEL SECURITY;
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM public.qms_audit_reports) THEN
  RAISE EXCEPTION 'cannot discard audit report history';
 END IF;
END $$;
DROP TRIGGER qms_internal_audit_reporting_validate ON public.qms_internal_audits;
DROP TRIGGER qms_internal_audit_start_validate ON public.qms_internal_audits;
DROP TRIGGER qms_internal_audit_validate ON public.qms_internal_audits;
CREATE TRIGGER qms_internal_audit_validate BEFORE UPDATE ON public.qms_internal_audits
 FOR EACH ROW WHEN (OLD.state<>'in_progress' AND NEW.state<>'in_progress')
 EXECUTE FUNCTION public.validate_qms_internal_audit();
CREATE TRIGGER qms_internal_audit_start_validate BEFORE UPDATE ON public.qms_internal_audits
 FOR EACH ROW WHEN (OLD.state='in_progress' OR NEW.state='in_progress')
 EXECUTE FUNCTION public.validate_qms_internal_audit_start();
DROP TRIGGER audit_findings_lock_withdrawal ON public.qms_audit_findings;
DROP POLICY qms_internal_audit_lead_report ON public.qms_internal_audits;
ALTER TABLE public.qms_internal_audits DROP CONSTRAINT qms_internal_audit_start_receipt;
ALTER TABLE public.qms_internal_audits ADD CONSTRAINT qms_internal_audit_start_receipt CHECK(
 (state='in_progress')=(start_readiness_id IS NOT NULL)
 AND (start_readiness_id IS NULL OR actual_start IS NOT NULL)
);
DROP TABLE public.qms_audit_report_reviews,public.qms_audit_reports;
DROP FUNCTION public.validate_audit_report_submission(),public.validate_audit_report_review(),
 public.validate_qms_audit_reporting(),public.apply_qms_audit_report_transition(),
 public.lock_audit_finding_withdrawal(),public.qms_lock_audit_report(uuid,uuid),
 public.qms_audit_report_snapshot(uuid,uuid);
""")
    op.execute(_NCR_SCOPE.format(states="'in_progress'"))
