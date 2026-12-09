"use client";

import { useEffect, useRef, useState } from "react";
import { RecordWorkspaceSkeleton } from "./record-workspace-skeleton";

type Activity = {
  id: string; sequence: number; title: string; result_id: string | null;
  outcome: "completed" | "not_performed" | null; result_version: number | null;
  document_code_snapshot: string | null; document_revision_snapshot: string | null;
  file_sha256: string | null;
};
type Finding = {
  id: string; title: string; classification: string; criterion_reference: string;
  source_result_version: number; withdrawn: boolean;
};
type Snapshot = { activities: Activity[]; findings: Finding[] };
type Report = {
  id: string; report_version: number; source_audit_version: number; author_name: string;
  recorded_at: string; snapshot_digest: string; conclusion: string; follow_up: string;
  snapshot: Snapshot;
  review: { reviewer_name: string; recorded_at: string; decision: "approve" | "return"; reason: string } | null;
};
type History = {
  id: string; report_version: number; recorded_at: string; decision: "approve" | "return" | null;
};
type Workspace = {
  audit_id: string; unit_id: string; audit_version: number; preview_digest: string | null;
  preview: Snapshot | null; report: Report | null; history: History[]; more_history: boolean;
  can_submit: boolean; can_review: boolean;
};
type Scope = { id: string; unit_id: string; tenant_id: string; row_version: number; code: string; name: string; state: string; actual_start?: string | null; actual_end?: string | null };
type Submit = { id: string; expected_audit_version: number; snapshot_digest: string; conclusion: string; follow_up: string };
type Review = { expected_audit_version: number; decision: "approve" | "return"; reason: string };
type Command = { kind: "submit"; body: Submit } | { kind: "review"; reportId: string; body: Review };
type Outcome = { audit: Scope; report: Report };
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const digest = /^[0-9a-f]{64}$/;
const date = (value: string) => new Date(value).toLocaleString();
const label = (value: string) => value.replaceAll("_", " ");
const status = (decision: History["decision"]) => decision === "approve" ? "Approved" : decision === "return" ? "Returned" : "Under review";

class ReportRequestError extends Error {
  constructor(readonly status: number) { super(String(status)); }
}
async function request<T>(path: string, signal: AbortSignal, command?: Command): Promise<T> {
  const csrf = command ? document.cookie.split("; ").find(value => value.startsWith("pm_csrf=")) : undefined;
  const response = await fetch(path, {
    cache: "no-store", signal, ...(command ? {
      method: "POST", body: JSON.stringify(command.body),
      headers: { "Content-Type": "application/json", "X-CSRF-Token": decodeURIComponent(csrf?.slice(8) ?? "") },
    } : {}),
  });
  if (response.status !== (command?.kind === "submit" ? 201 : 200)) throw new ReportRequestError(response.status);
  return await response.json() as T;
}
function validSnapshot(snapshot: Snapshot) {
  return !!snapshot && Array.isArray(snapshot.activities) && Array.isArray(snapshot.findings);
}
function validReport(report: Report) {
  return !!report && uuid.test(report.id) && digest.test(report.snapshot_digest) &&
    Number.isSafeInteger(report.report_version) && report.report_version > 0 &&
    typeof report.conclusion === "string" && typeof report.follow_up === "string" &&
    validSnapshot(report.snapshot) && (!report.review || ["approve", "return"].includes(report.review.decision));
}
function summary(snapshot: Snapshot) {
  return {
    pending: snapshot.activities.filter(row => !row.result_id).length,
    skipped: snapshot.activities.filter(row => row.outcome === "not_performed").length,
    openFindings: snapshot.findings.filter(row => row.classification === "nonconformity" && !row.withdrawn).length,
  };
}

