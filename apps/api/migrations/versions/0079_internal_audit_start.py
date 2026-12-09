# ruff: noqa: E501 -- static migration SQL.
"""Guard the start of a confirmed audit and freeze its source plan."""

from alembic import op

revision = "0079_internal_audit_start"
down_revision = "0078_audit_readiness"
branch_labels = None
depends_on = None

# Private projection shared with 0047. Only the change trigger owns writes.
_SYNC_GRANTS = """
CREATE OR REPLACE FUNCTION public.sync_qms_audit_execution_grants() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 IF NEW.capability IN ({capabilities}) THEN
  INSERT INTO public.qms_audit_execution_grant_projection(grant_id,tenant_id,unit_id,user_id,capability,status)
   VALUES(NEW.id,NEW.tenant_id,NEW.unit_id,NEW.user_id,NEW.capability,NEW.status)
   ON CONFLICT(grant_id) DO UPDATE SET status=EXCLUDED.status;
 END IF;
 RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION public.sync_qms_audit_execution_grants() FROM PUBLIC,pmcloud_app;
"""
_EXECUTION_GRANTS = "'audits.read','audits.execute'"
_START_GRANTS = _EXECUTION_GRANTS + ",'audits.review','documents.read'"


def upgrade() -> None:
    op.execute("""
ALTER TABLE public.qms_access_grants NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.qms_audit_execution_grant_projection
 DROP CONSTRAINT qms_audit_execution_grant_projection_capability_check,
 ADD CONSTRAINT qms_audit_execution_grant_projection_capability_check
 CHECK(capability IN ('audits.read','audits.execute','audits.review','documents.read'));
INSERT INTO public.qms_audit_execution_grant_projection(grant_id,tenant_id,unit_id,user_id,capability,status)
 SELECT id,tenant_id,unit_id,user_id,capability,status FROM public.qms_access_grants
 WHERE capability IN ('audits.review','documents.read');
ALTER TABLE public.qms_access_grants FORCE ROW LEVEL SECURITY;
""")
    op.execute(_SYNC_GRANTS.format(capabilities=_START_GRANTS))
    op.execute("""
ALTER TABLE public.qms_internal_audits
 ADD COLUMN start_readiness_id uuid REFERENCES public.qms_audit_readiness_receipts(id) ON DELETE RESTRICT,
 ADD CONSTRAINT qms_internal_audit_start_receipt CHECK(
   (state='in_progress')=(start_readiness_id IS NOT NULL)
   AND (start_readiness_id IS NULL OR actual_start IS NOT NULL)
 );

CREATE POLICY qms_internal_audit_lead_start ON public.qms_internal_audits FOR UPDATE USING (
 tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid
 AND lead_auditor_user_id=NULLIF(current_setting('app.user_id',true),'')::uuid
 AND state='planned'
 AND public.qms_has_capability('audits.read',unit_id)
 AND public.qms_has_capability('audits.execute',unit_id)
 AND public.qms_has_capability('documents.read',unit_id)
) WITH CHECK (
 tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid
 AND lead_auditor_user_id=NULLIF(current_setting('app.user_id',true),'')::uuid
 AND state='in_progress'
 AND public.qms_has_capability('audits.read',unit_id)
 AND public.qms_has_capability('audits.execute',unit_id)
 AND public.qms_has_capability('documents.read',unit_id)
);

-- Only the current lead can invoke an aggregate check for this exact plan.
-- No grant identities or snapshots cross the security-definer boundary.
CREATE FUNCTION public.qms_audit_start_access_current(requested_audit uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE parent public.qms_internal_audits%ROWTYPE; reviewer uuid;
BEGIN
 SELECT * INTO parent FROM public.qms_internal_audits
 WHERE id=requested_audit AND tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid;
 IF parent.id IS NULL OR parent.state<>'planned'
  OR parent.lead_auditor_user_id IS NULL
  OR parent.lead_auditor_user_id IS DISTINCT FROM NULLIF(current_setting('app.user_id',true),'')::uuid
  OR NOT public.qms_has_capability('audits.read',parent.unit_id)
  OR NOT public.qms_has_capability('audits.execute',parent.unit_id)
  OR NOT public.qms_has_capability('documents.read',parent.unit_id) THEN
  RAISE EXCEPTION 'audit start authority required' USING ERRCODE='42501';
 END IF;
 SELECT reviewer_user_id INTO reviewer FROM public.qms_audit_independence_reviews
 WHERE audit_id=parent.id AND tenant_id=parent.tenant_id AND unit_id=parent.unit_id
 ORDER BY review_version DESC LIMIT 1;
 RETURN reviewer IS NOT NULL AND EXISTS(
   SELECT 1 FROM public.organization_member_directory_projection d
   WHERE d.tenant_id=parent.tenant_id AND d.user_id=reviewer
    AND d.membership_status='active' AND d.user_status='active' AND d.role<>'auditor'
  ) AND NOT EXISTS(
   SELECT 1 FROM unnest(ARRAY['audits.read','audits.review','documents.read']) AS required(capability)
   WHERE NOT EXISTS(
    SELECT 1 FROM public.qms_audit_execution_grant_projection g
    WHERE g.tenant_id=parent.tenant_id AND g.unit_id=parent.unit_id AND g.user_id=reviewer
      AND g.status='active' AND g.capability=required.capability
   )
  ) AND NOT EXISTS(
   SELECT 1 FROM public.qms_audit_team_members t
   WHERE t.audit_id=parent.id AND t.tenant_id=parent.tenant_id AND t.unit_id=parent.unit_id
    AND t.status='active' AND (
     NOT EXISTS(
      SELECT 1 FROM public.organization_member_directory_projection d
      WHERE d.tenant_id=parent.tenant_id AND d.user_id=t.user_id
       AND d.membership_status='active' AND d.user_status='active'
     )
     OR (t.team_role='auditor' AND EXISTS(
      SELECT 1 FROM unnest(ARRAY['audits.read','audits.execute']) AS required(capability)
      WHERE NOT EXISTS(
       SELECT 1 FROM public.qms_audit_execution_grant_projection g
       WHERE g.tenant_id=parent.tenant_id AND g.unit_id=parent.unit_id AND g.user_id=t.user_id
        AND g.status='active' AND g.capability=required.capability
      )
     ))
    )
  );
END; $$;
REVOKE ALL ON FUNCTION public.qms_audit_start_access_current(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.qms_audit_start_access_current(uuid) TO pmcloud_app;

-- Exact receipt versions cover the structured plan. Recheck all dependencies
-- that can change without incrementing that plan version.
CREATE FUNCTION public.qms_audit_start_blockers(requested_audit uuid, requested_receipt uuid)
RETURNS text[]
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=pg_catalog,public AS $$
DECLARE
 parent public.qms_internal_audits%ROWTYPE;
 receipt public.qms_audit_readiness_receipts%ROWTYPE;
 independence public.qms_audit_independence_reviews%ROWTYPE;
 blockers text[] := ARRAY[]::text[];
 authority_is_current boolean;
BEGIN
 authority_is_current := public.qms_audit_start_access_current(requested_audit);
 SELECT * INTO STRICT parent FROM public.qms_internal_audits
 WHERE id=requested_audit AND tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid;
 SELECT * INTO receipt FROM public.qms_audit_readiness_receipts
 WHERE id=requested_receipt AND audit_id=parent.id AND tenant_id=parent.tenant_id AND unit_id=parent.unit_id;
 SELECT * INTO independence FROM public.qms_audit_independence_reviews
 WHERE audit_id=parent.id ORDER BY review_version DESC LIMIT 1;
 IF receipt.id IS NULL OR receipt.source_audit_version<>parent.row_version
  OR independence.id IS NULL OR independence.decision='withdrawn'
  OR independence.source_audit_version<>parent.row_version
  OR independence.review_version<>receipt.independence_version
  OR independence.reviewer_user_id<>receipt.reviewer_user_id
  OR receipt.competence_version IS DISTINCT FROM (
   SELECT max(review_version) FROM public.qms_audit_competence_reviews WHERE audit_id=parent.id
  ) THEN blockers := array_append(blockers,'current_confirmation'); END IF;
 IF NOT authority_is_current THEN blockers := array_append(blockers,'current_responsibilities'); END IF;
 IF parent.program_id IS NOT NULL AND NOT EXISTS(
  SELECT 1 FROM public.qms_audit_programs WHERE id=parent.program_id AND state IN ('approved','active')
 ) THEN blockers := array_append(blockers,'program'); END IF;
 IF EXISTS(
  SELECT 1 FROM public.qms_audit_team_members t
  LEFT JOIN LATERAL (
   SELECT * FROM public.qms_audit_competence_reviews r
   WHERE r.audit_id=t.audit_id AND r.team_member_id=t.id ORDER BY r.review_version DESC LIMIT 1
  ) assessment ON true
  WHERE t.audit_id=parent.id AND t.status='active' AND t.team_role='auditor'
   AND (assessment.id IS NULL OR assessment.decision<>'confirmed'
    OR assessment.source_audit_version<>parent.row_version
    OR assessment.valid_until<GREATEST((statement_timestamp() AT TIME ZONE 'UTC')::date,parent.planned_end)
    OR NOT EXISTS(
     SELECT 1 FROM public.organization_member_directory() d WHERE d.user_id=assessment.reviewer_user_id
    ) OR NOT EXISTS(
     SELECT 1 FROM public.qms_documents d JOIN public.qms_document_revisions v
     ON v.document_id=d.id AND v.tenant_id=d.tenant_id
     WHERE d.id=assessment.document_id AND d.tenant_id=parent.tenant_id
      AND d.unit_id=parent.unit_id AND d.status='active' AND v.id=assessment.document_revision_id
      AND v.status='active' AND v.file_state='clean' AND v.file_sha256=assessment.file_sha256
    ))
 ) THEN blockers := array_append(blockers,'current_competence'); END IF;
 RETURN blockers;
END; $$;
REVOKE ALL ON FUNCTION public.qms_audit_start_blockers(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.qms_audit_start_blockers(uuid,uuid) TO pmcloud_app;

CREATE FUNCTION public.validate_qms_internal_audit_start() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
BEGIN
 IF OLD.state<>'planned' OR NEW.state<>'in_progress' OR NEW.start_readiness_id IS NULL
  OR OLD.actual_start IS NOT NULL OR OLD.actual_end IS NOT NULL OR OLD.start_readiness_id IS NOT NULL
  OR NEW.row_version<>OLD.row_version+1
  OR (to_jsonb(NEW)-ARRAY['state','start_readiness_id','row_version','updated_at'])
      IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['state','start_readiness_id','row_version','updated_at']) THEN
  RAISE EXCEPTION 'start cannot modify the confirmed plan or an audit already in progress' USING ERRCODE='23514';
 END IF;
 IF cardinality(public.qms_audit_start_blockers(OLD.id,NEW.start_readiness_id))>0 THEN
  RAISE EXCEPTION 'audit start prerequisites changed' USING ERRCODE='23514';
 END IF;
 NEW.updated_at:=GREATEST(clock_timestamp(),OLD.updated_at+interval '1 microsecond');
 NEW.actual_start:=(NEW.updated_at AT TIME ZONE 'UTC')::date;
 RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION public.validate_qms_internal_audit_start() FROM PUBLIC,pmcloud_app;

DROP TRIGGER qms_internal_audit_validate ON public.qms_internal_audits;
CREATE TRIGGER qms_internal_audit_validate_insert BEFORE INSERT ON public.qms_internal_audits
 FOR EACH ROW EXECUTE FUNCTION public.validate_qms_internal_audit();
CREATE TRIGGER qms_internal_audit_validate BEFORE UPDATE ON public.qms_internal_audits
 FOR EACH ROW WHEN (OLD.state<>'in_progress' AND NEW.state<>'in_progress')
 EXECUTE FUNCTION public.validate_qms_internal_audit();
CREATE TRIGGER qms_internal_audit_start_validate BEFORE UPDATE ON public.qms_internal_audits
 FOR EACH ROW WHEN (OLD.state='in_progress' OR NEW.state='in_progress')
 EXECUTE FUNCTION public.validate_qms_internal_audit_start();
""")


