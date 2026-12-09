"use client";

import { useEffect, useRef, useState } from "react";
import { setWorkspaceTarget } from "../lib/workspace-navigation";

const classifications = {
  conformity: "Conformity",
  nonconformity: "Nonconformity",
  opportunity: "Opportunity for improvement",
  observation: "Observation",
} as const;
type Classification = keyof typeof classifications;

type LinkedNCR = { id: string; code: string; state: string };
type NCRProcess = { id: string; code: string; name: string };
type NCRProcesses = { fixed: boolean; items: NCRProcess[] };
type Finding = {
  id: string; audit_id: string; unit_id: string; agenda_item_id: string;
  source_result_id: string; source_result_version: number;
  criterion_id: string; criterion_title: string; criterion_reference: string;
  title: string; classification: Classification; observations: string;
  author_id: string; author_name: string; recorded_at: string;
  withdrawn_at: string | null; withdrawal_reason: string | null; linked_ncr: LinkedNCR | null;
};
type Page = {
  audit_id: string; unit_id: string; agenda_item_id: string; actor_id: string;
  latest_result_id: string | null; can_record: boolean; can_withdraw: boolean; can_create_ncr: boolean;
  items: Finding[]; has_more: boolean;
};
type Criterion = { id: string; title: string; reference: string };
type Draft = { kind: "record"; resultId: string } | { kind: "withdraw" | "ncr"; finding: Finding };
type RecordFinding = {
  id: string; source_result_id: string; criterion_id: string; title: string;
  classification: Classification; observations: string;
};
type Command = { kind: "record"; body: RecordFinding } |
  { kind: "withdraw"; id: string; body: { reason: string } } |
  { kind: "ncr"; id: string; body: { process_id: string; code: string; severity: string; title: string; description: string } };

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const pageSize = 20;
class FindingRequestError extends Error {
  constructor(readonly status: number) { super(String(status)); }
}
async function request<T>(path: string, signal: AbortSignal, command?: Command): Promise<T> {
  const cookie = command ? document.cookie.split("; ").find(value => value.startsWith("pm_csrf=")) : undefined;
  const response = await fetch(path, {
    cache: "no-store", signal, ...(command ? {
      method: "POST", body: JSON.stringify(command.body),
      headers: { "Content-Type": "application/json", "X-CSRF-Token": decodeURIComponent(cookie?.slice(8) ?? "") },
    } : {}),
  });
  if (response.status !== (command && command.kind !== "withdraw" ? 201 : 200)) throw new FindingRequestError(response.status);
  return await response.json() as T;
}
function validNCR(ncr: LinkedNCR) {
  return !!ncr && uuid.test(ncr.id) && typeof ncr.code === "string" && typeof ncr.state === "string";
}
function ncrHref(ncr: LinkedNCR, unitId: string) {
  const url = setWorkspaceTarget(new URL("https://workspace.invalid/#ncr-heading"), {
    recordId: ncr.id, unitId, source: "audit_finding",
  });
  return url.pathname + url.search + url.hash;
}
function valid(row: Finding, auditId: string, unitId: string, itemId: string) {
  return row && uuid.test(row.id) && row.audit_id === auditId && row.unit_id === unitId &&
    row.agenda_item_id === itemId && uuid.test(row.source_result_id) && uuid.test(row.criterion_id) &&
    (row.linked_ncr === null || validNCR(row.linked_ncr)) && uuid.test(row.author_id) && Object.hasOwn(classifications, row.classification) &&
    typeof row.observations === "string" && typeof row.title === "string" &&
    typeof row.criterion_title === "string" && typeof row.criterion_reference === "string" &&
    typeof row.author_name === "string" && Number.isFinite(Date.parse(row.recorded_at)) &&
    Number.isSafeInteger(row.source_result_version) && row.source_result_version > 0 &&
    (row.withdrawn_at === null ? row.withdrawal_reason === null :
      Number.isFinite(Date.parse(row.withdrawn_at)) && typeof row.withdrawal_reason === "string");
}