function ExecutionSnapshot({ value }: { value: Snapshot }) {
  const counts = summary(value);
  return <>
    <dl className="ncr-metadata">
      <div><dt>Activities</dt><dd>{value.activities.length}</dd></div>
      <div><dt>Pending results</dt><dd>{counts.pending}</dd></div>
      <div><dt>Not performed</dt><dd>{counts.skipped}</dd></div>
      <div><dt>Active nonconformity findings</dt><dd>{counts.openFindings}</dd></div>
    </dl>
    <details className="ncr-timeline"><summary>Activities and evidence</summary>
      {value.activities.length ? <ul className="related-capa-list">{value.activities.map(activity => <li key={activity.id}>
        <div className="audit-activity-result"><strong>{activity.title}</strong>
          <span>{activity.outcome ? label(activity.outcome) + " · Result " + activity.result_version : "Result pending"}</span>
          {activity.document_code_snapshot && <span>{activity.document_code_snapshot} · Revision {activity.document_revision_snapshot}</span>}
          {activity.file_sha256 && <small className="ia-scope-summary">SHA-256 · {activity.file_sha256}</small>}
        </div>
      </li>)}</ul> : <p className="qms-history-caption">No active activities.</p>}
    </details>
    <details className="ncr-timeline"><summary>Findings</summary>
      {value.findings.length ? <ul className="related-capa-list">{value.findings.map(finding => <li key={finding.id}>
        <div className="audit-activity-result"><strong>{finding.title}</strong>
          <span>{label(finding.classification)}{finding.withdrawn ? " · Withdrawn" : ""}</span>
          <span>Criterion {finding.criterion_reference} · Result {finding.source_result_version}</span>
        </div>
      </li>)}</ul> : <p className="qms-history-caption">No findings recorded.</p>}
    </details>
  </>;
}

function downloadReport(audit: Scope, unitLabel: string, report: Report) {
  if (report.review?.decision !== "approve") return;
  const escape = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, character =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character] ?? character);
  const activities = report.snapshot.activities.map(row => `<li><strong>${escape(row.title)}</strong>
    <p>${escape(label(row.outcome ?? "pending"))} · Result ${escape(row.result_version)}
    ${row.document_code_snapshot ? ` · ${escape(row.document_code_snapshot)} rev. ${escape(row.document_revision_snapshot)}` : ""}</p>
    ${row.file_sha256 ? `<small>SHA-256 ${escape(row.file_sha256)}</small>` : ""}</li>`).join("");
  const findings = report.snapshot.findings.map(row => `<li><strong>${escape(row.title)}</strong>
    <p>${escape(label(row.classification))} · Criterion ${escape(row.criterion_reference)}
    · Result ${escape(row.source_result_version)}${row.withdrawn ? " · Withdrawn" : ""}</p></li>`).join("");
  const html = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(audit.code)} · Internal audit report</title>
