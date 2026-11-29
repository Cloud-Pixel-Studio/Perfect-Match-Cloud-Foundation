"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { Pagination, scoped, size, usePage, type Page } from "./training-workspace-data";
import { RecordWorkspaceSkeleton } from "./record-workspace-skeleton";

const inputs = {
  previous_actions: "Status of actions from previous reviews",
  context_changes: "Changes in internal or external context",
  interested_parties: "Changes in interested-party needs",
  corrective_actions: "Trends in nonconformities and corrective actions",
  measurements: "Trends in monitoring and measurement",
  audit_results: "Audit results and trends",
  customer_feedback: "Customer satisfaction and stakeholder feedback",
  quality_objectives: "Progress against quality objectives",
  process_and_conformity: "Process performance and product or service conformity",
  external_providers: "External provider performance",
  improvement_opportunities: "Opportunities for improvement",
  resource_adequacy: "Adequacy of resources",
  risk_action_effectiveness: "Effectiveness of risk actions",
  opportunity_action_effectiveness: "Effectiveness of opportunity actions",
} as const;
const results = {
  improvements: "Improvement decisions and commitments",
  system_changes: "Changes needed in the quality system",
  resource_needs: "Resource decisions",
} as const;
type Notes = Partial<Record<string, string>>;
type Review = {
  review_id: string; tenant_id: string; unit_id: string; row_version: number;
  status: "draft" | "approved"; title: string; meeting_on: string; next_review_on: string | null;
  attendees: string | null; conclusion: string | null; inputs: Notes; results: Notes;
  actor_name: string; created_at: string; can_approve: boolean;
};
type ReviewPage = Page<Review> & { can_manage: boolean; can_review: boolean };
type Editor = { kind: "create"; id: string } | { kind: "revise" | "approve"; record: Review };
const base = "/management-reviews";

function NotesDetails({ labels, notes }: { labels: Record<string, string>; notes: Notes }) {
  return <dl className="cc-facts">{Object.entries(labels).map(([key, label]) =>
    <div key={key}><dt>{label}</dt><dd className="cc-training-description">{notes[key] ?? "Not recorded"}</dd></div>
  )}</dl>;
}

function ReviewDetails({ review }: { review: Review }) {
  return <>
    <dl className="cc-facts">
      <div><dt>Meeting date</dt><dd>{review.meeting_on}</dd></div>
      <div><dt>Next review</dt><dd>{review.next_review_on ?? "Not scheduled"}</dd></div>
      <div><dt>Attendees</dt><dd className="cc-training-description">{review.attendees ?? "Not recorded"}</dd></div>
      <div><dt>Leadership assessment</dt><dd className="cc-training-description">{review.conclusion ?? "Not recorded"}</dd></div>
    </dl>
    <details><summary>Review inputs · {Object.keys(review.inputs).length} of {Object.keys(inputs).length}</summary>
      <NotesDetails labels={inputs} notes={review.inputs} /></details>
    <details><summary>Management decisions · {Object.keys(review.results).length} of {Object.keys(results).length}</summary>
      <NotesDetails labels={results} notes={review.results} /></details>
  </>;
}

function NoteFields({ labels, notes }: { labels: Record<string, string>; notes?: Notes }) {
  return <div className="cc-form">{Object.entries(labels).map(([key, label]) =>
    <label key={key}>{label}<textarea name={key} maxLength={1200} rows={2} defaultValue={notes?.[key]} /></label>
  )}</div>;
}

