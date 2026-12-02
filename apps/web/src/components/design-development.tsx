"use client";

import { Check, CircleAlert, Clock3, FileCheck, Layers, Plus } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Pagination, scoped, size, usePage, type Page } from "./training-workspace-data";
import { RecordWorkspaceSkeleton } from "./record-workspace-skeleton";

const sections = [
  { label: "Planning", fields: {
    stages: "Stages, duration, complexity and expected results",
    responsibilities: "Responsibilities and approval authorities",
    resources_interfaces: "Resources and coordination between teams",
    participation_delivery: "Stakeholder participation and delivery needs",
    records: "Planned controls and records to retain",
  } },
  { label: "Design inputs", fields: {
    functional_performance: "Functional and performance requirements",
    prior_designs: "Lessons from previous designs",
    legal_regulatory: "Legal and regulatory requirements",
    standards: "Applicable standards and codes",
    failure_consequences: "Consequences of failure",
    conflicts: "Conflicting inputs and how they were resolved",
  } },
  { label: "Design outputs", fields: {
    input_alignment: "Outputs and how they address inputs",
    handoff: "Information required for production or service delivery",
    acceptance: "Measurement requirements and acceptance criteria",
    safe_use: "Characteristics and information for safe, proper use",
  } },
];
const changeFields = {
  change_reason: "Change and reason",
  conformity_impact: "Impact on conformity and affected outputs",
  preventive_actions: "Actions to prevent adverse impacts",
};
const controlFields = {
  review: { label: "Design review", help: "Assess whether the design results can meet the requirements." },
  verification: { label: "Verification", help: "Check the outputs against the design inputs." },
  validation: { label: "Validation", help: "Check that the product or service meets its intended use." },
} as const;
const statuses = { draft: "Draft", approved: "Approved", changes_requested: "Changes requested" };
const results = { pending: "Pending", passed: "Passed", failed: "Failed" };
type ControlKind = keyof typeof controlFields;
type Control = { result: keyof typeof results; evidence: string | null; actions: string | null };
type Notes = Partial<Record<string, string>>;
type DesignVersion = {
  tenant_id: string; unit_id: string; requirement_id: string; design_id: string;
  row_version: number; source_version: number; reference: string; title: string;
  is_change: boolean; status: keyof typeof statuses; notes: Notes; controls: Partial<Record<ControlKind, Control>>;
  actor_name: string; created_at: string; decision_note: string | null;
};
type DesignRecord = DesignVersion & { approved_version: number | null; can_review: boolean; approval_ready: boolean };
type DesignsPage = Page<DesignRecord> & { can_manage: boolean; approved_source_version: number | null };
type Editor =
  | { kind: "create"; id: string; source: number }
  | { kind: "revise"; record: DesignRecord; source: number; renewControls: boolean }
  | { kind: "review"; record: DesignRecord };
const controlKinds = Object.keys(controlFields) as ControlKind[];

function NotesFields({ fields, notes }: { fields: Partial<Record<string, string>>; notes?: Notes }) {
  return <div className="cc-form">{Object.entries(fields).map(([key, label]) => <label key={key}>{label}
    <textarea name={key} rows={2} maxLength={1200} defaultValue={notes?.[key]} />
  </label>)}</div>;
}

function NotesDetails({ fields, notes }: { fields: Partial<Record<string, string>>; notes: Notes }) {
  return <dl className="cc-facts">{Object.entries(fields).map(([key, label]) =>
    <div key={key}><dt>{label}</dt><dd className="cc-training-description">{notes[key] ?? "Not recorded"}</dd></div>
  )}</dl>;
}

