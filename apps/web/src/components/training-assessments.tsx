"use client";

import { useEffect, useLayoutEffect, useState, useRef, type FormEvent } from "react";
import { EvidenceLink, Pagination, scoped, size, usePage, type Evidence, type EvidenceReference, type Page, type Scoped } from "./training-workspace-data";
import { RecordWorkspaceSkeleton } from "./record-workspace-skeleton";

const methods = { practical: "Practical demonstration", knowledge: "Knowledge check", observation: "Observation", other: "Other" };
type Outcome = "competent" | "not_yet_competent";
const outcomes: Record<Outcome, string> = { competent: "Competent", not_yet_competent: "Not yet competent" };
type Assessment = Scoped & EvidenceReference & {
  assignment_id: string; method: keyof typeof methods; outcome: Outcome; findings: string;
  assessed_on: string; valid_until: string | null; assessor_name: string;
};
type History = Page<Assessment> & { can_record: boolean; current_version: number | null };
const today = () => new Date().toISOString().slice(0, 10);

export function TrainingAssessments({ tenantId, assignmentId, completedOn, employee, course, onDraftChange }: {
  tenantId: string; assignmentId: string; completedOn: string; employee: string; course: string; onDraftChange: (active: boolean) => void;
}) {
  const [offset, setOffset] = useState(0);
  const [revision, setRevision] = useState(0);
  const [draftVersion, setDraftVersion] = useState<number | null>(null);
  const [outcome, setOutcome] = useState<Outcome>("competent");
  const [lookup, setLookup] = useState({ search: "", offset: 0 });
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const mutation = useRef<AbortController | null>(null);
  const base = `/training/${tenantId}/assignments/${assignmentId}/assessments`;
  const history = usePage<Assessment, History>(tenantId, `${base}?offset=${offset}&limit=${size}`, revision);
  const lookupParams = new URLSearchParams({ search: lookup.search, offset: String(lookup.offset), limit: String(size) });
  const findingEvidence = draftVersion !== null && history?.page?.can_record;
  const evidence = usePage<Evidence>(tenantId, findingEvidence ? `${base}/evidence?${lookupParams}` : null, revision);
  const version = history?.page?.current_version;
  const stale = typeof version === "number" && draftVersion !== null && draftVersion !== version;

  useEffect(() => () => { mutation.current?.abort(); onDraftChange(false); }, [onDraftChange]);
  useLayoutEffect(() => onDraftChange(draftVersion !== null || saving), [draftVersion, saving, onDraftChange]);

  function refresh() {
    setRevision(value => value + 1);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (mutation.current || draftVersion === null || stale) return;
    const data = new FormData(event.currentTarget);
    const choice = evidence?.page?.items.find(item => item.id === data.get("evidence"));
    if (!choice) {
      setError("Choose a released evidence document.");
      return;
    }
    const controller = new AbortController();
    mutation.current = controller;
    setSaving(true);
    setNotice("");
    setError("");
    try {
      const cookie = document.cookie.split("; ").find(part => part.startsWith("pm_csrf="))?.slice(8) ?? "";
      const row = await scoped<Assessment>(base, tenantId, controller.signal, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": decodeURIComponent(cookie) },
        body: JSON.stringify({
          expected_version: draftVersion, outcome, method: data.get("method"),
          assessed_on: data.get("assessed_on"), valid_until: data.get("valid_until") || null,
          findings: String(data.get("findings")).trim(), document_id: choice.document_id, revision_id: choice.id,
        }),
      });
      if (row.tenant_id !== tenantId || row.assignment_id !== assignmentId) throw new Error("Unexpected assessment");
      if (controller.signal.aborted) return;
      setDraftVersion(null);
      setNotice("Assessment recorded.");
      setOffset(0);
      refresh();
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause === 409 || cause === 401 || cause === 403) {
        setError("The assignment, evidence or access changed. Review the refreshed records before trying again.");
        refresh();
      } else {
        setError(cause === 422 ? "Check the assessment dates and findings." : "The assessment could not be confirmed.");
      }
    } finally {
      if (mutation.current === controller) mutation.current = null;
      if (!controller.signal.aborted) setSaving(false);
    }
  }

  return <section className="cc-card cc-form" aria-labelledby="training-competence-heading">
    <header><h4 id="training-competence-heading">Competence assessment</h4><p>{employee} · {course}</p></header>
    {notice && <p className="cc-notice" role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
    {!history && <RecordWorkspaceSkeleton label="Loading competence assessments" />}
    {history?.error && <div className="cc-form"><p role="alert">Competence history could not be loaded.</p>
      <button className="cc-secondary" type="button" onClick={refresh}>Retry assessments</button>
    </div>}
    {history?.page && !history.page.items.length && <p>No assessments available in your scope.</p>}
    {history?.page && !history.page.can_record && <p>
      Recording requires an active employee and permission to read documents in their unit.
    </p>}
    {draftVersion !== null && history && !history.page?.can_record && <button className="cc-secondary" type="button"
      disabled={saving} onClick={() => { setDraftVersion(null); setError(""); }}>Discard draft</button>}
    {history?.page?.can_record && typeof version === "number" && draftVersion === null &&
      <button type="button" className="cc-primary" onClick={() => {
        setOutcome("competent"); setDraftVersion(version); setNotice(""); setError(""); setLookup({ search: "", offset: 0 });
      }}>Record assessment</button>}
    {draftVersion !== null && (history?.page?.can_record || !history) && <section className="cc-form" aria-labelledby="new-assessment-heading">
      <h5 id="new-assessment-heading">New assessment</h5>
      {stale && <div className="cc-form"><p role="status">Another assessment was recorded. Review the history below.</p>
        <button className="cc-secondary" type="button" onClick={() => setDraftVersion(version ?? null)}>Continue with latest history</button>
      </div>}
      <form className="cc-form" aria-label="Find evidence for assessment" onSubmit={event => {
        event.preventDefault();
        setLookup({ search: String(new FormData(event.currentTarget).get("evidence_search")).trim(), offset: 0 });
      }}>
        <label>Find released evidence<input name="evidence_search" type="search" maxLength={120} disabled={saving} /></label>
        <button type="submit" className="cc-secondary" disabled={saving}>Search evidence</button>
      </form>
      {!evidence && <p role="status">Loading released PDFs…</p>}
      {evidence?.error && <button className="cc-secondary" type="button" onClick={refresh}>Retry evidence</button>}
      {evidence?.page && !evidence.page.items.length && <p>No released PDFs match this search. Evidence must be released in the employee’s unit.</p>}
      <Pagination offset={lookup.offset} hasMore={evidence?.page?.has_more} pending={saving}
        onChange={next => setLookup(value => ({ ...value, offset: next }))} />
      <form className="cc-form" aria-label="Competence assessment form" onSubmit={save}>
        <label>Evidence revision<select name="evidence" required key={evidence?.key} disabled={saving || !evidence?.page?.items.length} defaultValue="">
          <option value="" disabled>Choose a released PDF</option>
          {evidence?.page?.items.map(item => <option key={item.id} value={item.id}>{item.code} · {item.title} · Rev. {item.revision}</option>)}
        </select></label>
        <div className="cc-form-grid">
          <label>Method<select name="method" required defaultValue="" disabled={saving}>
            <option value="" disabled>Choose a method</option>
            {Object.entries(methods).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select></label>
          <label>Outcome<select name="outcome" value={outcome} onChange={event => setOutcome(event.target.value as Outcome)} disabled={saving}>
            {Object.entries(outcomes).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select></label>
          <label>Assessment date<input name="assessed_on" type="date" required defaultValue={today()} min={completedOn} max={today()} disabled={saving} /></label>
          {outcome === "competent" && <label>Valid until <span>(optional)</span><input name="valid_until" type="date" min={completedOn} disabled={saving} /></label>}
        </div>
        <label>Findings<textarea name="findings" required maxLength={1500} rows={3} disabled={saving} /></label>
        <div className="cc-actions">
          <button type="submit" className="cc-primary" disabled={saving || stale || !history?.page?.can_record || !evidence?.page?.items.length}>Save assessment</button>
          <button type="button" className="cc-secondary" disabled={saving} onClick={() => { setDraftVersion(null); setError(""); }}>Discard draft</button>
        </div>
      </form>
    </section>}
    {!!history?.page?.items.length && <ol className="cc-training-list" aria-label="Saved assessments">
      {history.page.items.map(row => <li key={row.id}>
        <div className="cc-form">
          <strong>{outcomes[row.outcome]}</strong>
          <small>{methods[row.method]} · {row.assessed_on} · {row.assessor_name}</small>
          {row.valid_until && <small>Valid until {row.valid_until}</small>}
          <p className="cc-training-description">{row.findings}</p>
          <EvidenceLink evidence={row} />
        </div>
      </li>)}
    </ol>}
    <Pagination offset={offset} hasMore={history?.page?.has_more} pending={saving}
      onChange={setOffset} />
  </section>;
}
