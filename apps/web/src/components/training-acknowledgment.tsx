"use client";

import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { EvidenceLink, Pagination, scoped, size, usePage, type Evidence, type EvidenceReference, type Scoped } from "./training-workspace-data";
import { RecordWorkspaceSkeleton } from "./record-workspace-skeleton";

type Receipt = Scoped & {
  assignment_id: string; acknowledged_on: string; recorded_by_name: string; evidence: EvidenceReference | null;
};
type State = { tenant_id: string; assignment_id: string; can_record: boolean; receipt: Receipt | null };
type Loaded = { revision: number; data?: State; failed?: boolean };
const today = () => new Date().toISOString().slice(0, 10);

export function TrainingAcknowledgment({ tenantId, assignmentId, assignedOn, employee, course, onDraftChange }: {
  tenantId: string; assignmentId: string; assignedOn: string; employee: string; course: string; onDraftChange: (active: boolean) => void;
}) {
  const [revision, setRevision] = useState(0);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [editing, setEditing] = useState(false);
  const [lookup, setLookup] = useState({ search: "", offset: 0 });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const mutation = useRef<AbortController | null>(null);
  const path = `/training/${tenantId}/assignments/${assignmentId}/acknowledgment`;
  const current = loaded?.revision === revision ? loaded : null;
  const state = current?.data;
  const params = new URLSearchParams({ search: lookup.search, offset: String(lookup.offset), limit: String(size) });
  const options = usePage<Evidence>(tenantId, editing && state?.can_record ? `${path}/evidence?${params}` : null, revision);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const data = await scoped<State>(path, tenantId, controller.signal);
        if (data.tenant_id !== tenantId || data.assignment_id !== assignmentId
          || (data.receipt && (data.receipt.tenant_id !== tenantId || data.receipt.assignment_id !== assignmentId))) {
          throw new Error("Unexpected acknowledgment");
        }
        if (!controller.signal.aborted) setLoaded({ revision, data });
      } catch {
        if (!controller.signal.aborted) setLoaded({ revision, failed: true });
      }
    }
    void load();
    return () => controller.abort();
  }, [assignmentId, path, revision, tenantId]);

  useEffect(() => () => { mutation.current?.abort(); onDraftChange(false); }, [onDraftChange]);
  useLayoutEffect(() => onDraftChange(editing || saving), [editing, saving, onDraftChange]);

  function refresh() {
    setRevision(value => value + 1);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (mutation.current || !state?.can_record) return;
    const fields = new FormData(event.currentTarget);
    const item = options?.page?.items.find(row => row.id === fields.get("evidence"));
    if (!item) {
      setError("Choose the released PDF that supports the acknowledgment.");
      return;
    }
    const controller = new AbortController();
    mutation.current = controller;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const cookie = document.cookie.split("; ").find(part => part.startsWith("pm_csrf="))?.slice(8) ?? "";
      const row = await scoped<Receipt>(path, tenantId, controller.signal, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": decodeURIComponent(cookie) },
        body: JSON.stringify({
          acknowledged_on: fields.get("acknowledged_on"), document_id: item.document_id, revision_id: item.id,
        }),
      });
      if (row.tenant_id !== tenantId || row.assignment_id !== assignmentId) throw new Error("Unexpected acknowledgment");
      if (controller.signal.aborted) return;
      setEditing(false);
      setNotice("Acknowledgment recorded.");
      refresh();
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause === 409 || cause === 401 || cause === 403) {
        setError("The assignment, evidence or access changed. Review the refreshed record.");
        refresh();
      } else {
        setError(cause === 422 ? "Check the acknowledgment date." : "The acknowledgment could not be confirmed.");
      }
    } finally {
      if (mutation.current === controller) mutation.current = null;
      if (!controller.signal.aborted) setSaving(false);
    }
  }

  return <section className="cc-card cc-form" aria-labelledby="training-acknowledgment-heading">
    <header><h4 id="training-acknowledgment-heading">Assignment acknowledgment</h4><p>{employee} · {course}</p></header>
    {notice && <p className="cc-notice" role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
    {!current && <RecordWorkspaceSkeleton label="Loading acknowledgment" />}
    {current?.failed && <div className="cc-form">
      <p role="alert">The acknowledgment could not be loaded.</p>
      <button type="button" className="cc-secondary" onClick={refresh}>Retry acknowledgment</button>
    </div>}
    {state?.receipt && <div className="cc-form">
      <strong>Received {state.receipt.acknowledged_on}</strong>
      <p>Recorded by {state.receipt.recorded_by_name}</p>
      {state.receipt.evidence ? <EvidenceLink evidence={state.receipt.evidence} />
        : <p>Reading the PDF requires document access in the unit where it was recorded.</p>}
    </div>}
    {state && !state.receipt && <p>No acknowledgment recorded.</p>}
    {state && !state.receipt && !state.can_record && <p>Recording requires an active employee, an eligible assignment and document access in the employee’s unit.</p>}
    {editing && current && !state?.can_record && <button className="cc-secondary" type="button" disabled={saving}
      onClick={() => { setEditing(false); setError(""); }}>Discard draft</button>}
    {state?.can_record && !editing && <button type="button" className="cc-primary" onClick={() => {
      setEditing(true); setLookup({ search: "", offset: 0 }); setError("");
    }}>Record acknowledgment</button>}
    {editing && (state?.can_record || !current) && <>
      <form className="cc-form" aria-label="Find acknowledgment evidence" onSubmit={event => {
        event.preventDefault();
        setLookup({ search: String(new FormData(event.currentTarget).get("search")).trim(), offset: 0 });
      }}>
        <label>Find released evidence<input name="search" type="search" maxLength={120} disabled={saving} /></label>
        <button type="submit" className="cc-secondary" disabled={saving}>Search evidence</button>
      </form>
      {!options && <p role="status">Loading released PDFs…</p>}
      {options?.error && <button type="button" className="cc-secondary" onClick={refresh}>Retry evidence</button>}
      {options?.page && !options.page.items.length && <p>No released PDFs match this search.</p>}
      <Pagination offset={lookup.offset} hasMore={options?.page?.has_more} pending={saving}
        onChange={offset => setLookup(value => ({ ...value, offset }))} />
      <form className="cc-form" aria-label="Acknowledgment form" onSubmit={save}>
        <p>Select a released PDF documenting the employee’s acknowledgment.</p>
        <label>Evidence revision<select name="evidence" required key={options?.key} defaultValue=""
          disabled={saving || !options?.page?.items.length}>
          <option value="" disabled>Choose a released PDF</option>
          {options?.page?.items.map(row => <option key={row.id} value={row.id}>{row.code} · {row.title} · Rev. {row.revision}</option>)}
        </select></label>
        <label>Date received<input name="acknowledged_on" type="date" required min={assignedOn}
          max={today()} defaultValue={today()} disabled={saving} /></label>
        <div className="cc-actions">
          <button type="submit" className="cc-primary" disabled={saving || !state?.can_record || !options?.page?.items.length}>Save acknowledgment</button>
          <button type="button" className="cc-secondary" disabled={saving} onClick={() => { setEditing(false); setError(""); }}>Cancel</button>
        </div>
      </form>
    </>}
  </section>;
}
