# ruff: noqa: S608 -- SQL interpolation is limited to fixed migration constants.
"""Record an independent decision on a reconciled document import."""

from alembic import op

revision = "0076_document_import_review"
down_revision = "0075_document_import"
branch_labels = None
depends_on = None


def _update_audit_constraint(*, downgrade: bool = False) -> None:
    operator = "AND" if downgrade else "OR"
    membership = "NOT IN" if downgrade else "IN"
    op.execute(f"""
DO $$ DECLARE definition text; BEGIN
    SELECT pg_get_constraintdef(oid) INTO STRICT definition FROM pg_constraint
    WHERE conrelid='public.audit_events'::regclass AND conname='audit_events_action_check';
    ALTER TABLE public.audit_events DROP CONSTRAINT audit_events_action_check;
    definition := left(definition, length(definition) - 1)
        || ' {operator} action {membership} (''document_import.submitted'',
            ''document_import.accepted'',''document_import.returned''))';
    EXECUTE 'ALTER TABLE public.audit_events ADD CONSTRAINT audit_events_action_check '
        || definition;
END $$;
""")


def upgrade() -> None:
    _update_audit_constraint()
    op.execute("""
CREATE TABLE public.qms_document_import_reviews (
    id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    unit_id uuid NOT NULL,
    author_user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
    batch_id uuid NOT NULL,
    manifest_sha256 varchar(64) NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
    request_sha256 varchar(64) NOT NULL CHECK (request_sha256 ~ '^[0-9a-f]{64}$'),
    entries jsonb NOT NULL,
    status text NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted','accepted','returned')),
    submitted_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    reviewer_user_id uuid REFERENCES public.users(id) ON DELETE RESTRICT,
    decided_at timestamptz,
    reason text CHECK (length(btrim(reason)) BETWEEN 1 AND 1000),
    PRIMARY KEY (tenant_id,unit_id,id),
    FOREIGN KEY (unit_id,tenant_id) REFERENCES public.organization_units(id,tenant_id)
        ON DELETE RESTRICT,
    CHECK (reviewer_user_id IS DISTINCT FROM author_user_id),
    CHECK ((status='submitted' AND reviewer_user_id IS NULL
            AND decided_at IS NULL AND reason IS NULL)
        OR (status<>'submitted' AND reviewer_user_id IS NOT NULL AND decided_at IS NOT NULL
            AND reason IS NOT NULL))
);
CREATE UNIQUE INDEX document_import_review_open_or_accepted ON public.qms_document_import_reviews
    (tenant_id,unit_id,author_user_id,batch_id) WHERE status IN ('submitted','accepted');
CREATE INDEX document_import_review_listing ON public.qms_document_import_reviews
    (tenant_id,unit_id,submitted_at DESC,id);
ALTER TABLE public.qms_document_import_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.qms_document_import_reviews FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.qms_document_import_reviews FROM PUBLIC,pmcloud_app;
GRANT SELECT ON public.qms_document_import_reviews TO pmcloud_app;
GRANT INSERT (id,tenant_id,unit_id,author_user_id,batch_id,manifest_sha256,request_sha256,entries)
    ON public.qms_document_import_reviews TO pmcloud_app;
GRANT UPDATE (status,reviewer_user_id,reason) ON public.qms_document_import_reviews TO pmcloud_app;

CREATE POLICY document_import_review_author ON public.qms_document_import_reviews
FOR SELECT TO pmcloud_app USING (
    tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid
    AND author_user_id=NULLIF(current_setting('app.user_id',true),'')::uuid
    AND public.qms_has_capability('projects.manage',unit_id)
    AND public.qms_has_capability('documents.author',unit_id)
    AND public.qms_has_capability('processes.read',unit_id)
);
CREATE POLICY document_import_review_reader ON public.qms_document_import_reviews
FOR SELECT TO pmcloud_app USING (
    tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid
    AND public.qms_has_capability('projects.read',unit_id)
    AND public.qms_has_capability('documents.review',unit_id)
);
CREATE POLICY document_import_review_submit ON public.qms_document_import_reviews
FOR INSERT TO pmcloud_app WITH CHECK (
    tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid
    AND author_user_id=NULLIF(current_setting('app.user_id',true),'')::uuid
    AND public.qms_has_capability('projects.manage',unit_id)
    AND public.qms_has_capability('documents.author',unit_id)
    AND public.qms_has_capability('processes.read',unit_id)
);
CREATE POLICY document_import_review_decide ON public.qms_document_import_reviews
FOR UPDATE TO pmcloud_app USING (
    tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid
    AND author_user_id<>NULLIF(current_setting('app.user_id',true),'')::uuid
    AND public.qms_has_capability('projects.read',unit_id)
    AND public.qms_has_capability('documents.review',unit_id)
) WITH CHECK (
    tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid
    AND reviewer_user_id=NULLIF(current_setting('app.user_id',true),'')::uuid
    AND public.qms_has_capability('projects.read',unit_id)
    AND public.qms_has_capability('documents.review',unit_id)
);

CREATE FUNCTION public.validate_document_import_review()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE
    saved jsonb;
    expected jsonb;
    supplied jsonb;
    files_fit boolean;
BEGIN
    IF TG_OP='INSERT' THEN
        SELECT jsonb_agg(item ORDER BY source_id COLLATE "C"),
               jsonb_agg(item - 'document_id' - 'revision_id' ORDER BY source_id COLLATE "C"),
               bool_and(eligible)
        INTO saved,expected,files_fit
        FROM (
            SELECT i.source_id,
                jsonb_build_object(
                    'source_system',i.source_system,'source_id',i.source_id,
                    'source_revision',i.source_revision,'source_process',i.source_process,
                    'document_code',d.code,'title',d.title,'pdf_sha256',r.file_sha256,
                    'pdf_size',r.file_size,'document_id',d.id,'revision_id',r.id
                ) AS item,
                d.status<>'obsolete' AND r.status<>'rejected'
                    AND r.file_state IN ('clean','missing') AS eligible
            FROM public.qms_document_import_entries i
            JOIN public.qms_documents d ON (d.id,d.tenant_id,d.unit_id)=
                                           (i.document_id,i.tenant_id,i.unit_id)
            JOIN public.qms_document_revisions r ON (r.id,r.document_id,r.tenant_id)=
                                                   (i.revision_id,i.document_id,i.tenant_id)
            WHERE (i.tenant_id,i.unit_id,i.actor_user_id,i.batch_id)=
                  (NEW.tenant_id,NEW.unit_id,NEW.author_user_id,NEW.batch_id)
        ) AS items;
        IF NOT coalesce(files_fit,false) OR jsonb_typeof(NEW.entries)<>'array' THEN
            RAISE EXCEPTION 'Eligible reconciled batch required' USING ERRCODE='23514';
        END IF;
        SELECT jsonb_agg(entry ORDER BY (entry->>'source_id') COLLATE "C")
        INTO supplied FROM jsonb_array_elements(NEW.entries) AS rows(entry);
        IF supplied IS DISTINCT FROM expected THEN
            RAISE EXCEPTION 'Source manifest must match the destination' USING ERRCODE='23514';
        END IF;
        NEW.entries := saved;
        RETURN NEW;
    END IF;

    IF OLD.status<>'submitted' OR NEW.status NOT IN ('accepted','returned') THEN
        RAISE EXCEPTION 'Review decision is final' USING ERRCODE='23514';
    END IF;
    IF NEW.status='accepted' AND (
        SELECT count(*)
        FROM jsonb_to_recordset(OLD.entries) AS entry(
            document_id uuid, revision_id uuid, document_code text, title text,
            pdf_sha256 text, pdf_size bigint
        )
        JOIN public.qms_documents d ON (d.id,d.tenant_id,d.unit_id)=
                                       (entry.document_id,OLD.tenant_id,OLD.unit_id)
        JOIN public.qms_document_revisions r ON (r.id,r.document_id,r.tenant_id)=
                                               (entry.revision_id,d.id,OLD.tenant_id)
        WHERE d.code=entry.document_code AND d.title=entry.title
          AND d.status<>'obsolete' AND r.status<>'rejected'
          AND r.file_state=CASE WHEN entry.pdf_sha256 IS NULL THEN 'missing' ELSE 'clean' END
          AND r.file_sha256 IS NOT DISTINCT FROM entry.pdf_sha256
          AND r.file_size IS NOT DISTINCT FROM entry.pdf_size
    )<>jsonb_array_length(OLD.entries) THEN
        RAISE EXCEPTION 'Destination changed since submission' USING ERRCODE='23514';
    END IF;
    NEW.decided_at := statement_timestamp();
    RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.validate_document_import_review() FROM PUBLIC;
CREATE TRIGGER document_import_review_guard
BEFORE INSERT OR UPDATE ON public.qms_document_import_reviews
FOR EACH ROW EXECUTE FUNCTION public.validate_document_import_review();
""")


def downgrade() -> None:
    op.execute("""
LOCK TABLE public.qms_document_import_reviews IN ACCESS EXCLUSIVE MODE;
ALTER TABLE public.qms_document_import_reviews NO FORCE ROW LEVEL SECURITY;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM public.qms_document_import_reviews) THEN
        RAISE EXCEPTION 'Cannot remove recorded document import reviews';
    END IF;
END $$;
DROP TABLE public.qms_document_import_reviews;
DROP FUNCTION public.validate_document_import_review();
""")
    _update_audit_constraint(downgrade=True)
