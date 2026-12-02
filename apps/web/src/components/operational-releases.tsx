"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { Pagination, scoped, size, usePage, type Page } from "./training-workspace-data";
import { RecordWorkspaceSkeleton } from "./record-workspace-skeleton";

const results = { pending: "Pending", passed: "Passed", failed: "Failed" };
const statuses = { draft: "Draft", authorized: "Authorized", cancelled: "Cancelled" };
type Check = { stage: string; criterion: string; result: keyof typeof results; evidence: string | null };
type Release = {
  tenant_id: string; unit_id: string; requirement_id: string; release_id: string;
  source_version: number; row_version: number; status: keyof typeof statuses;
  delivery_reference: string; delivery_scope: string; checks: Check[];
  actor_name: string; created_at: string; decision_note: string | null;
};
type Current = Release & { can_authorize: boolean };
type ReleasePage = Page<Current> & { can_manage: boolean; approved_version: number | null; approved_source_communicated: boolean };
type Editor =
  | { kind: "create"; id: string; source: number }
  | { kind: "revise" | "authorize" | "cancel"; record: Current };
type EditableCheck = Check & { key: string };
const emptyCheck = (): EditableCheck => ({ key: crypto.randomUUID(), stage: "", criterion: "", result: "pending", evidence: null });

function CheckSummary({ record }: { record: Release }) {
  return <>
    <dl className="cc-facts">
      <div><dt>Customer requirement</dt><dd>Approved version {record.source_version}</dd></div>
      <div><dt>Delivery scope</dt><dd className="cc-training-description">{record.delivery_scope}</dd></div>
      <div><dt>Verification</dt><dd>{record.checks.filter(check => check.result === "passed").length} of {record.checks.length} checks passed</dd></div>
      {record.decision_note && <div><dt>Decision note</dt><dd className="cc-training-description">{record.decision_note}</dd></div>}
    </dl>
    <details><summary>Acceptance checks</summary><ol className="cc-training-list">
      {record.checks.map((check, index) => <li key={index}><div>
        <strong>{check.stage} · {results[check.result]}</strong>
        <small className="cc-training-description">{check.criterion}</small>
        {check.evidence && <small className="cc-training-description">Evidence · {check.evidence}</small>}
      </div></li>)}
    </ol></details>
  </>;
}

