"use client";

import { ClipboardCheck, RefreshCw } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { AuditFindings } from "./audit-findings";

type Audit = { id: string; unit_id: string; row_version: number };
type Result = {
  id: string; agenda_item_id: string; audit_id: string; unit_id: string;
  source_audit_version: number; result_version: number; outcome: "completed" | "not_performed";
  notes: string; actor_user_id: string; actor_name_snapshot: string; recorded_at: string;
  document_revision_id: string | null; document_code_snapshot: string | null;
  document_revision_snapshot: string | null;
};
type Item = { id: string; sequence: number; title: string; auditor_name: string; can_record: boolean; latest: Result | null };
type Page = { audit_id: string; unit_id: string; audit_version: number; actor_user_id: string; items: Item[]; has_more: boolean };
type DocumentChoice = { document_revision_id: string; code: string; title: string; revision: string };
type Command = {
  operation_id: string; expected_audit_version: number; expected_result_version: number;
  outcome: Result["outcome"]; notes: string; document_revision_id: string | null;
};

class RequestError extends Error {
  constructor(readonly status: number) { super(String(status)); }
}
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const label = (result: Result | null) => result ? result.outcome === "completed" ? "Completed" : "Not performed" : "Pending";
const pageSize = 20;

function validResult(row: Result, audit: Audit, item: string) {
  return row && uuid.test(row.id) && row.agenda_item_id === item && row.audit_id === audit.id &&
    row.unit_id === audit.unit_id && row.source_audit_version === audit.row_version &&
    Number.isSafeInteger(row.result_version) && row.result_version > 0 &&
    (row.outcome === "completed" || row.outcome === "not_performed") && typeof row.notes === "string" &&
    uuid.test(row.actor_user_id) && typeof row.actor_name_snapshot === "string" &&
    Number.isFinite(Date.parse(row.recorded_at)) &&
    (row.document_revision_id === null || (uuid.test(row.document_revision_id) &&
      typeof row.document_code_snapshot === "string" && typeof row.document_revision_snapshot === "string"));
}
async function json<T>(path: string, signal: AbortSignal, init?: RequestInit, status = 200): Promise<T> {
  const response = await fetch(path, { ...init, cache: "no-store", signal });
  if (response.status !== status) throw new RequestError(response.status);
  return await response.json() as T;
}

function ResultDetails({ result, historical = false }: { result: Result; historical?: boolean }) {
  return <div className="audit-activity-result">
    {historical && <strong>{label(result)}</strong>}
    <span className="ia-scope-summary">{result.notes}</span>
    {result.document_revision_id && <span>Evidence · {result.document_code_snapshot} · Revision {result.document_revision_snapshot}</span>}
    <small>Result {result.result_version} · {result.actor_name_snapshot} · {new Date(result.recorded_at).toLocaleString()}</small>
  </div>;
}

