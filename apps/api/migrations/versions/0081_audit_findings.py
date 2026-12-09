# ruff: noqa: E501 -- static migration SQL.
"""Findings tied to an immutable completed agenda result and a frozen criterion."""

from alembic import op

revision = "0081_audit_findings"
down_revision = "0080_audit_activity_results"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
ALTER TABLE public.qms_audit_activity_results ADD CONSTRAINT audit_finding_result_identity
 UNIQUE(id,agenda_item_id,audit_id,tenant_id,unit_id);
ALTER TABLE public.qms_audit_criteria ADD CONSTRAINT audit_finding_criterion_identity
 UNIQUE(id,audit_id,tenant_id,unit_id);

CREATE TABLE public.qms_audit_findings (
 id uuid PRIMARY KEY,
 tenant_id uuid NOT NULL, unit_id uuid NOT NULL, audit_id uuid NOT NULL, agenda_item_id uuid NOT NULL,
 source_result_id uuid NOT NULL, source_result_version integer NOT NULL CHECK(source_result_version>0),
 criterion_id uuid NOT NULL, criterion_title varchar(160) NOT NULL, criterion_reference varchar(240) NOT NULL,
 classification varchar(24) NOT NULL CHECK(classification IN ('conformity','nonconformity','opportunity','observation')),
 title varchar(160) NOT NULL CHECK(length(btrim(title))>0),
 observations text NOT NULL CHECK(length(btrim(observations))>0 AND length(observations)<=4000),
 author_id uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
 author_name varchar(160) NOT NULL,
 recorded_at timestamptz NOT NULL,
 withdrawn_at timestamptz,
 withdrawal_reason text CHECK(length(btrim(withdrawal_reason)) BETWEEN 1 AND 500),
 CHECK((withdrawn_at IS NULL)=(withdrawal_reason IS NULL)),
 FOREIGN KEY(source_result_id,agenda_item_id,audit_id,tenant_id,unit_id)
  REFERENCES public.qms_audit_activity_results(id,agenda_item_id,audit_id,tenant_id,unit_id) ON DELETE RESTRICT,
 FOREIGN KEY(criterion_id,audit_id,tenant_id,unit_id)
  REFERENCES public.qms_audit_criteria(id,audit_id,tenant_id,unit_id) ON DELETE RESTRICT
);
CREATE INDEX audit_findings_activity
 ON public.qms_audit_findings(agenda_item_id,recorded_at DESC,id DESC);

REVOKE ALL ON public.qms_audit_findings FROM PUBLIC,pmcloud_app;
GRANT SELECT,INSERT ON public.qms_audit_findings TO pmcloud_app;
-- The runtime can request withdrawal. The trigger derives its timestamp.
GRANT UPDATE(withdrawal_reason) ON public.qms_audit_findings TO pmcloud_app;
ALTER TABLE public.qms_audit_findings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.qms_audit_findings FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_findings_read ON public.qms_audit_findings FOR SELECT USING (
 tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid
 AND public.qms_has_capability('audits.read',unit_id)
 AND public.qms_has_capability('documents.read',unit_id)
);
CREATE POLICY audit_findings_record ON public.qms_audit_findings FOR INSERT WITH CHECK (
 tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid
 AND author_id=NULLIF(current_setting('app.user_id',true),'')::uuid
 AND public.qms_has_capability('audits.read',unit_id)
 AND public.qms_has_capability('documents.read',unit_id)
 AND public.qms_has_capability('audits.execute',unit_id)
);
CREATE POLICY audit_findings_withdraw ON public.qms_audit_findings FOR UPDATE USING (
 tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid
 AND author_id=NULLIF(current_setting('app.user_id',true),'')::uuid
 AND public.qms_has_capability('audits.read',unit_id)
 AND public.qms_has_capability('documents.read',unit_id)
 AND public.qms_has_capability('audits.execute',unit_id)
) WITH CHECK (
 tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid
 AND author_id=NULLIF(current_setting('app.user_id',true),'')::uuid
 AND public.qms_has_capability('audits.read',unit_id)
 AND public.qms_has_capability('documents.read',unit_id)
 AND public.qms_has_capability('audits.execute',unit_id)
);

CREATE FUNCTION public.validate_qms_audit_finding() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
DECLARE
 actor uuid := NULLIF(current_setting('app.user_id',true),'')::uuid;
 activity_scope uuid;
 current_result public.qms_audit_activity_results%ROWTYPE;