export function ManagementReviews({ scope, locked, onEditingChange }: {
  scope: { tenantId: string; unitId: string }; locked: boolean; onEditingChange: (editing: boolean) => void;
}) {
  const { tenantId, unitId } = scope;
  const [open, setOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  const [offset, setOffset] = useState(0);
  const [historyOffset, setHistoryOffset] = useState(0);
  const [selectedId, setSelectedId] = useState("");
  const [showHistory, setShowHistory] = useState(false);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const mutation = useRef<AbortController | null>(null);
  const query = new URLSearchParams({ unit_id: unitId }).toString();
  const current = usePage<Review, ReviewPage>(tenantId, open ? `${base}?${query}&limit=${size}&offset=${offset}` : null, revision);
  const validPage = current?.page && current.page.items.every(item => item.unit_id === unitId) ? current.page : null;
  const records = validPage?.items ?? [];
  const selected = records.find(item => item.review_id === selectedId) ?? records[0];
  const selectedPath = selected && `${base}/${encodeURIComponent(selected.review_id)}`;
  const history = usePage<Review, ReviewPage>(tenantId,
    showHistory && selectedPath ? `${selectedPath}/versions?${query}&limit=${size}&offset=${historyOffset}` : null, revision);
  const historyPage = history?.page?.items.every(item => item.unit_id === unitId && item.review_id === selected?.review_id)
    ? history.page : null;
  const busy = saving || locked;

  useEffect(() => () => { mutation.current?.abort(); onEditingChange(false); }, [onEditingChange]);
  function edit(value: Editor | null) {
    setEditor(value); onEditingChange(value !== null); setNotice(""); setError("");
  }

  async function save(path: string, body: object, reviewId: string, message: string) {
    if (mutation.current) return;
    const controller = new AbortController();
    mutation.current = controller;
    setSaving(true); setError(""); setNotice("");
    try {
      const cookie = document.cookie.split("; ").find(part => part.startsWith("pm_csrf="))?.slice(8) ?? "";
      const saved = await scoped<Review>(`${path}?${query}`, tenantId, controller.signal, {
        method: "POST", headers: { "Content-Type": "application/json", "X-CSRF-Token": decodeURIComponent(cookie) },
        body: JSON.stringify(body),
      });
      if (saved.unit_id !== unitId || saved.tenant_id !== tenantId || saved.review_id !== reviewId) throw new Error("Unexpected review");
      if (controller.signal.aborted) return;
      setSelectedId(reviewId);
      if (path === base) setOffset(0);
      setHistoryOffset(0); edit(null); setNotice(message);
      setRevision(value => value + 1);
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause === 401 || cause === 403 || cause === 409) {
        edit(null);
        setRevision(value => value + 1);
        setError("The minutes or your access changed. Check the refreshed record before trying again.");
      } else {
        setError(cause === 422 ? "Check the dates and the required review information." : "The change could not be confirmed. Check the minutes before trying again.");
      }
    } finally {
      if (mutation.current === controller) mutation.current = null;
      if (!controller.signal.aborted) setSaving(false);
    }
  }

  function submitDraft(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editor || editor.kind === "approve") return;
    const data = new FormData(event.currentTarget);
    const read = (key: string) => String(data.get(key) ?? "").trim();
    const notes = (labels: Record<string, string>) => Object.fromEntries(
      Object.keys(labels).map(key => [key, read(key)]).filter(([, value]) => value)
    );
    const body = {
      title: read("title"), meeting_on: read("meeting_on"), next_review_on: read("next_review_on") || null,
      attendees: read("attendees") || null, conclusion: read("conclusion") || null,
      inputs: notes(inputs), results: notes(results),
    };
    if (editor.kind === "create") {
      void save(base, { ...body, review_id: editor.id }, editor.id, "Review draft saved.");
    } else {
      const record = editor.record;
      void save(`${base}/${encodeURIComponent(record.review_id)}/versions`,
        { ...body, expected_version: record.row_version }, record.review_id, "Draft version saved.");
    }
  }

  const original = editor?.kind === "revise" ? editor.record : null;
  return <section className="cc-card cc-form" aria-labelledby="management-reviews-heading">
    <header><h3 id="management-reviews-heading">Management reviews</h3><p>Prepare minutes, record leadership decisions and retain the approved record for this unit.</p></header>
    <button type="button" className="cc-secondary" aria-expanded={open} disabled={!!editor}
      onClick={() => setOpen(value => !value)}>{open ? "Hide management reviews" : "Open management reviews"}</button>
    {open && <>
      {notice && <p role="status" className="cc-notice">{notice}</p>}
      {error && <p role="alert">{error}</p>}
      {!current && <RecordWorkspaceSkeleton label="Loading management reviews" />}
      {current && !validPage && <div className="cc-actions"><p role="alert">Management reviews could not be verified for this unit.</p>
        <button type="button" className="cc-secondary" onClick={() => setRevision(value => value + 1)}>Retry</button></div>}
      {validPage && <>
        {validPage.can_manage && <button type="button" className="cc-primary" disabled={busy || !!editor}
          onClick={() => edit({ kind: "create", id: crypto.randomUUID() })}>New review draft</button>}
        {editor && editor.kind !== "approve" && <form className="cc-card cc-form" aria-label="Management review minutes" onSubmit={submitDraft}>
          <h4>{original ? "Revise draft minutes" : "New management review"}</h4>
          <fieldset className="cc-form" disabled={saving}>
            <legend>Meeting and leadership assessment</legend>
            <div className="cc-form-grid">
              <label>Review title<input name="title" maxLength={160} required defaultValue={original?.title} /></label>
              <label>Meeting date<input name="meeting_on" type="date" required defaultValue={original?.meeting_on} /></label>
              <label>Next review date<input name="next_review_on" type="date" defaultValue={original?.next_review_on ?? ""} /></label>
            </div>
            <label>Attendees<textarea name="attendees" maxLength={1200} rows={2} defaultValue={original?.attendees ?? ""} /></label>
            <label>Leadership assessment<textarea name="conclusion" maxLength={1200} rows={2} defaultValue={original?.conclusion ?? ""}
              aria-describedby="management-assessment-help" /></label>
            <p id="management-assessment-help">Document suitability, adequacy, effectiveness and alignment with the organization’s direction.</p>
            <details><summary>Review inputs</summary><NoteFields labels={inputs} notes={original?.inputs} /></details>
            <details><summary>Management decisions</summary>
              <p>Describe each decision. For follow-up, include the responsible person and due date.</p>
              <NoteFields labels={results} notes={original?.results} /></details>
          </fieldset>
          <p>Drafts may be incomplete. Before approval, document every topic and explain any topic that does not apply.</p>
          <div className="cc-actions"><button type="submit" className="cc-primary" disabled={saving}>Save draft</button>
            <button type="button" className="cc-secondary" disabled={saving} onClick={() => edit(null)}>Cancel</button></div>
        </form>}
        <div className="cc-split cc-employee-workspace-grid">
          <section className="cc-card cc-form" aria-label="Browse management reviews">
            <h4>Reviews in this unit</h4>
            {!records.length && <p>No management reviews recorded.</p>}
            <ul className="cc-person-list">{records.map(record => <li key={record.review_id}>
              <button type="button" className="cc-pick" aria-pressed={selected?.review_id === record.review_id} disabled={busy || !!editor}
                onClick={() => { setSelectedId(record.review_id); setShowHistory(false); setHistoryOffset(0); }}>
                <span><strong>{record.title}</strong><small>{record.meeting_on} · {record.status === "approved" ? "Approved" : "Draft"}</small></span>
              </button></li>)}</ul>
            <Pagination offset={offset} hasMore={validPage.has_more} pending={busy || !!editor}
              onChange={value => { setOffset(value); setShowHistory(false); setHistoryOffset(0); }} />
          </section>
          {selected && <section className="cc-card cc-form" aria-label="Selected management review">
            <h4>{selected.title}</h4>
            <p>{selected.status === "approved" ? "Approved" : "Draft saved"} by {selected.actor_name} · Version {selected.row_version} · <time dateTime={selected.created_at}>{new Date(selected.created_at).toLocaleString()}</time></p>
            <ReviewDetails review={selected} />
            {selected.status === "draft" && <p>Approval requires a completed meeting, all topics and decisions, a next review date and an authorized reviewer who did not edit the draft.</p>}
            <div className="cc-actions">
              {validPage.can_manage && selected.status === "draft" && <button type="button" className="cc-secondary" disabled={busy || !!editor}
                onClick={() => edit({ kind: "revise", record: selected })}>Revise draft</button>}
              {validPage.can_review && selected.can_approve && <button type="button" className="cc-primary" disabled={busy || !!editor}
                onClick={() => edit({ kind: "approve", record: selected })}>Approve minutes</button>}
              <button type="button" className="cc-secondary" aria-expanded={showHistory} onClick={() => setShowHistory(value => !value)}>Review history</button>
            </div>
            {editor?.kind === "approve" && <div className="cc-card cc-form" role="group" aria-label="Confirm approval">
              <p>Approve version {editor.record.row_version} as the official minutes? The approved record remains in history.</p>
              <div className="cc-actions"><button className="cc-primary" type="button" disabled={saving} onClick={() =>
                void save(`${base}/${encodeURIComponent(editor.record.review_id)}/approve`, { expected_version: editor.record.row_version },
                  editor.record.review_id, "Minutes approved.")}>Confirm approval</button>
                <button className="cc-secondary" type="button" disabled={saving} onClick={() => edit(null)}>Cancel</button></div>
            </div>}
            {showHistory && <section className="cc-form" aria-label="Management review version history">
              <h5>Version history</h5>
              {!history && <RecordWorkspaceSkeleton label="Loading review history" />}
              {history && !historyPage && <p role="alert">Review history could not be verified.</p>}
              {historyPage?.items.map(item => <details key={item.row_version}>
                <summary>Version {item.row_version} · {item.status === "approved" ? "Approved" : "Draft"} · {item.actor_name} · {item.created_at.slice(0, 10)}</summary>
                <p>{item.title}</p><ReviewDetails review={item} /></details>)}
              <Pagination offset={historyOffset} hasMore={historyPage?.has_more} pending={saving} onChange={setHistoryOffset} />
            </section>}
          </section>}
        </div>
      </>}
    </>}
  </section>;
}
