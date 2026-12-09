# ruff: noqa: E501 -- static migration SQL.
"""An immutable reviewer confirmation for a specific audit plan and assessments."""

from alembic import op

revision = "0078_audit_readiness"
down_revision = "0077_evidence_import"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
CREATE TABLE qms_audit_readiness_receipts (
 id uuid PRIMARY KEY,
 audit_id uuid NOT NULL, tenant_id uuid NOT NULL, unit_id uuid NOT NULL,
 source_audit_version integer NOT NULL CHECK(source_audit_version > 0),
 independence_version integer NOT NULL CHECK(independence_version > 0),
 competence_version integer NOT NULL CHECK(competence_version > 0),
 reviewer_user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
 reviewer_name_snapshot varchar(160) NOT NULL CHECK(length(btrim(reviewer_name_snapshot))>0),
 recorded_at timestamptz NOT NULL,
 FOREIGN KEY(audit_id,tenant_id,unit_id)
  REFERENCES public.qms_internal_audits(id,tenant_id,unit_id) ON DELETE RESTRICT,
 UNIQUE(audit_id,source_audit_version,independence_version,competence_version)
);
REVOKE ALL ON qms_audit_readiness_receipts FROM PUBLIC,pmcloud_app;
GRANT SELECT,INSERT ON qms_audit_readiness_receipts TO pmcloud_app;
ALTER TABLE qms_audit_readiness_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE qms_audit_readiness_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_readiness_read ON qms_audit_readiness_receipts FOR SELECT USING (
 tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid
 AND public.qms_has_capability('audits.read',unit_id)
);
CREATE POLICY audit_readiness_insert ON qms_audit_readiness_receipts FOR INSERT WITH CHECK (
 tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid
 AND public.qms_has_capability('audits.read',unit_id)
 AND public.qms_has_capability('audits.review',unit_id)
 AND public.qms_has_capability('documents.read',unit_id)
 AND reviewer_user_id=NULLIF(current_setting('app.user_id',true),'')::uuid
);

-- One policy for the preview and the database write. Existing RLS stays in force.
CREATE FUNCTION qms_audit_readiness(requested_audit uuid)
RETURNS TABLE(audit_version integer, independence_version integer, competence_version integer, blockers text[])
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=pg_catalog,public AS $$
DECLARE
 parent public.qms_internal_audits%ROWTYPE;
 review public.qms_audit_independence_reviews%ROWTYPE;
 actor uuid := NULLIF(current_setting('app.user_id',true),'')::uuid;
 team_total integer;
 team_authorized integer;
BEGIN
 SELECT * INTO parent FROM public.qms_internal_audits
 WHERE id=requested_audit AND tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid;
 IF parent.id IS NULL OR actor IS NULL
  OR NOT public.qms_has_capability('audits.review',parent.unit_id)
  OR NOT public.qms_has_capability('documents.read',parent.unit_id) THEN
  RAISE EXCEPTION 'audit preparation verification unavailable' USING ERRCODE='42501';
 END IF;

 SELECT * INTO review FROM public.qms_audit_independence_reviews
 WHERE audit_id=parent.id ORDER BY review_version DESC LIMIT 1;
 audit_version := parent.row_version;
 independence_version := COALESCE(review.review_version,0);
 SELECT COALESCE(max(review_version),0) INTO competence_version
 FROM public.qms_audit_competence_reviews WHERE audit_id=parent.id;
 blockers := ARRAY[]::text[];

 IF parent.state<>'planned' THEN blockers := array_append(blockers,'plan_state'); END IF;
 IF parent.program_id IS NOT NULL AND NOT EXISTS(
  SELECT 1 FROM public.qms_audit_programs WHERE id=parent.program_id AND state IN ('approved','active')
 ) THEN blockers := array_append(blockers,'program'); END IF;
 IF NOT EXISTS(SELECT 1 FROM public.qms_audit_scopes WHERE audit_id=parent.id AND status='active')
  OR NOT EXISTS(SELECT 1 FROM public.qms_audit_criteria WHERE audit_id=parent.id AND status='active')
  OR NOT EXISTS(SELECT 1 FROM public.qms_audit_agenda_items WHERE audit_id=parent.id AND status='active')
 THEN blockers := array_append(blockers,'structured_plan'); END IF;
 IF NOT EXISTS(
  SELECT 1 FROM public.qms_audit_team_members WHERE audit_id=parent.id AND status='active'
   AND team_role='auditor' AND user_id=parent.lead_auditor_user_id
 ) OR EXISTS(
  SELECT 1 FROM public.qms_audit_team_members t WHERE t.audit_id=parent.id AND t.status='active'
   AND NOT EXISTS(SELECT 1 FROM public.organization_member_directory() d WHERE d.user_id=t.user_id)
 ) THEN blockers := array_append(blockers,'team'); END IF;

 IF review.id IS NULL OR review.source_audit_version<>parent.row_version
  OR review.decision='withdrawn' THEN blockers := array_append(blockers,'independence');
 ELSIF review.reviewer_user_id IS DISTINCT FROM actor OR actor=parent.created_by_user_id
  OR actor=parent.lead_auditor_user_id OR EXISTS(
   SELECT 1 FROM public.qms_audit_team_members WHERE audit_id=parent.id AND status='active' AND user_id=actor
  ) THEN blockers := array_append(blockers,'independent_signer');
 END IF;

 SELECT counts.planned_auditors,counts.authorized_auditors INTO team_total,team_authorized
 FROM public.qms_audit_execution_authority(parent.id) counts;
 IF team_total=0 OR team_total<>team_authorized THEN
  blockers := array_append(blockers,'execution_access');
 END IF;
 IF team_total=0 OR EXISTS(
  SELECT 1 FROM public.qms_audit_team_members t
  LEFT JOIN LATERAL (
   SELECT * FROM public.qms_audit_competence_reviews c
   WHERE c.audit_id=parent.id AND c.team_member_id=t.id ORDER BY c.review_version DESC LIMIT 1
  ) review_by_person ON true
  WHERE t.audit_id=parent.id AND t.status='active' AND t.team_role='auditor'
   AND (review_by_person.id IS NULL OR review_by_person.decision<>'confirmed'
    OR review_by_person.source_audit_version<>parent.row_version
    OR review_by_person.valid_until<GREATEST((statement_timestamp() AT TIME ZONE 'UTC')::date,parent.planned_end)
    OR NOT EXISTS(
     SELECT 1 FROM public.organization_member_directory() d
     WHERE d.user_id=review_by_person.reviewer_user_id
    )
    OR NOT EXISTS(
     SELECT 1 FROM public.qms_documents d JOIN public.qms_document_revisions v
      ON v.document_id=d.id AND v.tenant_id=d.tenant_id
     WHERE d.id=review_by_person.document_id AND d.tenant_id=parent.tenant_id
      AND d.unit_id=parent.unit_id AND d.status='active'
      AND v.id=review_by_person.document_revision_id AND v.status='active' AND v.file_state='clean'
      AND v.file_sha256=review_by_person.file_sha256
    ))
 ) THEN blockers := array_append(blockers,'competence'); END IF;
 RETURN NEXT;