<style>
body{font:16px/1.55 system-ui,sans-serif;color:#172026;margin:3rem auto;max-width:52rem;padding:0 1.25rem}
header{border-top:4px solid #207d76;border-bottom:1px solid #cbd5d9;padding-block:1rem}
h1,h2,p{margin:.5em 0} h2{font-size:1.2rem} li{margin:.8em 0;break-inside:avoid}
p,small{overflow-wrap:anywhere;white-space:pre-wrap} small{color:#465660}
@media print{body{margin:0;padding:0;max-width:none} h2{break-after:avoid}}
</style>
<header><small>Perfect Match QMS · Approved internal audit report</small>
<h1>${escape(audit.code)} · ${escape(audit.name)}</h1>
<p>${escape(unitLabel)} · Fieldwork ${escape(audit.actual_start)} to ${escape(audit.actual_end)}</p>
<p>Version ${escape(report.report_version)} · Filed by ${escape(report.author_name)} · ${escape(report.recorded_at)}</p>
<p>Reviewed by ${escape(report.review.reviewer_name)} · ${escape(report.review.recorded_at)}</p></header>
<main><h2>Conclusion</h2><p>${escape(report.conclusion)}</p><h2>Follow-up</h2><p>${escape(report.follow_up || "None recorded.")}</p>
<h2>Independent review</h2><p>${escape(report.review.reason)}</p>
<h2>Activities and evidence</h2><ol>${activities}</ol>
<h2>Findings</h2>${findings ? `<ul>${findings}</ul>` : "<p>No findings recorded.</p>"}
<small>Snapshot SHA-256 · ${escape(report.snapshot_digest)}</small></main></html>`;
  const url = URL.createObjectURL(new Blob([html], { type: "text/html;charset=UTF-8" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `${audit.code.replace(/[^a-zA-Z0-9_-]/g, "-")}-audit-report-v${report.report_version}.html`;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function AuditReporting({ audit, unitLabel, disabled, onBusyChange, onAccessChanged, onAuditChanged }: {
  audit: Scope; unitLabel: string; disabled: boolean; onBusyChange: (busy: boolean) => void;
  onAccessChanged: (status: number) => void; onAuditChanged: (audit: unknown) => void;
}) {
  const path = `/api/identity/internal-audits/audits/${audit.id}/report`;
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [prior, setPrior] = useState<Report | null>(null);
  const [versionId, setVersionId] = useState("");
  const [historyOffset, setHistoryOffset] = useState(0);
  const [versionRetry, retryVersion] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [conclusion, setConclusion] = useState("");
  const [followUp, setFollowUp] = useState("");
  const [decision, setDecision] = useState<Review["decision"]>("approve");
  const [reason, setReason] = useState("");
  const [retry, setRetry] = useState<Command | null>(null);
  const [posting, setPosting] = useState(false);
  const mutation = useRef<AbortController | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const callbacks = useRef({ onBusyChange, onAccessChanged, onAuditChanged });
  useEffect(() => { callbacks.current = { onBusyChange, onAccessChanged, onAuditChanged }; },
    [onBusyChange, onAccessChanged, onAuditChanged]);
  useEffect(() => () => {
    if (mutation.current) {
      mutation.current.abort();
      callbacks.current.onBusyChange(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void request<Workspace>(`${path}?offset=${historyOffset}`, controller.signal).then(value => {
      if (controller.signal.aborted) return;
      if (value.audit_id !== audit.id || value.unit_id !== audit.unit_id ||
        !Number.isSafeInteger(value.audit_version) || !Array.isArray(value.history) ||
        (value.preview && (!validSnapshot(value.preview) || !digest.test(value.preview_digest ?? ""))) ||
        (value.report && !validReport(value.report))) throw new Error("Invalid report scope");
      setWorkspace(value);
    }).catch(cause => {
      if (controller.signal.aborted) return;
      setWorkspace(null);
      if (cause instanceof ReportRequestError && [401, 403, 404].includes(cause.status)) callbacks.current.onAccessChanged(cause.status);
      else setError("The report could not be loaded. Refresh to retry.");
    });
    return () => controller.abort();
  }, [audit.id, audit.unit_id, audit.row_version, historyOffset, path, refresh]);

  useEffect(() => {
    if (!versionId) return;
    const controller = new AbortController();
    void request<Report>(`${path}/versions/${versionId}`, controller.signal).then(value => {
      if (controller.signal.aborted) return;
      if (!validReport(value) || value.id !== versionId) throw new Error("Invalid report version");
      setPrior(value);
    }).catch(cause => {
      if (controller.signal.aborted) return;
      if (cause instanceof ReportRequestError && [401, 403, 404].includes(cause.status)) callbacks.current.onAccessChanged(cause.status);
      else setError("That report version could not be loaded. Select it again to retry.");
    });
    return () => controller.abort();
  }, [path, versionId, versionRetry]);

  function reload() {
    setWorkspace(null);
    setError("");
    setRefresh(value => value + 1);
  }

  async function send(command: Command) {
    if (disabled || mutation.current) return;
    const controller = new AbortController();
    mutation.current = controller;
    setPosting(true);
    setError("");
    setNotice("");
    callbacks.current.onBusyChange(true);
    try {
      const endpoint = command.kind === "submit" ? path : `${path}/versions/${command.reportId}/review`;
      const saved = await request<Outcome>(endpoint, controller.signal, command);
      if (controller.signal.aborted) return;
      const row = saved.audit;
      if (!row || row.id !== audit.id || row.unit_id !== audit.unit_id || row.tenant_id !== audit.tenant_id ||
        !["reporting", "completed", "in_progress"].includes(row.state) ||
        !Number.isSafeInteger(row.row_version) || row.row_version <= command.body.expected_audit_version ||
        !validReport(saved.report) || saved.report.id !== (command.kind === "submit" ? command.body.id : command.reportId) ||
        (command.kind === "submit" && saved.report.snapshot_digest !== command.body.snapshot_digest) ||
        (command.kind === "review" && (saved.report.review?.decision !== command.body.decision ||
          saved.report.review.reason !== command.body.reason))) throw new Error("Unconfirmed report");
      setRetry(null);
      setReason("");
      if (command.kind === "submit") { setConclusion(""); setFollowUp(""); }
      setHistoryOffset(0);
      setVersionId("");
      setPrior(null);
      reload();
      setNotice(command.kind === "submit" ? "Report submitted for independent review." :
        command.body.decision === "approve" ? "Report approved. The audit is closed." : "Report returned to the auditor. This version remains in history.");
      callbacks.current.onAuditChanged(row);
      window.requestAnimationFrame(() => heading.current?.focus());
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof ReportRequestError && [401, 403, 404].includes(cause.status)) {
        setWorkspace(null); setPrior(null); setRetry(null); setConclusion(""); setFollowUp(""); setReason("");
        callbacks.current.onAccessChanged(cause.status);
      } else if (cause instanceof ReportRequestError && cause.status === 409) {
        setRetry(null);
        setWorkspace(null);
        setError("The report, activity results or permissions changed. Refresh to compare before submitting again.");
      } else {
        setRetry(command);
        setError("The outcome could not be confirmed. Retry the same command or check the saved report.");
      }
    } finally {
      if (!controller.signal.aborted) {
        mutation.current = null;
        setPosting(false);
        callbacks.current.onBusyChange(false);
      }
    }
  }

  async function download(displayed: Report) {
    if (disabled || mutation.current || displayed.review?.decision !== "approve") return;
    const controller = new AbortController();
    mutation.current = controller;
    setPosting(true);
    setError("");
    callbacks.current.onBusyChange(true);
    try {
      const report = await request<Report>(`${path}/versions/${displayed.id}`, controller.signal);
      if (controller.signal.aborted) return;
      if (!validReport(report) || report.id !== displayed.id || report.snapshot_digest !== displayed.snapshot_digest ||
        report.review?.decision !== "approve") throw new Error("Unconfirmed approved report");
      downloadReport(audit, unitLabel, report);
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof ReportRequestError && [401, 403, 404].includes(cause.status)) {
        setWorkspace(null); setPrior(null);
        callbacks.current.onAccessChanged(cause.status);
      } else setError("The printable report could not be verified. Try downloading again.");
    } finally {
      if (!controller.signal.aborted) {
        mutation.current = null;
        setPosting(false);
        callbacks.current.onBusyChange(false);
      }
    }
  }

  const current = workspace?.report;
  const displayed = versionId ? prior : current;
  const draft = workspace?.preview;
  const counts = draft ? summary(draft) : null;
  const followUpRequired = !!counts && (counts.skipped > 0 || counts.openFindings > 0);
  return <section className="ncr-read-section audit-report-panel" aria-labelledby="audit-report-title" aria-busy={posting}>
    <h4 id="audit-report-title" tabIndex={-1} ref={heading}>Audit report</h4>
    {error && <p className="error-notice" role="alert">{error}</p>}
    {notice && <p className="success-notice" role="status">{notice}</p>}
    {!workspace && !error && <RecordWorkspaceSkeleton label="Loading audit report" />}
    {error && !retry && <button type="button" className="secondary-action compact-action" disabled={disabled}
      onClick={() => { setVersionId(""); setPrior(null); reload(); }}>Refresh report</button>}
    {retry && <div className="ncr-form-actions">
      <button type="button" className="primary-action compact-action" disabled={disabled} onClick={() => void send(retry)}>Retry same command</button>
      <button type="button" className="secondary-action compact-action" disabled={disabled} onClick={() => {
        setRetry(null); reload();
      }}>Check saved report</button>
    </div>}
    {workspace && !versionId && draft && <>
      <p className="qms-history-caption">Fieldwork preview</p>
      <ExecutionSnapshot value={draft}/>
      {workspace.can_submit && <form className="ncr-editor" aria-label="Submit audit report" onSubmit={event => {
        event.preventDefault();
        if (!workspace.preview_digest || !conclusion.trim() || (followUpRequired && !followUp.trim())) return;
        void send({ kind: "submit", body: { id: crypto.randomUUID(), conclusion: conclusion.trim(), follow_up: followUp.trim(),
          expected_audit_version: workspace.audit_version, snapshot_digest: workspace.preview_digest } });
      }}>
        <fieldset className="ncr-editor-content" disabled={disabled || !!retry}>
          <p className="qms-history-caption">Submitting freezes this evidence for review. Approved conclusions are visible to readers of the audit.</p>
          <label>Conclusion<textarea value={conclusion} onChange={event => setConclusion(event.target.value)} maxLength={4000} rows={4} required /></label>
          <label>{followUpRequired ? "Follow-up required" : "Follow-up (optional)"}<textarea value={followUp}
            onChange={event => setFollowUp(event.target.value)} maxLength={4000} rows={3} required={followUpRequired}/></label>
          <button type="submit" className="primary-action compact-action" disabled={!draft.activities.length || !!counts?.pending}>
            Submit for review
          </button>
        </fieldset>
        {!!counts?.pending && <p className="qms-history-caption">Record a result or explain why the activity was not performed before submitting.</p>}
      </form>}
    </>}
    {versionId && !prior && !error && <RecordWorkspaceSkeleton label="Loading report version" />}
    {displayed && <div className="audit-activity-result">
      <h5>Report v{displayed.report_version} · {status(displayed.review?.decision ?? null)}</h5>
      <p className="qms-history-caption">{displayed.author_name} · {date(displayed.recorded_at)}</p>
      <dl className="ncr-narratives">
        <div><dt>Conclusion</dt><dd className="ia-scope-summary">{displayed.conclusion}</dd></div>
        <div><dt>Follow-up</dt><dd className="ia-scope-summary">{displayed.follow_up || "None recorded."}</dd></div>
        {displayed.review && <div><dt>Independent review</dt><dd className="ia-scope-summary">
          {displayed.review.reviewer_name} · {date(displayed.review.recorded_at)}<br/>{displayed.review.reason}
        </dd></div>}
      </dl>
      <ExecutionSnapshot value={displayed.snapshot}/>
      {displayed.review?.decision === "approve" && <div className="ncr-form-actions">
        <button type="button" className="secondary-action compact-action" disabled={disabled} onClick={() => void download(displayed)}>
          Download printable report
        </button>
      </div>}
      {!versionId && workspace?.can_review && <form className="ncr-editor" aria-label="Review audit report" onSubmit={event => {
        event.preventDefault();
        if (reason.trim()) void send({ kind: "review", reportId: displayed.id,
          body: { expected_audit_version: workspace.audit_version, decision, reason: reason.trim() } });
      }}>
        <fieldset className="ncr-editor-content" disabled={disabled || !!retry}>
          <label>Decision<select value={decision} onChange={event => setDecision(event.target.value === "return" ? "return" : "approve")}>
            <option value="approve">Approve and close audit</option><option value="return">Return for correction</option>
          </select></label>
          <label>Review reason<textarea value={reason} onChange={event => setReason(event.target.value)} rows={3} maxLength={2000} required /></label>
          <button type="submit" className="primary-action compact-action">Record review decision</button>
        </fieldset>
      </form>}
    </div>}
    {!!workspace?.history.length && <details className="ncr-timeline"><summary>Report history</summary>
      <div className="ncr-form-actions">
        {versionId && <button type="button" className="secondary-action compact-action" disabled={disabled}
          onClick={() => { setVersionId(""); setPrior(null); setError(""); }}>Back to current report</button>}
        {workspace.history.map(row => <button type="button" className="secondary-action compact-action" disabled={disabled}
          aria-pressed={versionId === row.id} key={row.id} onClick={() => {
            if (row.id === versionId && !error) return;
            setError(""); setPrior(null); setVersionId(row.id);
            retryVersion(value => value + 1);
          }}>v{row.report_version} · {status(row.decision)}</button>)}
      </div>
      {(historyOffset > 0 || workspace.more_history) && <div className="ncr-form-actions">
        <button type="button" className="secondary-action compact-action" disabled={disabled || historyOffset === 0}
          onClick={() => setHistoryOffset(historyOffset - 10)}>Newer versions</button>
        <button type="button" className="secondary-action compact-action" disabled={disabled || !workspace.more_history}
          onClick={() => setHistoryOffset(historyOffset + 10)}>Older versions</button>
      </div>}
    </details>}
  </section>;
}