BEGIN
 -- Source selection is atomic with corrections. Withdrawal uses its row lock.
 IF TG_OP='INSERT' THEN
  PERFORM pg_advisory_xact_lock(hashtextextended('audit-activity-result:'||NEW.agenda_item_id::text,0));
 END IF;
 IF actor IS NULL OR NEW.author_id IS DISTINCT FROM actor
  OR NOT public.qms_has_capability('audits.read',NEW.unit_id)
  OR NOT public.qms_has_capability('documents.read',NEW.unit_id)
  OR NOT public.qms_has_capability('audits.execute',NEW.unit_id) THEN
  RAISE EXCEPTION 'audit finding authority required' USING ERRCODE='42501';
 END IF;

 SELECT a.scope_id INTO activity_scope
 FROM public.qms_audit_agenda_items a
 JOIN public.qms_audit_team_members t ON t.id=a.auditor_team_member_id AND t.audit_id=a.audit_id
  AND t.unit_id=a.unit_id AND t.tenant_id=a.tenant_id
 JOIN public.qms_internal_audits p ON p.id=a.audit_id AND p.unit_id=a.unit_id AND p.tenant_id=a.tenant_id
 WHERE a.id=NEW.agenda_item_id AND a.audit_id=NEW.audit_id AND a.unit_id=NEW.unit_id
  AND a.tenant_id=NEW.tenant_id AND a.status='active' AND t.user_id=actor
  AND t.team_role='auditor' AND t.status='active' AND p.state='in_progress'
  AND p.start_readiness_id IS NOT NULL;
 IF NOT FOUND THEN
  RAISE EXCEPTION 'finding requires the assigned auditor and started activity' USING ERRCODE='23514';
 END IF;

 IF TG_OP='UPDATE' THEN
  IF OLD.withdrawn_at IS NOT NULL OR NEW.withdrawal_reason IS NULL
   OR (to_jsonb(NEW)-'withdrawal_reason') IS DISTINCT FROM (to_jsonb(OLD)-'withdrawal_reason') THEN
   RAISE EXCEPTION 'finding is immutable except for a single withdrawal' USING ERRCODE='23514';
  END IF;
  NEW.withdrawn_at:=GREATEST(clock_timestamp(),OLD.recorded_at);
  RETURN NEW;
 END IF;
 IF NEW.withdrawn_at IS NOT NULL OR NEW.withdrawal_reason IS NOT NULL THEN
  RAISE EXCEPTION 'new findings must be active' USING ERRCODE='23514';
 END IF;
 SELECT * INTO current_result FROM public.qms_audit_activity_results
 WHERE agenda_item_id=NEW.agenda_item_id AND audit_id=NEW.audit_id AND unit_id=NEW.unit_id AND tenant_id=NEW.tenant_id
 ORDER BY result_version DESC LIMIT 1;
 IF current_result.id IS DISTINCT FROM NEW.source_result_id OR current_result.outcome<>'completed' THEN
  RAISE EXCEPTION 'finding requires the current completed result' USING ERRCODE='23514';
 END IF;
 SELECT c.title,c.reference INTO NEW.criterion_title,NEW.criterion_reference
 FROM public.qms_audit_criteria c WHERE c.id=NEW.criterion_id AND c.audit_id=NEW.audit_id
  AND c.unit_id=NEW.unit_id AND c.tenant_id=NEW.tenant_id AND c.status='active'
  AND (c.scope_id IS NULL OR c.scope_id=activity_scope);
 IF NOT FOUND THEN
  RAISE EXCEPTION 'finding criterion is outside this activity scope' USING ERRCODE='23514';
 END IF;
 NEW.source_result_version:=current_result.result_version;
 SELECT d.display_name INTO NEW.author_name
 FROM public.organization_member_directory() d WHERE d.user_id=actor;
 NEW.recorded_at:=clock_timestamp();
 RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION public.validate_qms_audit_finding() FROM PUBLIC,pmcloud_app;
CREATE TRIGGER audit_findings_validate BEFORE INSERT OR UPDATE ON public.qms_audit_findings
 FOR EACH ROW EXECUTE FUNCTION public.validate_qms_audit_finding();
""")


def downgrade() -> None:
    op.execute("""
ALTER TABLE public.qms_audit_findings NO FORCE ROW LEVEL SECURITY;
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM public.qms_audit_findings) THEN
  RAISE EXCEPTION 'cannot discard audit findings';
 END IF;
END $$;
DROP TABLE public.qms_audit_findings;
DROP FUNCTION public.validate_qms_audit_finding();
ALTER TABLE public.qms_audit_activity_results DROP CONSTRAINT audit_finding_result_identity;
ALTER TABLE public.qms_audit_criteria DROP CONSTRAINT audit_finding_criterion_identity;
""")