function ControlEditor({ kind, current }: { kind: ControlKind; current?: Control }) {
  const [result, setResult] = useState(current?.result ?? "pending");
  const fields = controlFields[kind];
  return <fieldset className="cc-form">
    <legend>{fields.label}</legend><p>{fields.help}</p>
    <label>Result<select name={`${kind}_result`} value={result} onChange={event => setResult(event.target.value as Control["result"])}>
      {Object.entries(results).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
    </select></label>
    <label>Evidence reference<textarea name={`${kind}_evidence`} rows={2} maxLength={1200}
      required={result !== "pending"} defaultValue={current?.evidence ?? ""} /></label>
    <label>Findings or actions<textarea name={`${kind}_actions`} rows={2} maxLength={1200}
      required={result === "failed"} defaultValue={current?.actions ?? ""} /></label>
  </fieldset>;
}

function DesignDetails({ record }: { record: DesignVersion }) {
  return <>
    <dl className="cc-facts design-facts">
      <div><dt>Customer requirement</dt><dd>Approved version {record.source_version}</dd></div>
      <div><dt>Design controls</dt><dd>{Object.values(record.controls).filter(control => control.result === "passed").length} of 3 passed</dd></div>
      {record.decision_note && <div><dt>Decision note</dt><dd className="cc-training-description">{record.decision_note}</dd></div>}
    </dl>
    {sections.map(section => <details className="design-disclosure" key={section.label}><summary>{section.label}</summary>
      <NotesDetails fields={section.fields} notes={record.notes} /></details>)}
    <details className="design-disclosure"><summary>Review, verification and validation</summary>
      <dl className="cc-facts">{controlKinds.map(kind => {
        const control = record.controls[kind];
        return <div key={kind}><dt>{controlFields[kind].label}</dt>
          <dd>{control ? results[control.result] : results.pending}</dd>
          {control?.evidence && <dd className="cc-training-description">Evidence · {control.evidence}</dd>}
          {control?.actions && <dd className="cc-training-description">Findings or actions · {control.actions}</dd>}</div>;
      })}</dl>
    </details>
    {record.is_change && <details className="design-disclosure"><summary>Change impact</summary><NotesDetails fields={changeFields} notes={record.notes} /></details>}
  </>;
}

function ControlStatus({ record }: { record: DesignVersion }) {
  return <ul className="design-controls" aria-label="Current control results">
    {controlKinds.map(kind => {
      const result = record.controls[kind]?.result ?? "pending";
      const Icon = result === "passed" ? Check : result === "failed" ? CircleAlert : Clock3;
      return <li key={kind} data-result={result}>
        <span className="design-control-icon"><Icon size={17} aria-hidden="true" /></span>
        <span><strong>{controlFields[kind].label}</strong><small>{results[result]}</small></span>
      </li>;
    })}
  </ul>;
}

export function DesignDevelopment({ tenantId, unitId, requirementId, locked, onEditingChange }: {
  tenantId: string; unitId: string; requirementId: string; locked: boolean;
  onEditingChange: (editing: boolean) => void;
}) {
  const [offset, setOffset] = useState(0);
  const [versionOffset, setVersionOffset] = useState(0);
  const [selectedId, setSelectedId] = useState("");
  const [showHistory, setShowHistory] = useState(false);
  const [revision, setRevision] = useState(0);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const mutation = useRef<AbortController | null>(null);
  const query = new URLSearchParams({ unit_id: unitId }).toString();
  const base = `/customer-requirements/${encodeURIComponent(requirementId)}/designs`;
  const current = usePage<DesignRecord, DesignsPage>(tenantId, `${base}?${query}&limit=${size}&offset=${offset}`, revision);
  const belongs = (row: DesignVersion) => row.unit_id === unitId && row.requirement_id === requirementId;
  const verified = current?.page && current.page.items.every(belongs) ? current.page : null;
  const records = verified?.items ?? [];
  const selected = records.find(row => row.design_id === selectedId) ?? records[0];
  const historyPath = selected && `${base}/${encodeURIComponent(selected.design_id)}/versions`;
  const history = usePage<DesignVersion>(tenantId, showHistory && historyPath
    ? `${historyPath}?${query}&limit=${size}&offset=${versionOffset}` : null, revision);
  const historyPage = history?.page?.items.every(item => belongs(item) && item.design_id === selected?.design_id) ? history.page : null;
  const source = verified?.approved_source_version ?? null;
  const busy = locked || !!editor;

  useEffect(() => () => { mutation.current?.abort(); onEditingChange(false); }, [onEditingChange]);
  function edit(next: Editor | null) {
    setEditor(next); onEditingChange(next !== null); setNotice(""); setError("");
  }

  async function save(path: string, body: object, id: string, message: string) {
    if (mutation.current) return;
    const controller = new AbortController();
    mutation.current = controller;
    setSaving(true); setError(""); setNotice("");
    try {
      const cookie = document.cookie.split("; ").find(part => part.startsWith("pm_csrf="))?.slice(8) ?? "";
      const saved = await scoped<DesignVersion>(`${path}?${query}`, tenantId, controller.signal, {
        method: "POST", headers: { "Content-Type": "application/json", "X-CSRF-Token": decodeURIComponent(cookie) },
        body: JSON.stringify(body),
      });
      if (controller.signal.aborted) return;
      if (saved.tenant_id !== tenantId || !belongs(saved) || saved.design_id !== id) throw new Error("Unexpected design");
      setSelectedId(id); setOffset(0); setVersionOffset(0); edit(null); setNotice(message);
      setRevision(value => value + 1);
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause === 401 || cause === 403 || cause === 409) {
        edit(null); setRevision(value => value + 1);
        setError("The design, approved requirement or your access changed. Check the refreshed record.");
      } else {
        setError(cause === 422 ? "Review the required notes and control evidence." : "The change could not be confirmed. Check the register before trying again.");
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
    const read = (name: string) => String(form.get(name) ?? "").trim();
    if (editor.kind === "review") {
      const decision = read("decision");
      const { design_id, row_version } = editor.record;
      void save(`${base}/${encodeURIComponent(design_id)}/decision`, {
        decision, expected_version: row_version, decision_note: read("decision_note"),
      }, design_id, decision === "approved" ? "Design baseline approved." : "Design returned for changes.");
      return;
    }
    const keys = [...sections.flatMap(section => Object.keys(section.fields)), ...Object.keys(changeFields)];
    const notes = Object.fromEntries(keys.map(key => [key, read(key)]).filter(([, value]) => value));
    const controls = Object.fromEntries(controlKinds.flatMap(kind => {
      const result = read(`${kind}_result`);
      const evidence = read(`${kind}_evidence`) || null;
      const actions = read(`${kind}_actions`) || null;
      return result && (result !== "pending" || evidence || actions) ? [[kind, { result, evidence, actions }]] : [];
    }));
    const payload = { title: read("title"), source_version: editor.source, notes, controls };
    if (editor.kind === "create") {
      void save(base, { ...payload, design_id: editor.id, reference: read("reference") }, editor.id, "Design draft saved.");
    } else {
      const { design_id, row_version } = editor.record;
      void save(`${base}/${encodeURIComponent(design_id)}/versions`, { ...payload, expected_version: row_version }, design_id, "Design version saved.");
    }
  }

  const original = editor?.kind === "revise" ? editor.record : null;
  const reset = editor?.kind === "revise" && editor.renewControls;
  return <section id="design-development-panel" className="cc-card design-panel" aria-labelledby="design-development-heading">
    <header className="design-panel-header">
      <div className="design-panel-heading"><span className="design-panel-icon"><Layers size={20} aria-hidden="true" /></span>
        <h4 id="design-development-heading" tabIndex={-1}>Design and development</h4></div>
      {source !== null && verified?.can_manage && <button type="button" className="cc-primary" disabled={busy}
        onClick={() => edit({ kind: "create", id: crypto.randomUUID(), source })}><Plus size={16} aria-hidden="true" />New design</button>}
    </header>
    {notice && <p role="status" className="cc-notice">{notice}</p>}
    {error && <p role="alert">{error}</p>}
    {!current && <RecordWorkspaceSkeleton label="Loading design and development records" />}
    {current && !verified && <div className="cc-actions"><p role="alert">Design records could not be verified for this unit.</p>
      <button type="button" className="cc-secondary" disabled={locked} onClick={() => setRevision(value => value + 1)}>Retry</button></div>}
    {verified && <>
      {source === null && <p>Approve a customer requirement before preparing a design baseline.</p>}
      {editor && <form className="cc-form design-editor" aria-label={editor.kind === "review" ? "Design decision" : "Design draft"} onSubmit={submit}>
        <fieldset className="cc-form design-editor-fields" disabled={saving}>
          <legend>{editor.kind === "review" ? `Review design version ${editor.record.row_version}` : original ? "Revise design baseline" : "New design draft"}</legend>
          {editor.kind === "review" ? <>
            <label>Decision<select name="decision" defaultValue={editor.record.approval_ready ? "approved" : "changes_requested"}>
              {editor.record.approval_ready && <option value="approved">Approve baseline</option>}
              <option value="changes_requested">Return for changes</option>
            </select></label>
            {!editor.record.approval_ready && <p>Approval requires the current source, complete design notes and passing results for all three controls.</p>}
            <label>Decision note<textarea name="decision_note" maxLength={1200} required rows={3} /></label>
          </> : <>
            <p>Source · Approved requirement version {editor.source}</p>
            {editor.kind === "create" && <label>Design reference<input name="reference" required maxLength={80} /></label>}
            <label>Design title<input name="title" required maxLength={160} defaultValue={original?.title} /></label>
            {sections.map(section => <details className="design-disclosure" key={section.label}><summary>{section.label}</summary>
              <NotesFields fields={section.fields} notes={original?.notes} /></details>)}
            {(reset || original?.is_change) && <details className="design-disclosure" open><summary>Change impact</summary>
              <NotesFields fields={changeFields} notes={reset ? undefined : original?.notes} /></details>}
            {reset ? <p>Save this new baseline before recording fresh review, verification and validation results.</p>
              : <details className="design-disclosure"><summary>Review, verification and validation</summary><div className="cc-form design-editor-controls">
                {controlKinds.map(kind => <ControlEditor key={kind} kind={kind} current={original?.controls[kind]} />)}
              </div></details>}
            <p>Record the applicable information or explain why a topic does not apply.</p>
          </>}
        </fieldset>
        <div className="cc-actions"><button className="cc-primary" type="submit" disabled={saving}>
          {editor.kind === "review" ? "Record design decision" : "Save design draft"}
        </button><button className="cc-secondary" type="button" disabled={saving} onClick={() => edit(null)}>Back</button></div>
      </form>}
      <div className={selected ? "design-records" : "design-records design-records-empty"}>
      <section aria-label="Browse design baselines" className="design-index">
        <h5>Design records</h5>
        {!records.length && <p>No designs recorded for this requirement.</p>}
        <ul className="cc-person-list">{records.map(record => <li key={record.design_id}>
          <button type="button" className="cc-pick" disabled={busy} aria-pressed={selected?.design_id === record.design_id}
            onClick={() => { setSelectedId(record.design_id); setVersionOffset(0); setShowHistory(false); }}>
            <span><strong>{record.title}</strong><small>{record.reference} · {statuses[record.status]} · Version {record.row_version}</small></span>
          </button>
        </li>)}</ul>
        <Pagination offset={offset} hasMore={verified.has_more} pending={busy}
          onChange={value => { setOffset(value); setVersionOffset(0); setShowHistory(false); }} />
      </section>
      {selected && <section className="design-selected" aria-label="Selected design baseline">
        <div className="design-record-heading">
          <p className="design-record-reference">{selected.reference} · Version {selected.row_version}</p>
          <h5>{selected.title}</h5>
          <p className="design-record-meta"><span className="design-status" data-status={selected.status}>{statuses[selected.status]}</span>
            {" · "}{selected.actor_name} · <time dateTime={selected.created_at}>{new Date(selected.created_at).toLocaleString()}</time></p>
        </div>
        {selected.approved_version !== null && selected.row_version !== selected.approved_version &&
          <div className="design-baseline"><FileCheck size={19} aria-hidden="true" />
            <p>Version {selected.approved_version} remains the last approved design. Open the history to inspect it.</p></div>}
        {selected.source_version !== source && <div className="design-baseline"><CircleAlert size={19} aria-hidden="true" />
          <p>A newer approved customer requirement is available. Record its impact and repeat the controls for the new baseline.</p></div>}
        <ControlStatus record={selected} />
        <DesignDetails record={selected} />
        <div className="cc-actions">
          {source !== null && verified.can_manage && <button type="button" className="cc-secondary" disabled={busy}
            onClick={() => edit({ kind: "revise", record: selected, source,
              renewControls: selected.status === "approved" || selected.source_version !== source })}>
            {selected.status === "approved" || selected.source_version !== source ? "Propose design change" : "Revise design draft"}</button>}
          {selected.can_review && <button type="button" className="cc-primary" disabled={busy}
            onClick={() => edit({ kind: "review", record: selected })}>Review design draft</button>}
          <button type="button" className="cc-secondary" aria-expanded={showHistory}
            onClick={() => setShowHistory(value => !value)}>Design history</button>
        </div>
        {showHistory && <section className="design-history" aria-label="Design version history">
          <h6>Version history</h6>
          {!history && <RecordWorkspaceSkeleton label="Loading design history" />}
          {history && !historyPage && <p role="alert">Design history could not be verified.</p>}
          {historyPage?.items.map(record => <details className="design-disclosure" key={record.row_version}>
            <summary>Version {record.row_version} · {statuses[record.status]} · {record.actor_name} · {record.created_at.slice(0, 10)}</summary>
            <p>{record.title}</p><DesignDetails record={record} />
          </details>)}
          <Pagination offset={versionOffset} hasMore={historyPage?.has_more} pending={saving} onChange={setVersionOffset} />
        </section>}
      </section>}
      </div>
    </>}
  </section>;
}