export function OperationalReleases({ tenantId, unitId, requirementId, locked, onEditingChange }: {
  tenantId: string; unitId: string; requirementId: string; locked: boolean;
  onEditingChange: (editing: boolean) => void;
}) {
  const [offset, setOffset] = useState(0);
  const [versionOffset, setVersionOffset] = useState(0);
  const [selectedId, setSelectedId] = useState("");
  const [showHistory, setShowHistory] = useState(false);
  const [revision, setRevision] = useState(0);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [checks, setChecks] = useState<EditableCheck[]>([]);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const mutation = useRef<AbortController | null>(null);
  const query = new URLSearchParams({ unit_id: unitId }).toString();
  const base = `/customer-requirements/${encodeURIComponent(requirementId)}/releases`;
  const current = usePage<Current, ReleasePage>(tenantId, `${base}?${query}&limit=${size}&offset=${offset}`, revision);
  const scopeMatches = (row: Release) => row.unit_id === unitId && row.requirement_id === requirementId;
  const verified = current?.page && current.page.items.every(scopeMatches) ? current.page : null;
  const records = verified?.items ?? [];
  const selected = records.find(row => row.release_id === selectedId) ?? records[0];
  const historyPath = selected && `${base}/${encodeURIComponent(selected.release_id)}/versions`;
  const history = usePage<Release>(tenantId, showHistory && historyPath
    ? `${historyPath}?${query}&limit=${size}&offset=${versionOffset}` : null, revision);
  const historyPage = history?.page?.items.every(row => scopeMatches(row) && row.release_id === selected?.release_id) ? history.page : null;
  const busy = locked || !!editor;

  useEffect(() => () => { mutation.current?.abort(); onEditingChange(false); }, [onEditingChange]);
  function edit(value: Editor | null) {
    setEditor(value); onEditingChange(value !== null); setNotice(""); setError("");
    setChecks(value?.kind === "create" ? [emptyCheck()] : value?.kind === "revise"
      ? value.record.checks.map(check => ({ ...check, key: crypto.randomUUID() })) : []);
  }

  function updateCheck(key: string, fields: Partial<Check>) {
    setChecks(rows => rows.map(row => row.key === key ? { ...row, ...fields } : row));
  }

  async function save(path: string, body: object, id: string, message: string) {
    if (mutation.current) return;
    const controller = new AbortController();
    mutation.current = controller;
    setSaving(true); setError(""); setNotice("");
    try {
      const cookie = document.cookie.split("; ").find(part => part.startsWith("pm_csrf="))?.slice(8) ?? "";
      const saved = await scoped<Release>(`${path}?${query}`, tenantId, controller.signal, {
        method: "POST", headers: { "Content-Type": "application/json", "X-CSRF-Token": decodeURIComponent(cookie) },
        body: JSON.stringify(body),
      });
      if (controller.signal.aborted) return;
      if (saved.tenant_id !== tenantId || !scopeMatches(saved) || saved.release_id !== id) throw new Error("Unexpected release");
      setSelectedId(id); setOffset(0); setVersionOffset(0); edit(null); setNotice(message);
      setRevision(value => value + 1);
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause === 401 || cause === 403 || cause === 409) {
        edit(null); setRevision(value => value + 1);
        setError("The approved requirement, your access or the release conditions changed. Check the refreshed record.");
      } else {
        setError(cause === 422 ? "Check the fields and verification evidence." : "The change could not be confirmed. Check the register before trying again.");
      }
    } finally {
      if (mutation.current === controller) mutation.current = null;
      if (!controller.signal.aborted) setSaving(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editor) return;
    const form = new FormData(event.currentTarget);
    const read = (key: string) => String(form.get(key) ?? "").trim();
    if (editor.kind === "authorize" || editor.kind === "cancel") {
      const { release_id, row_version } = editor.record;
      const authorize = editor.kind === "authorize";
      void save(`${base}/${encodeURIComponent(release_id)}/decision`, {
        expected_version: row_version, decision: authorize ? "authorized" : "cancelled", decision_note: read("decision_note"),
      }, release_id, authorize ? "Delivery release authorized." : "Release draft cancelled.");
      return;
    }
    const plan = {
      delivery_reference: read("delivery_reference"), delivery_scope: read("delivery_scope"),
      checks: checks.map(check => ({
        stage: check.stage.trim(), criterion: check.criterion.trim(), result: check.result, evidence: check.evidence?.trim() || null,
      })),
    };
    if (editor.kind === "create") {
      void save(base, { ...plan, release_id: editor.id, source_version: editor.source }, editor.id, "Release draft saved.");
    } else {
      const { release_id, row_version } = editor.record;
      void save(`${base}/${encodeURIComponent(release_id)}/versions`, { ...plan, expected_version: row_version }, release_id, "Release version saved.");
    }
  }

  const original = editor?.kind === "revise" ? editor.record : null;
  const planning = editor?.kind === "create" || editor?.kind === "revise";
  const source = verified?.approved_version ?? null;
  return <section className="cc-card cc-form" aria-labelledby="operational-releases-heading">
    <header><h4 id="operational-releases-heading" tabIndex={-1}>Delivery releases</h4>
      <p>Record the acceptance checks and obtain independent authorization for a specific delivery.</p></header>
    {notice && <p role="status" className="cc-notice">{notice}</p>}
    {error && <p role="alert">{error}</p>}
    {!current && <RecordWorkspaceSkeleton label="Loading delivery releases" />}
    {current && !verified && <div className="cc-actions"><p role="alert">Delivery releases could not be verified for this unit.</p>
      <button type="button" className="cc-secondary" disabled={locked} onClick={() => setRevision(value => value + 1)}>Retry</button></div>}
    {verified && <>
      {source === null && <p>Approve a customer requirement before preparing a release.</p>}
      {source !== null && !verified.approved_source_communicated && <p role="status">Record the communication of approved requirement version {source} before authorizing a delivery.</p>}
      {source !== null && verified.can_manage && <div className="cc-actions"><button type="button" className="cc-primary" disabled={busy}
        onClick={() => edit({ kind: "create", id: crypto.randomUUID(), source })}>New delivery release</button></div>}
      {editor && <form className="cc-form" aria-label={planning ? "Delivery release draft" : "Delivery release decision"} onSubmit={submit}>
        <fieldset className="cc-form" disabled={saving}>
          <legend>{planning ? "Prepare release checks" : editor.kind === "authorize" ? "Authorize this delivery" : "Cancel this release draft"}</legend>
          {planning ? <>
            <p>Source · Approved requirement version {editor.kind === "create" ? editor.source : original?.source_version}</p>
            <label>Delivery reference<input name="delivery_reference" maxLength={160} required defaultValue={original?.delivery_reference} /></label>
            <label>Delivery scope<textarea name="delivery_scope" maxLength={1200} rows={2} required defaultValue={original?.delivery_scope} /></label>
            {checks.map((check, index) => <fieldset className="cc-card cc-form" key={check.key}>
              <legend>Check {index + 1}</legend>
              <label>Verification stage<input value={check.stage} required maxLength={160} onChange={event => updateCheck(check.key, { stage: event.target.value })} /></label>
              <label>Acceptance criterion<textarea value={check.criterion} required maxLength={500} rows={2}
                onChange={event => updateCheck(check.key, { criterion: event.target.value })} /></label>
              <label>Result<select value={check.result} onChange={event => updateCheck(check.key, { result: event.target.value as Check["result"] })}>
                {Object.entries(results).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select></label>
              <label>Evidence reference<textarea value={check.evidence ?? ""} required={check.result !== "pending"} maxLength={500} rows={2}
                onChange={event => updateCheck(check.key, { evidence: event.target.value })} /></label>
              {checks.length > 1 && <button type="button" className="cc-secondary" onClick={() => setChecks(rows => rows.filter(row => row.key !== check.key))}>Remove check {index + 1}</button>}
            </fieldset>)}
            <button type="button" className="cc-secondary" disabled={checks.length >= 20} onClick={() => setChecks(rows => [...rows, emptyCheck()])}>Add acceptance check</button>
          </> : <>
            <p>Record the decision for release version {editor.record.row_version}.</p>
            <label>Decision note<textarea name="decision_note" maxLength={1200} rows={3} required /></label>
          </>}
        </fieldset>
        <div className="cc-actions"><button type="submit" className="cc-primary" disabled={saving}>
          {planning ? "Save release draft" : editor.kind === "authorize" ? "Confirm authorization" : "Confirm cancellation"}
        </button><button type="button" className="cc-secondary" disabled={saving} onClick={() => edit(null)}>Back</button></div>
      </form>}
      <section className="cc-form" aria-label="Browse delivery releases">
        {!records.length && <p>No delivery releases recorded for this requirement.</p>}
        <ul className="cc-person-list">{records.map(record => <li key={record.release_id}>
          <button className="cc-pick" type="button" aria-pressed={selected?.release_id === record.release_id} disabled={busy}
            onClick={() => { setSelectedId(record.release_id); setVersionOffset(0); setShowHistory(false); }}>
            <span><strong>{record.delivery_reference}</strong><small>{statuses[record.status]} · Release version {record.row_version}</small></span>
          </button>
        </li>)}</ul>
        <Pagination offset={offset} hasMore={verified.has_more} pending={busy}
          onChange={value => { setOffset(value); setVersionOffset(0); setShowHistory(false); }} />
      </section>
      {selected && <section className="cc-form" aria-label="Selected delivery release">
        <h5>{selected.delivery_reference}</h5>
        <p>{statuses[selected.status]} · {selected.actor_name} · <time dateTime={selected.created_at}>{new Date(selected.created_at).toLocaleString()}</time></p>
        <CheckSummary record={selected} />
        {selected.status === "draft" && selected.source_version !== source &&
          <p>The requirement has a newer approval. Cancel this draft and prepare a release against the new version.</p>}
        {selected.status === "draft" && selected.checks.some(check => check.result !== "passed") &&
          <p>Every acceptance check must pass before authorization.</p>}
        <div className="cc-actions">
          {verified.can_manage && selected.status === "draft" && selected.source_version === source &&
            <button type="button" className="cc-secondary" disabled={busy} onClick={() => edit({ kind: "revise", record: selected })}>Revise release draft</button>}
          {verified.can_manage && selected.status === "draft" &&
            <button type="button" className="cc-secondary" disabled={busy} onClick={() => edit({ kind: "cancel", record: selected })}>Cancel release draft</button>}
          {selected.can_authorize && <button type="button" className="cc-primary" disabled={busy}
            onClick={() => edit({ kind: "authorize", record: selected })}>Authorize delivery</button>}
          <button type="button" className="cc-secondary" aria-expanded={showHistory} onClick={() => setShowHistory(value => !value)}>Release history</button>
        </div>
        {showHistory && <section className="cc-form" aria-label="Delivery release version history">
          {!history && <RecordWorkspaceSkeleton label="Loading release history" />}
          {history && !historyPage && <p role="alert">Release history could not be verified.</p>}
          {historyPage?.items.map(record => <details key={record.row_version}>
            <summary>Version {record.row_version} · {statuses[record.status]} · {record.actor_name} · {record.created_at.slice(0, 10)}</summary>
            <p>{record.delivery_reference}</p><CheckSummary record={record} />
          </details>)}
          <Pagination offset={versionOffset} hasMore={historyPage?.has_more} pending={saving} onChange={setVersionOffset} />
        </section>}
      </section>}
    </>}
  </section>;
}