END; $$;
REVOKE ALL ON FUNCTION qms_audit_readiness(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION qms_audit_readiness(uuid) TO pmcloud_app;

CREATE FUNCTION validate_qms_audit_readiness_receipt() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
DECLARE
 current_version integer;
 snapshot record;
 actor uuid := NULLIF(current_setting('app.user_id',true),'')::uuid;
BEGIN
 IF actor IS NULL OR NEW.reviewer_user_id IS DISTINCT FROM actor
  OR NOT public.qms_has_capability('audits.review',NEW.unit_id)
  OR NOT public.qms_has_capability('documents.read',NEW.unit_id) THEN
  RAISE EXCEPTION 'audit readiness authority required' USING ERRCODE='42501';
 END IF;
 -- The plan, its children and assessment commands use this same lock.
 SELECT row_version INTO current_version FROM public.qms_internal_audits
 WHERE id=NEW.audit_id AND tenant_id=NEW.tenant_id AND unit_id=NEW.unit_id FOR UPDATE;
 IF current_version IS NULL OR current_version<>NEW.source_audit_version THEN
  RAISE EXCEPTION 'audit plan version changed' USING ERRCODE='23514';
 END IF;
 SELECT * INTO snapshot FROM public.qms_audit_readiness(NEW.audit_id);
 IF cardinality(snapshot.blockers)>0
  OR snapshot.independence_version<>NEW.independence_version
  OR snapshot.competence_version<>NEW.competence_version THEN
  RAISE EXCEPTION 'audit readiness prerequisites changed' USING ERRCODE='23514';
 END IF;
 SELECT display_name INTO NEW.reviewer_name_snapshot
 FROM public.organization_member_directory() WHERE user_id=actor;
 IF NEW.reviewer_name_snapshot IS NULL THEN
  RAISE EXCEPTION 'audit reviewer must be an active member' USING ERRCODE='42501';
 END IF;
 NEW.recorded_at := clock_timestamp();
 RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION validate_qms_audit_readiness_receipt() FROM PUBLIC,pmcloud_app;
CREATE TRIGGER audit_readiness_validate BEFORE INSERT ON qms_audit_readiness_receipts
 FOR EACH ROW EXECUTE FUNCTION validate_qms_audit_readiness_receipt();
""")


def downgrade() -> None:
    op.execute("""
-- Block concurrent readers/writers while checking the entire history.
ALTER TABLE qms_audit_readiness_receipts NO FORCE ROW LEVEL SECURITY;
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM qms_audit_readiness_receipts) THEN
  RAISE EXCEPTION 'cannot discard audit readiness history';
 END IF;
END $$;
DROP TABLE qms_audit_readiness_receipts;
DROP FUNCTION validate_qms_audit_readiness_receipt();
DROP FUNCTION qms_audit_readiness(uuid);
""")