export function AuditActivityExecution({ audit, disabled, onBusyChange, onAccessChanged }: {
  audit: Audit; disabled: boolean;
  onBusyChange: (busy: boolean) => void; onAccessChanged: (status: number) => void;
}) {
  const headingId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const callbacks = useRef({ onBusyChange, onAccessChanged });
  const mutation = useRef<AbortController | null>(null);
  const secondary = useRef<AbortController | null>(null);
  const [page, setPage] = useState<Page | null>(null);
  const [offset, setOffset] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [draft, setDraft] = useState<Item | null>(null);
  const [retry, setRetry] = useState<Command | null>(null);
  const [documents, setDocuments] = useState<DocumentChoice[]>([]);
  const [selectedDocument, setSelectedDocument] = useState("");
  const [findingDocuments, setFindingDocuments] = useState(false);
  const [history, setHistory] = useState<{ itemId: string; results: Result[]; offset: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const { id, unit_id, row_version } = audit;
  const basePath = `/api/identity/internal-audits/audits/${id}`;

  useEffect(() => { callbacks.current = { onBusyChange, onAccessChanged }; }, [onBusyChange, onAccessChanged]);
  useEffect(() => () => {
    secondary.current?.abort();
    if (mutation.current) {
      mutation.current.abort();
      callbacks.current.onBusyChange(false);
    }
  }, []);

  function accessLost(cause: unknown) {
    if (!(cause instanceof RequestError) || ![401, 403, 404].includes(cause.status)) return false;
    setPage(null);
    setDraft(null);
    setDocuments([]);
    setHistory(null);
    setRetry(null);
    callbacks.current.onAccessChanged(cause.status);
    return true;
  }

  useEffect(() => {
    const controller = new AbortController();
    const current = { id, unit_id, row_version };
    void json<Page>(`${basePath}/execution?limit=${pageSize}&offset=${offset}`, controller.signal).then(value => {
      if (controller.signal.aborted) return;
      if (!value || value.audit_id !== id || value.unit_id !== unit_id || value.audit_version !== row_version ||
          !uuid.test(value.actor_user_id) || !Array.isArray(value.items) || typeof value.has_more !== "boolean" ||
          value.items.some(item => !uuid.test(item.id) || typeof item.title !== "string" ||
            typeof item.auditor_name !== "string" || typeof item.can_record !== "boolean" ||
            (item.latest !== null && !validResult(item.latest, current, item.id)))) throw new Error("Mismatched execution page");
      setPage(value);
      setDraft(previous => previous ? value.items.find(item => item.id === previous.id && item.can_record) ?? null : null);
    }).catch(cause => {
      if (controller.signal.aborted) return;
      if (cause instanceof RequestError && [401, 403, 404].includes(cause.status)) {
        callbacks.current.onAccessChanged(cause.status);
      } else setError("Activity results could not be loaded. Refresh to try again.");
    });
    return () => controller.abort();
  }, [basePath, id, offset, refresh, row_version, unit_id]);

  function reload(next = offset, keepDraft = false) {
    secondary.current?.abort();
    setPage(null);
    if (!keepDraft) setDraft(null);
    setRetry(null);
    setHistory(null);
    setFindingDocuments(false);
    setError("");
    setNotice("");
    setOffset(next);
    setRefresh(value => value + 1);
  }

  async function searchDocuments(query: string) {
    secondary.current?.abort();
    const controller = new AbortController();
    secondary.current = controller;
    setFindingDocuments(true);
    setError("");
    try {
      const rows = await json<DocumentChoice[]>(`${basePath}/competence/documents?limit=30&q=${encodeURIComponent(query)}`, controller.signal);
      if (controller.signal.aborted) return;
      if (!Array.isArray(rows) || rows.some(row => !uuid.test(row.document_revision_id) ||
          [row.code, row.title, row.revision].some(value => typeof value !== "string"))) throw new Error("Mismatched document results");
      setDocuments(previous => {
        const retained = previous.find(row => row.document_revision_id === selectedDocument);
        return retained && !rows.some(row => row.document_revision_id === selectedDocument) ? [retained, ...rows] : rows;
      });
    } catch (cause) {
      if (!controller.signal.aborted && !accessLost(cause)) setError("Evidence search failed. Try searching again.");
    } finally {
      if (!controller.signal.aborted) setFindingDocuments(false);
    }
  }

  async function openHistory(item: Item, offset: number) {
    secondary.current?.abort();
    const controller = new AbortController();
    secondary.current = controller;
    setError("");
    try {
      const rows = await json<Result[]>(`${basePath}/execution/${item.id}/results?limit=21&offset=${offset}`, controller.signal);
      if (controller.signal.aborted) return;
      if (!Array.isArray(rows) || rows.some(row => !validResult(row, audit, item.id))) throw new Error("Mismatched history");
      setHistory({ itemId: item.id, results: rows, offset });
    } catch (cause) {
      if (!controller.signal.aborted && !accessLost(cause)) setError("Result history could not be loaded. Try again.");
    }
  }

  async function submit(command: Command) {
    if (!draft?.can_record || disabled || mutation.current || !page) return;
    const current = draft;
    const controller = new AbortController();
    mutation.current = controller;
    setError("");
    setNotice("");
    setBusy(true);
    callbacks.current.onBusyChange(true);
    try {
      const cookie = document.cookie.split("; ").find(value => value.startsWith("pm_csrf="));
      const result = await json<Result>(`${basePath}/execution/${current.id}/results`, controller.signal, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": decodeURIComponent(cookie?.slice(8) ?? "") },
        body: JSON.stringify(command),
      }, 201);
      if (controller.signal.aborted) return;
      if (!validResult(result, audit, current.id) || result.id !== command.operation_id ||
          result.actor_user_id !== page.actor_user_id || result.result_version !== command.expected_result_version + 1 ||
          result.outcome !== command.outcome || result.notes !== command.notes ||
          result.document_revision_id !== command.document_revision_id) throw new Error("Mismatched saved result");
      setPage({ ...page, items: page.items.map(item => item.id === current.id ? { ...item, latest: result } : item) });
      setDraft(null);
      setRetry(null);
      setNotice("Activity result recorded.");
      heading.current?.focus();
    } catch (cause) {
      if (controller.signal.aborted || accessLost(cause)) return;
      if (cause instanceof RequestError && cause.status === 409) {
        setRetry(null);
        setError("The result or evidence changed. Refresh before recording against the current activity.");
        setPage({ ...page, items: page.items.map(item => item.id === current.id ? { ...item, can_record: false } : item) });
        return;
      }
      setRetry(command);
      setError("The save could not be verified. Retry the same result to check whether it was recorded.");
    } finally {
      if (!controller.signal.aborted) {
        mutation.current = null;
        setBusy(false);
        callbacks.current.onBusyChange(false);
      }
    }
  }

  const canSave = !!draft && !!page?.items.find(item => item.id === draft.id)?.can_record;
  return <section className="ncr-read-section" aria-labelledby={headingId} aria-busy={(!page && !error) || busy}>
    <div className="related-capas-heading">
      <h4 id={headingId} ref={heading} tabIndex={-1}><ClipboardCheck size={17} aria-hidden="true"/> Activity results</h4>
      <button type="button" className="icon-button" aria-label="Refresh activity results" onClick={() => reload(offset, true)} disabled={busy || !!retry}>
        <RefreshCw size={16} aria-hidden="true"/>
      </button>
    </div>
    <p>Record what was observed for each scheduled activity. Corrections add a result and preserve the earlier entries.</p>
    {error && <p className="error-notice" role="alert">{error}</p>}
    {notice && <p className="success-notice" role="status">{notice}</p>}
    {!page && !error && <div className="related-capa-loading" role="status" aria-label="Loading activity results"><span aria-hidden="true"/></div>}
    {page && !page.items.length && <p className="qms-history-caption">No scheduled activities on this page.</p>}
    {page && <ul className="related-capa-list">{page.items.map(item => <li key={item.id}>
      <div>
        <strong>{item.sequence} · {item.title}</strong>
        <span>{item.latest ? label(item.latest) : `${item.auditor_name} · Pending`}</span>
        {item.latest && <ResultDetails result={item.latest}/>}
        <div className="ncr-form-actions">
          {item.can_record && !draft && <button type="button" className="secondary-action compact-action"
            disabled={disabled || busy} onClick={() => { setDraft(item); setDocuments([]); setSelectedDocument(""); setHistory(null); setError(""); }}>
            {item.latest ? "Record correction" : "Record result"}
          </button>}
          {item.latest && !draft && <button type="button" className="secondary-action compact-action"
            onClick={() => void openHistory(item, 0)} disabled={disabled || busy}>View result history</button>}
        </div>
        {item.latest && <AuditFindings auditId={id} unitId={unit_id} itemId={item.id} actorId={page.actor_user_id}
          resultId={item.latest.id} disabled={disabled || busy || !!draft}
          onBusyChange={onBusyChange} onAccessChanged={onAccessChanged}/>}
        {history?.itemId === item.id && <section aria-label={`Result history for ${item.title}`}>
          <ol className="related-capa-list">{history.results.slice(0, 20).map(result => <li key={result.id}><ResultDetails result={result} historical/></li>)}</ol>
          <div className="ncr-form-actions">
            {history.offset > 0 && <button type="button" className="secondary-action compact-action"
              onClick={() => void openHistory(item, Math.max(0, history.offset - 20))}>Previous results</button>}
            {history.results.length === 21 && <button type="button" className="secondary-action compact-action"
              onClick={() => void openHistory(item, history.offset + 20)}>More results</button>}
            <button type="button" className="secondary-action compact-action" onClick={() => setHistory(null)}>Close history</button>
          </div>
        </section>}
      </div>
    </li>)}</ul>}
    {draft && <form className="ncr-editor" aria-label={`Result for ${draft.title}`} onSubmit={event => {
      event.preventDefault();
      if (!canSave) return;
      if (retry) { void submit(retry); return; }
      const fields = new FormData(event.currentTarget);
      const notes = String(fields.get("notes") ?? "").trim();
      if (!notes) { setError("Record what was observed or why the activity was not performed."); return; }
      const documentId = String(fields.get("document") ?? "");
      void submit({
        operation_id: crypto.randomUUID(), expected_audit_version: row_version,
        expected_result_version: draft.latest?.result_version ?? 0,
        outcome: fields.get("outcome") === "not_performed" ? "not_performed" : "completed",
        notes, document_revision_id: documentId || null,
      });
    }}>
      <fieldset className="ncr-editor-content" disabled={busy || disabled || !!retry || !canSave}>
        <label>Outcome<select name="outcome" defaultValue={draft.latest?.outcome ?? "completed"}>
          <option value="completed">Completed</option><option value="not_performed">Not performed</option>
        </select></label>
        <label>Observations or reason<textarea name="notes" required maxLength={4000} rows={4}/></label>
        <label>Find released evidence<input name="documentSearch" type="search" maxLength={160}/></label>
        <button type="button" className="secondary-action compact-action" disabled={findingDocuments} onClick={event => {
          if (event.currentTarget.form) void searchDocuments(String(new FormData(event.currentTarget.form).get("documentSearch") ?? ""));
        }}>{findingDocuments ? "Searching…" : "Search documents"}</button>
        <label>Evidence revision<select name="document" disabled={findingDocuments} value={selectedDocument}
          onChange={event => setSelectedDocument(event.target.value)}>
          <option value="">No document linked</option>
          {documents.map(row => <option key={row.document_revision_id} value={row.document_revision_id}>
            {row.code} · {row.title} · {row.revision}
          </option>)}
        </select></label>
      </fieldset>
      <div className="ncr-form-actions">
        <button type="submit" className="primary-action compact-action" disabled={disabled || busy || !canSave || findingDocuments}>
          {retry ? "Retry same result" : "Save result"}
        </button>
        <button type="button" className="secondary-action compact-action" disabled={busy}
          onClick={() => { reload(); heading.current?.focus(); }}>{retry ? "Check saved results" : "Cancel"}</button>
      </div>
    </form>}
    {page && !draft && (offset > 0 || page.has_more) && <div className="ia-pagination">
      <button type="button" className="secondary-action compact-action" disabled={!offset || disabled} onClick={() => reload(offset - pageSize)}>Previous activities</button>
      <span>Page {offset / pageSize + 1}</span>
      <button type="button" className="secondary-action compact-action" disabled={!page.has_more || disabled} onClick={() => reload(offset + pageSize)}>More activities</button>
    </div>}
  </section>;
}