def downgrade() -> None:
    op.execute("""
ALTER TABLE public.qms_internal_audits NO FORCE ROW LEVEL SECURITY;
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM public.qms_internal_audits WHERE start_readiness_id IS NOT NULL) THEN
  RAISE EXCEPTION 'cannot discard internal audit start history';
 END IF;
END $$;
ALTER TABLE public.qms_internal_audits FORCE ROW LEVEL SECURITY;
DROP TRIGGER qms_internal_audit_validate_insert ON public.qms_internal_audits;
DROP TRIGGER qms_internal_audit_validate ON public.qms_internal_audits;
DROP TRIGGER qms_internal_audit_start_validate ON public.qms_internal_audits;
CREATE TRIGGER qms_internal_audit_validate BEFORE INSERT OR UPDATE ON public.qms_internal_audits
 FOR EACH ROW EXECUTE FUNCTION public.validate_qms_internal_audit();
DROP FUNCTION public.validate_qms_internal_audit_start();
DROP FUNCTION public.qms_audit_start_blockers(uuid,uuid);
DROP FUNCTION public.qms_audit_start_access_current(uuid);
DROP POLICY qms_internal_audit_lead_start ON public.qms_internal_audits;
ALTER TABLE public.qms_internal_audits DROP COLUMN start_readiness_id;
""")
    # Restoring the historic trigger and projection is atomic with the DDL.
    op.execute("LOCK TABLE public.qms_access_grants IN ACCESS EXCLUSIVE MODE")
    op.execute(_SYNC_GRANTS.format(capabilities=_EXECUTION_GRANTS))
    op.execute("""
DELETE FROM public.qms_audit_execution_grant_projection
 WHERE capability IN ('audits.review','documents.read');
ALTER TABLE public.qms_audit_execution_grant_projection
 DROP CONSTRAINT qms_audit_execution_grant_projection_capability_check,
 ADD CONSTRAINT qms_audit_execution_grant_projection_capability_check
 CHECK(capability IN ('audits.read','audits.execute'));
""")