export function AuditFindings({ auditId, unitId, itemId, actorId, resultId,
  disabled, onBusyChange, onAccessChanged }: {
  auditId: string; unitId: string; itemId: string; actorId: string; resultId: string;
  disabled: boolean; onBusyChange: (busy: boolean) => void; onAccessChanged: (status: number) => void;
}) {
  const path = `/api/identity/internal-audits/audits/${auditId}/execution/${itemId}/findings`;
  const [open, setOpen] = useState(false), [page, setPage] = useState<Page | null>(null);
  const [offset, setOffset] = useState(0), [refresh, setRefresh] = useState(0);
  const [error, setError] = useState(""), [notice, setNotice] = useState("");
  const [criteria, setCriteria] = useState<Criterion[]>([]), [criterion, setCriterion] = useState("");
  const [loadingCriteria, setLoadingCriteria] = useState(false);
  const [processes, setProcesses] = useState<NCRProcesses | null>(null);
  const [processId, setProcessId] = useState("");
  const [loadingProcesses, setLoadingProcesses] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [retry, setRetry] = useState<Command | null>(null);
  const [busy, setBusy] = useState(false);
  const summary = useRef<HTMLElement>(null);
  const ncrCode = useRef<HTMLInputElement>(null);
  const callbacks = useRef({ onBusyChange, onAccessChanged });
  const mutation = useRef<AbortController | null>(null);
  const lookup = useRef<AbortController | null>(null);

  useEffect(() => {
    callbacks.current = { onBusyChange, onAccessChanged };
  }, [onBusyChange, onAccessChanged]);
  useEffect(() => {
    if (draft?.kind === "ncr") ncrCode.current?.focus();
  }, [draft]);
  useEffect(() => () => {
    lookup.current?.abort();
    if (mutation.current) {
      mutation.current.abort();
      callbacks.current.onBusyChange(false);
    }
  }, []);

  function access(cause: unknown) {
    if (!(cause instanceof FindingRequestError) || ![401, 403, 404].includes(cause.status)) return false;
    setDraft(null);
    setRetry(null);
    setCriteria([]);
    setPage(null);
    callbacks.current.onAccessChanged(cause.status);
    return true;
  }

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void request<Page>(`${path}?offset=${offset}&limit=${pageSize}`, controller.signal).then(value => {
      if (controller.signal.aborted) return;
      if (value.audit_id !== auditId || value.unit_id !== unitId || value.agenda_item_id !== itemId ||
          value.actor_id !== actorId || !Array.isArray(value.items) ||
          typeof value.can_record !== "boolean" || typeof value.can_withdraw !== "boolean" ||
          typeof value.can_create_ncr !== "boolean" || typeof value.has_more !== "boolean" ||
          (value.latest_result_id !== null && !uuid.test(value.latest_result_id)) ||
          value.items.some(row => !valid(row, auditId, unitId, itemId))) throw new Error("Mismatched findings");
      setPage(value);
    }).catch(cause => {
      if (controller.signal.aborted) return;
      if (cause instanceof FindingRequestError && [401, 403, 404].includes(cause.status)) {
        callbacks.current.onAccessChanged(cause.status);
      } else setError("Findings could not be loaded. Refresh to retry.");
    });
    return () => controller.abort();
  }, [actorId, auditId, itemId, offset, open, path, refresh, resultId, unitId]);

  function reload(next: number) {
    setPage(null);
    setError("");
    setNotice("");
    setOffset(next);
    setRefresh(value => value + 1);
  }

  async function search(q: string) {
    lookup.current?.abort();
    const controller = new AbortController();
    lookup.current = controller;
    setLoadingCriteria(true);
    try {
      const list = await request<Criterion[]>(`${path}/criteria?q=${encodeURIComponent(q)}`, controller.signal);
      if (controller.signal.aborted) return;
      if (!Array.isArray(list) || list.some(row => !uuid.test(row.id) ||
        typeof row.title !== "string" || typeof row.reference !== "string")) throw new Error("Mismatched criteria");
      setCriteria(previous => {
        const retained = previous.find(row => row.id === criterion);
        return retained && !list.some(row => row.id === criterion) ? [retained, ...list] : list;
      });
    } catch (cause) {
      if (!controller.signal.aborted && !access(cause)) setError("Criteria could not be loaded. Try searching again.");
    } finally {
      if (!controller.signal.aborted) setLoadingCriteria(false);
    }
  }

  async function searchProcesses(findingId: string, q: string) {
    lookup.current?.abort();
    const controller = new AbortController();
    lookup.current = controller;
    setLoadingProcesses(true);
    setError("");
    try {
      const result = await request<NCRProcesses>(
        `${path}/${findingId}/ncr-processes?q=${encodeURIComponent(q)}`, controller.signal);
      if (controller.signal.aborted) return;
      if (typeof result.fixed !== "boolean" || !Array.isArray(result.items) ||
          result.items.some(row => !uuid.test(row.id) || typeof row.code !== "string" || typeof row.name !== "string")) {
        throw new Error("Mismatched processes");
      }
      setProcesses(result);
      setProcessId(previous => result.fixed ? result.items[0]?.id ?? "" :
        result.items.some(row => row.id === previous) ? previous : "");
    } catch (cause) {
      if (!controller.signal.aborted && !access(cause)) setError("Processes could not be loaded. Search again to retry.");
    } finally {
      if (!controller.signal.aborted) setLoadingProcesses(false);
    }
  }

  function closeDraft() {
    lookup.current?.abort();
    setDraft(null);
    setRetry(null);
    setCriterion("");
    setCriteria([]);
    setLoadingCriteria(false);
    setProcesses(null);
    setProcessId("");
    setLoadingProcesses(false);
    summary.current?.focus();
  }

  async function save(command: Command) {
    if (disabled || mutation.current || !page || !draft) return;
    if (command.kind === "record" && (!page.can_record || command.body.source_result_id !== page.latest_result_id)) return;
    if (command.kind === "withdraw" && !page.can_withdraw) return;
    if (command.kind === "ncr" && !page.can_create_ncr) return;
    const controller = new AbortController();
    mutation.current = controller;
    setBusy(true);
    setError("");
    setNotice("");
    callbacks.current.onBusyChange(true);
    try {
      if (command.kind === "ncr") {
        const ncr = await request<LinkedNCR>(`${path}/${command.id}/ncr`, controller.signal, command);
        if (controller.signal.aborted) return;
        if (!validNCR(ncr) || ncr.code !== command.body.code) throw new Error("Unconfirmed NCR");
        closeDraft();
        reload(offset);
        setNotice("Nonconformity draft created. Open the linked case to continue its workflow.");
        return;
      }
      const row = await request<Finding>(command.kind === "record" ? path : `${path}/${command.id}/withdraw`,
        controller.signal, command);
      if (controller.signal.aborted) return;
      if (!valid(row, auditId, unitId, itemId) || row.author_id !== actorId ||
          (command.kind === "record" && (row.id !== command.body.id || row.source_result_id !== command.body.source_result_id ||
          row.criterion_id !== command.body.criterion_id || row.classification !== command.body.classification ||
          row.title !== command.body.title || row.observations !== command.body.observations)) ||
          (command.kind === "withdraw" && (row.id !== command.id || !row.withdrawn_at || row.withdrawal_reason !== command.body.reason))) {
        throw new Error("Unconfirmed finding");
      }
      closeDraft();
      reload(0);
      setNotice(command.kind === "record" ? "Finding recorded." : "Finding withdrawn. History is preserved.");
    } catch (cause) {
      if (controller.signal.aborted || access(cause)) return;
      if (cause instanceof FindingRequestError && cause.status === 409) {
        setRetry(null);
        if (command.kind === "ncr") {
          setError("The code, process or finding conflicts with current records. Correct the draft or refresh.");
        } else {
          setPage(null);
          setError("The activity result or finding changed. Refresh before submitting again.");
        }
        return;
      }
      setRetry(command);
      setError("The save could not be verified. Retry the same decision or refresh the findings.");
    } finally {
      if (!controller.signal.aborted) {
        mutation.current = null;
        setBusy(false);
        callbacks.current.onBusyChange(false);
      }
    }
  }

  const recordable = page?.can_record && page.latest_result_id === resultId;
  const sourceChanged = draft?.kind === "record" && (draft.resultId !== resultId || draft.resultId !== page?.latest_result_id);
  const allowed = draft?.kind === "record" ? recordable && !sourceChanged :
    draft?.kind === "ncr" ? !!page?.can_create_ncr : !!page?.can_withdraw;
  return <details className="ncr-timeline" onToggle={event => { if (event.currentTarget.open) setOpen(true); }}>
    <summary ref={summary}>Findings</summary>
    {open && <div className="audit-activity-result" aria-busy={(!page && !error) || busy}>
      {error && <p className="error-notice" role="alert">{error}</p>}
      {notice && <p className="success-notice" role="status">{notice}</p>}
      {!page && !error && <div className="related-capa-loading" role="status" aria-label="Loading findings"><span aria-hidden="true"/></div>}
      {page && !page.items.length && <p className="qms-history-caption">No findings recorded for this activity.</p>}
      {page && <ul className="related-capa-list">{page.items.map(row => <li key={row.id}>
        <div className="audit-activity-result">
          <strong>{row.title}</strong>
          <span>{classifications[row.classification]} · {row.withdrawn_at ? "Withdrawn" : "Recorded"}</span>
          <span>Criterion · {row.criterion_reference} · {row.criterion_title}</span>
          <span>Result {row.source_result_version}{row.source_result_id !== page.latest_result_id ? " · Earlier result" : ""}</span>
          <span className="ia-scope-summary">{row.observations}</span>
          <small>{row.author_name} · {new Date(row.recorded_at).toLocaleString()}</small>
          {row.linked_ncr && !draft && <div className="ncr-form-actions">
            <a className="secondary-action compact-action" href={ncrHref(row.linked_ncr, unitId)}>
              Open NCR {row.linked_ncr.code}
            </a>
            <span>{row.linked_ncr.state.replaceAll("_", " ")}</span>
          </div>}
          {!row.linked_ncr && !row.withdrawn_at && row.classification === "nonconformity" && page.can_create_ncr && !draft &&
            <div className="ncr-form-actions"><button type="button" className="primary-action compact-action"
              disabled={disabled} onClick={() => {
                setDraft({ kind: "ncr", finding: row }); setNotice(""); void searchProcesses(row.id, "");
              }}>Create NCR draft</button></div>}
          {row.withdrawn_at ? <span className="ia-scope-summary">Withdrawal · {row.withdrawal_reason}</span> :
            page.can_withdraw && row.author_id === actorId && !draft &&
            <div className="ncr-form-actions"><button type="button" className="secondary-action compact-action"
              disabled={disabled} onClick={() => { setDraft({ kind: "withdraw", finding: row }); setError(""); setNotice(""); }}>
              Withdraw finding
            </button></div>}
        </div>
      </li>)}</ul>}
      <div className="ncr-form-actions">
        {recordable && !draft && <button type="button" className="primary-action compact-action" disabled={disabled}
          onClick={() => { setDraft({ kind: "record", resultId }); setError(""); setNotice(""); void search(""); }}>
          Record finding
        </button>}
        {error && !retry && <button type="button" className="secondary-action compact-action" disabled={disabled || busy}
          onClick={() => reload(offset)}>Refresh findings</button>}
      </div>
      {draft && <form className="ncr-editor" aria-label={draft.kind === "record" ? "Finding draft" : draft.kind === "ncr" ? "Nonconformity draft" : "Withdraw finding"}
        onSubmit={event => {
          event.preventDefault();
          if (!allowed) return;
          if (retry) { void save(retry); return; }
          const fields = new FormData(event.currentTarget);
          const entry = (key: string) => String(fields.get(key) ?? "").trim();
          if (draft.kind === "withdraw" && entry("reason")) {
            void save({ kind: "withdraw", id: draft.finding.id, body: { reason: entry("reason") } });
          }
          if (draft.kind === "ncr" && processId && entry("code") && entry("title") && entry("description")) {
            void save({ kind: "ncr", id: draft.finding.id, body: { process_id: processId,
              code: entry("code"), title: entry("title"), description: entry("description"), severity: entry("severity") } });
          }
          const category = entry("classification");
          if (draft.kind === "record" && criterion && entry("title") && entry("observations") && Object.hasOwn(classifications, category)) {
            void save({ kind: "record", body: { id: crypto.randomUUID(), source_result_id: draft.resultId,
              criterion_id: criterion, classification: category as Classification,
              title: entry("title"), observations: entry("observations") } });
          }
        }}>
        {sourceChanged && page && <p className="error-notice" role="status">The draft references an earlier result. Reopen the activity to record a new finding.</p>}
        <fieldset className="ncr-editor-content" disabled={!allowed || busy || disabled || !!retry}>
          {draft.kind === "record" ? <>
            <label>Find a criterion<input type="search" name="criterionSearch" maxLength={160}/></label>
            <button type="button" className="secondary-action compact-action" disabled={loadingCriteria}
              onClick={event => { if (event.currentTarget.form) void search(String(new FormData(event.currentTarget.form).get("criterionSearch") ?? "")); }}>
              {loadingCriteria ? "Searching…" : "Search criteria"}
            </button>
            <label>Criterion<select value={criterion} onChange={event => setCriterion(event.target.value)} required>
              <option value="">Select a criterion</option>
              {criteria.map(choice => <option key={choice.id} value={choice.id}>{choice.reference} · {choice.title}</option>)}
            </select></label>
            <label>Classification<select name="classification" required defaultValue=""><option value="">Select a classification</option>{Object.entries(classifications).map(([code, label]) =>
              <option key={code} value={code}>{label}</option>
            )}</select></label>
            <label>Finding title<input name="title" required maxLength={160}/></label>
            <label>Observations<textarea name="observations" required maxLength={4000} rows={4}/></label>
          </> : draft.kind === "ncr" ? <>
            <p className="qms-history-caption">Write a summary for the people handling this case. The audit observations stay in the finding.</p>
            {!processes?.fixed && <div className="ncr-form-actions">
              <label>Find a process<input type="search" name="processSearch" maxLength={160}/></label>
              <button type="button" className="secondary-action compact-action" disabled={loadingProcesses}
                onClick={event => {
                  if (event.currentTarget.form) void searchProcesses(draft.finding.id,
                    String(new FormData(event.currentTarget.form).get("processSearch") ?? ""));
                }}>{loadingProcesses ? "Searching…" : "Search processes"}</button>
            </div>}
            {processes?.fixed ? <p>{processes.items.length ?
              `Process · ${processes.items[0].code} · ${processes.items[0].name}` : "The audited process is unavailable."}</p> :
              <label>Process<select required value={processId} disabled={loadingProcesses}
                onChange={event => setProcessId(event.target.value)}>
                <option value="">Select an active process</option>
                {processes?.items.map(row => <option key={row.id} value={row.id}>{row.code} · {row.name}</option>)}
              </select></label>}
            {!!processes && !processes.fixed && !processes.items.length &&
              <p className="qms-history-caption">No active processes match the search in this unit.</p>}
            <label>NCR code<input ref={ncrCode} name="code" maxLength={40} required /></label>
            <label>Severity<select name="severity" defaultValue="minor">
              <option value="minor">Minor</option><option value="major">Major</option><option value="critical">Critical</option>
            </select></label>
            <label>Case title<input name="title" required maxLength={160}/></label>
            <label>Case summary<textarea name="description" required maxLength={4000} rows={3}/></label>
          </> : <label>Withdrawal reason<textarea name="reason" required maxLength={500} rows={3}/></label>}
        </fieldset>
        <div className="ncr-form-actions">
          <button type="submit" className="primary-action compact-action"
            disabled={!allowed || disabled || busy || (draft.kind === "record" && !criterion) ||
              (draft.kind === "ncr" && (!processId || loadingProcesses))}>
            {retry ? "Retry same decision" : draft.kind === "record" ? "Save finding" :
              draft.kind === "ncr" ? "Save NCR draft" : "Confirm withdrawal"}
          </button>
          <button type="button" className="secondary-action compact-action" disabled={busy} onClick={() => {
            if (retry) reload(offset);
            closeDraft();
          }}>{retry ? "Check saved findings" : "Cancel"}</button>
        </div>
      </form>}
      {page && !draft && (offset > 0 || page.has_more) && <div className="ia-pagination">
        <button type="button" className="secondary-action compact-action" disabled={!offset || disabled}
          onClick={() => reload(offset - pageSize)}>Previous findings</button>
        <span>Page {offset/pageSize+1}</span>
        <button type="button" className="secondary-action compact-action" disabled={!page.has_more || disabled}
          onClick={() => reload(offset + pageSize)}>More findings</button>
      </div>}
    </div>}
  </details>;
}
