"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { loadGuideUnits, type GuideUnit } from "../lib/guided-journey-data";
import { Pagination, scoped, size, usePage, type Page } from "./training-workspace-data";
import { RecordWorkspaceSkeleton } from "./record-workspace-skeleton";
import { OperationalReleases } from "./operational-releases";
import { DesignDevelopment } from "./design-development";

const topics = {
  customer: "Customer requirements, delivery and post-delivery work",
  intended_use: "Requirements for known intended use",
  organization: "Our organization’s requirements",
  regulatory: "Applicable legal and regulatory requirements",
  differences: "Differences from previous offers or orders and how they were resolved",
} as const;
const communicationTypes = {
  product_information: "Product or service information",
  inquiry_contract_order: "Inquiry, contract or order",
  feedback_complaint: "Feedback or complaint",
  customer_property: "Customer property",
  contingency: "Contingency or disruption",
  requirements_confirmation: "Customer confirmation of this draft",
  changes_distributed: "Approved change communicated",
} as const;
const statuses = { draft: "Draft", approved: "Approved", changes_requested: "Changes requested" };
type Version = {
  tenant_id: string; unit_id: string; requirement_id: string; row_version: number; cycle: number;
  status: keyof typeof statuses; title: string; customer_name: string; offering: string;
  source_type: "written" | "verbal"; source_reference: string | null;
  requirements: Partial<Record<keyof typeof topics, string>>; feasibility: string | null;
  change_reason: string | null; document_updates: string | null; review_note: string | null;
  actor_name: string; created_at: string;
};
type Requirement = Version & {
  approved_version: number | null; approved_cycle: number | null; distribution_recorded: boolean;
  can_decide: boolean; approval_ready: boolean;
};
type Contact = {
  tenant_id: string; unit_id: string; requirement_id: string; id: string; version: number;
  kind: keyof typeof communicationTypes; occurred_on: string; channel: string;
  counterpart: string; reference: string; summary: string; actor_name: string;
};
type Records = Page<Requirement> & { can_manage: boolean; can_read_releases: boolean; can_read_designs: boolean };
type Editor =
  | { kind: "create"; id: string }
  | { kind: "revise" | "decide"; record: Requirement }
  | { kind: "communicate"; record: Requirement; id: string };
const base = "/customer-requirements";
const today = () => new Date().toISOString().slice(0, 10);
const requirementPath = (record: Version) => `${base}/${encodeURIComponent(record.requirement_id)}`;

function VersionDetails({ record }: { record: Version }) {
  return <>
    <dl className="cc-facts">
      <div><dt>Customer</dt><dd>{record.customer_name}</dd></div>
      <div><dt>Product or service</dt><dd>{record.offering}</dd></div>
      <div><dt>Source</dt><dd>{record.source_type === "written" ? "Written" : "Verbal"}{record.source_reference ? ` · ${record.source_reference}` : ""}</dd></div>
      <div><dt>Ability to deliver</dt><dd className="cc-training-description">{record.feasibility ?? "Pending assessment"}</dd></div>
      {record.change_reason && <div><dt>Change reason</dt><dd className="cc-training-description">{record.change_reason}</dd></div>}
      {record.document_updates && <div><dt>Document updates</dt><dd className="cc-training-description">{record.document_updates}</dd></div>}
      {record.review_note && <div><dt>Review decision note</dt><dd className="cc-training-description">{record.review_note}</dd></div>}
    </dl>
    <details><summary>Requirement topics · {Object.keys(record.requirements).length} of 5</summary>
      <dl className="cc-facts">{Object.entries(topics).map(([key, label]) => <div key={key}><dt>{label}</dt>
        <dd className="cc-training-description">{record.requirements[key as keyof typeof topics] ?? "Not recorded"}</dd></div>)}</dl>
    </details>
  </>;
}

function DraftFields({ record }: { record?: Requirement }) {
  return <>
    <div className="cc-form-grid">
      <label>Request title<input name="title" maxLength={160} required defaultValue={record?.title} /></label>
      <label>Customer name<input name="customer_name" maxLength={160} required defaultValue={record?.customer_name} /></label>
      <label>Product or service<input name="offering" maxLength={160} required defaultValue={record?.offering} /></label>
      <label>Source type<select name="source_type" defaultValue={record?.source_type ?? "written"}><option value="written">Written</option><option value="verbal">Verbal</option></select></label>
      <label>Source reference<input name="source_reference" maxLength={160} defaultValue={record?.source_reference ?? ""} /></label>
    </div>
    <details><summary>Requirement topics</summary><div className="cc-form">
      <p>Record the applicable requirement or why the topic does not apply.</p>
      {Object.entries(topics).map(([key, label]) => <label key={key}>{label}
        <textarea name={key} rows={2} maxLength={1200} defaultValue={record?.requirements[key as keyof typeof topics]} /></label>)}
    </div></details>
    <label>Ability to deliver<textarea name="feasibility" maxLength={1200} rows={2} defaultValue={record?.feasibility ?? ""} /></label>
    {record?.approved_version != null && <>
      <label>Reason for this change<textarea name="change_reason" maxLength={1200} rows={2}
        defaultValue={record.status === "approved" ? "" : record.change_reason ?? ""} /></label>
      <label>Updated documents and revisions<textarea name="document_updates" maxLength={1200} rows={2}
        defaultValue={record.status === "approved" ? "" : record.document_updates ?? ""} /></label>
    </>}
  </>;
}

function CommunicationFields({ record }: { record: Requirement }) {
  const [kind, setKind] = useState<keyof typeof communicationTypes>("inquiry_contract_order");
  const version = kind === "changes_distributed" ? record.approved_version : record.row_version;
  return <>
    <div className="cc-form-grid">
      <label>Communication type<select name="kind" value={kind} onChange={event => setKind(event.target.value as typeof kind)}>
        {Object.entries(communicationTypes).filter(([value]) =>
          (value !== "requirements_confirmation" || record.status === "draft") &&
          (value !== "changes_distributed" || (record.approved_cycle ?? 0) > 1)
        ).map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></label>
      <label>Communication date<input name="occurred_on" type="date" required max={today()} defaultValue={today()} /></label>
      <label>Channel<input name="channel" required maxLength={80} /></label>
      <label>Customer contact or recipient<input name="counterpart" required maxLength={160} /></label>
      <label>Evidence reference<input name="reference" required maxLength={160} /></label>
    </div>
    <p>Record the message or discussion for version {version}.</p>
    <input name="version" type="hidden" value={version ?? ""} />
    <label>Communication summary<textarea name="summary" required maxLength={1200} rows={3} /></label>
  </>;
}

function RequirementRegister({ tenantId, unitId, onDraftChange }: {
  tenantId: string; unitId: string; onDraftChange: (editing: boolean) => void;
}) {
  const [offset, setOffset] = useState(0);
  const [historyOffset, setHistoryOffset] = useState(0);
  const [contactOffset, setContactOffset] = useState(0);
  const [selectedId, setSelectedId] = useState("");
  const [panel, setPanel] = useState<"history" | "communications" | "releases" | "designs" | null>(null);
  const [revision, setRevision] = useState(0);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [relatedEditing, setRelatedEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const mutation = useRef<AbortController | null>(null);
  const query = new URLSearchParams({ unit_id: unitId }).toString();
  const current = usePage<Requirement, Records>(tenantId, `${base}?${query}&limit=${size}&offset=${offset}`, revision);
  const verified = current?.page && current.page.items.every(item => item.unit_id === unitId) ? current.page : null;
  const records = verified?.items ?? [];
  const selected = records.find(item => item.requirement_id === selectedId) ?? records[0];
  const detail = selected && requirementPath(selected);
  const history = usePage<Version>(tenantId, panel === "history" && detail
    ? `${detail}/versions?${query}&limit=${size}&offset=${historyOffset}` : null, revision);
  const communications = usePage<Contact>(tenantId, panel === "communications" && detail
    ? `${detail}/communications?${query}&limit=${size}&offset=${contactOffset}` : null, revision);
  const belongs = (item: Version | Contact) => item.unit_id === unitId && item.requirement_id === selected?.requirement_id;
  const historyPage = history?.page?.items.every(belongs) ? history.page : null;
  const contactPage = communications?.page?.items.every(belongs) ? communications.page : null;
  const editing = Boolean(editor) || relatedEditing;
  const trackRelatedDraft = useCallback((value: boolean) => {
    setRelatedEditing(value);
    onDraftChange(value);
  }, [onDraftChange]);

  useEffect(() => () => { mutation.current?.abort(); onDraftChange(false); }, [onDraftChange]);
  function edit(value: Editor | null) {
    setEditor(value); onDraftChange(value !== null); setError(""); setNotice("");
  }

  async function save(path: string, body: object, id: string, message: string) {
    if (mutation.current) return;
    const controller = new AbortController();
    mutation.current = controller;
    setSaving(true); setError(""); setNotice("");
    try {
      const cookie = document.cookie.split("; ").find(part => part.startsWith("pm_csrf="))?.slice(8) ?? "";
      const saved = await scoped<Version | Contact>(`${path}?${query}`, tenantId, controller.signal, {
        method: "POST", headers: { "Content-Type": "application/json", "X-CSRF-Token": decodeURIComponent(cookie) },
        body: JSON.stringify(body),
      });
      if (controller.signal.aborted) return;
      if (saved.tenant_id !== tenantId || saved.unit_id !== unitId || saved.requirement_id !== id) throw new Error("Unexpected requirement");
      setSelectedId(id);
      if (path.endsWith("/communications")) {
        setContactOffset(0); setPanel("communications");
      } else {
        setOffset(0); setHistoryOffset(0); setPanel(null);
      }
      edit(null); setNotice(message); setRevision(value => value + 1);
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause === 401 || cause === 403 || cause === 409) {
        edit(null); setRevision(value => value + 1);
        setError("The record, your access or the review conditions changed. Check the refreshed requirement.");
      } else {
        setError(cause === 422 ? "Check the date and the required fields." : "The change could not be confirmed. You can retry from this form.");
      }
    } finally {
      if (mutation.current === controller) mutation.current = null;
      if (!controller.signal.aborted) setSaving(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editor) return;
    const values = Object.fromEntries(new FormData(event.currentTarget));
    const read = (name: string) => String(values[name] ?? "").trim();
    if (editor.kind === "communicate") {
      void save(`${requirementPath(editor.record)}/communications`, {
        ...values, id: editor.id, version: Number(values.version),
      }, editor.record.requirement_id, "Communication recorded.");
      return;
    }
    if (editor.kind === "decide") {
      void save(`${requirementPath(editor.record)}/decision`, {
        ...values, expected_version: editor.record.row_version,
      }, editor.record.requirement_id, values.decision === "approved" ? "Requirement approved." : "Draft returned for changes.");
      return;
    }
    const body = {
      title: read("title"), customer_name: read("customer_name"), offering: read("offering"), source_type: read("source_type"),
      source_reference: read("source_reference") || null, feasibility: read("feasibility") || null,
      change_reason: read("change_reason") || null, document_updates: read("document_updates") || null,
      requirements: Object.fromEntries(Object.keys(topics).map(key => [key, read(key)]).filter(([, value]) => value)),
    };
    if (editor.kind === "create") void save(base, { ...body, requirement_id: editor.id }, editor.id, "Requirement draft saved.");
    else void save(`${requirementPath(editor.record)}/versions`, { ...body, expected_version: editor.record.row_version },
      editor.record.requirement_id, "Draft version saved.");
  }

  return <>
    {notice && <p className="cc-notice" role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
    {!current && <RecordWorkspaceSkeleton label="Loading customer requirements" />}
    {current && !verified && <div className="cc-actions"><p role="alert">Customer requirements are unavailable for this unit. Verify your access and try again.</p>
      <button type="button" className="cc-secondary" onClick={() => setRevision(value => value + 1)}>Retry</button></div>}
    {verified && <>
      {verified.can_manage && <div className="cc-actions"><button type="button" className="cc-primary" disabled={editing}
        onClick={() => edit({ kind: "create", id: crypto.randomUUID() })}>New requirement</button></div>}
      {editor && <form className="cc-card cc-form" aria-label={
        editor.kind === "decide" ? "Requirement decision" : editor.kind === "communicate" ? "Customer communication" : "Requirement draft"
      } onSubmit={submit}>
        <fieldset className="cc-form" disabled={saving}>
          <legend>{editor.kind === "decide" ? `Review draft version ${editor.record.row_version}`
            : editor.kind === "communicate" ? "Record customer communication" : editor.kind === "create" ? "New requirement draft" : "Draft changes"}</legend>
          {(editor.kind === "create" || editor.kind === "revise") && <DraftFields record={editor.kind === "revise" ? editor.record : undefined} />}
          {editor.kind === "decide" && <>
            <label>Decision<select name="decision" defaultValue={editor.record.approval_ready ? "approved" : "changes_requested"}>
              {editor.record.approval_ready && <option value="approved">Approve this version</option>}<option value="changes_requested">Return for changes</option>
            </select></label>
            {!editor.record.approval_ready && <p>Complete the topics, feasibility and source confirmation before approval. Changes also require a reason and updated document references.</p>}
            <label>Decision rationale<textarea name="review_note" required maxLength={1200} rows={3} /></label>
          </>}
          {editor.kind === "communicate" && <CommunicationFields record={editor.record} />}
        </fieldset>
        <div className="cc-actions"><button type="submit" className="cc-primary" disabled={saving}>
          {editor.kind === "decide" ? "Record decision" : editor.kind === "communicate" ? "Save communication" : "Save draft"}
        </button><button type="button" className="cc-secondary" disabled={saving} onClick={() => edit(null)}>Cancel</button></div>
      </form>}
      <div className="cc-split cc-employee-workspace-grid">
        <section className="cc-card cc-form" aria-label="Browse customer requirements">
          <h3>Requests in this unit</h3>
          {!records.length && <p>No requirements recorded for this unit.</p>}
          <ul className="cc-person-list">{records.map(record => <li key={record.requirement_id}><button type="button" className="cc-pick"
            aria-pressed={selected?.requirement_id === record.requirement_id} disabled={editing}
            onClick={() => { setSelectedId(record.requirement_id); setPanel(null); setHistoryOffset(0); setContactOffset(0); }}>
            <span><strong>{record.title}</strong><small>{record.customer_name} · {statuses[record.status]}</small></span>
          </button></li>)}</ul>
          <Pagination offset={offset} hasMore={verified.has_more} pending={editing}
            onChange={value => { setOffset(value); setPanel(null); setHistoryOffset(0); setContactOffset(0); }} />
        </section>
        {selected && <section className="cc-card cc-form" aria-label="Selected customer requirement">
          <h3>{selected.title}</h3>
          <p>{statuses[selected.status]} · Version {selected.row_version} · {selected.actor_name}</p>
          {selected.approved_version && selected.row_version !== selected.approved_version &&
            <p>Version {selected.approved_version} remains the last approved decision. Open version history to inspect it.</p>}
          {(selected.approved_cycle ?? 0) > 1 && <p>{selected.distribution_recorded
            ? `Communication recorded for approved version ${selected.approved_version}.`
            : `Communication of approved version ${selected.approved_version} is pending.`}</p>}
          <VersionDetails record={selected} />
          <div className="cc-actions">
            {verified.can_manage && <>
              <button className="cc-secondary" type="button" disabled={editing} onClick={() => edit({ kind: "revise", record: selected })}>
                {selected.status === "approved" ? "Propose change" : "Revise draft"}</button>
              <button className="cc-secondary" type="button" disabled={editing}
                onClick={() => edit({ kind: "communicate", record: selected, id: crypto.randomUUID() })}>Record communication</button>
            </>}
            {selected.can_decide && <button className="cc-primary" type="button" disabled={editing}
              onClick={() => edit({ kind: "decide", record: selected })}>Review draft</button>}
            <button className="cc-secondary" type="button" aria-expanded={panel === "history"} disabled={editing}
              onClick={() => setPanel(panel === "history" ? null : "history")}>Version history</button>
            <button className="cc-secondary" type="button" aria-expanded={panel === "communications"} disabled={editing}
              onClick={() => setPanel(panel === "communications" ? null : "communications")}>Communications</button>
            {verified.can_read_releases && <button className="cc-secondary" type="button" aria-expanded={panel === "releases"} disabled={editing}
              onClick={() => setPanel(panel === "releases" ? null : "releases")}>Delivery releases</button>}
            {verified.can_read_designs && <button className="cc-secondary" type="button" aria-expanded={panel === "designs"}
              aria-controls={panel === "designs" ? "design-development-panel" : undefined} disabled={editing}
              onClick={() => setPanel(panel === "designs" ? null : "designs")}>Design and development</button>}
          </div>
          {panel === "history" && <section className="cc-form" aria-label="Requirement version history">
            {!history && <RecordWorkspaceSkeleton label="Loading requirement history" />}
            {history && !historyPage && <p role="alert">History could not be verified.</p>}
            {historyPage?.items.map(record => <details key={record.row_version}>
              <summary>Version {record.row_version} · {statuses[record.status]} · {record.actor_name} · {record.created_at.slice(0, 10)}</summary>
              <p>{record.title}</p><VersionDetails record={record} />
            </details>)}
            <Pagination offset={historyOffset} hasMore={historyPage?.has_more} pending={saving} onChange={setHistoryOffset} />
          </section>}
          {panel === "communications" && <section className="cc-form" aria-label="Customer communication history">
            {!communications && <RecordWorkspaceSkeleton label="Loading communications" />}
            {communications && !contactPage && <p role="alert">Communications could not be verified.</p>}
            {contactPage?.items.length === 0 && <p>No customer communications recorded.</p>}
            <ul className="cc-training-list">{contactPage?.items.map(item => <li key={item.id}><div>
              <strong>{communicationTypes[item.kind]}</strong><small>{item.occurred_on} · Version {item.version} · {item.actor_name}</small>
              <small>{item.channel} · {item.counterpart} · {item.reference}</small><small className="cc-training-description">{item.summary}</small>
            </div></li>)}</ul>
            <Pagination offset={contactOffset} hasMore={contactPage?.has_more} pending={saving} onChange={setContactOffset} />
          </section>}
          {panel === "releases" && verified.can_read_releases && <OperationalReleases
            key={selected.requirement_id} tenantId={tenantId} unitId={unitId} requirementId={selected.requirement_id}
            locked={Boolean(editor)} onEditingChange={trackRelatedDraft} />}
        </section>}
      </div>
      {selected && panel === "designs" && verified.can_read_designs && <DesignDevelopment
        key={selected.requirement_id} tenantId={tenantId} unitId={unitId} requirementId={selected.requirement_id}
        locked={Boolean(editor)} onEditingChange={trackRelatedDraft} />}
    </>}
  </>;
}

export function CustomerRequirementsWorkspace({ tenantId, preferredUnitId, onUnitChange, onDraftChange }: {
  tenantId: string; preferredUnitId?: string; onUnitChange: (id: string) => void;
  onDraftChange: (editing: boolean) => void;
}) {
  const [unitId, setUnitId] = useState(preferredUnitId ?? "");
  const [unitResult, setUnitResult] = useState<{ units: GuideUnit[]; limited: boolean } | "error" | null>(null);
  const [retry, setRetry] = useState(0);
  const [editing, setEditing] = useState(false);
  const notify = useCallback((value: boolean) => {
    setEditing(value); onDraftChange(value);
  }, [onDraftChange]);
  useEffect(() => {
    const controller = new AbortController();
    void loadGuideUnits(tenantId, controller.signal).then(value => {
      if (!controller.signal.aborted) setUnitResult(value);
    }).catch(() => { if (!controller.signal.aborted) setUnitResult("error"); });
    return () => controller.abort();
  }, [tenantId, retry]);
  const units = unitResult && unitResult !== "error" ? unitResult.units : [];
  const selected = units.some(unit => unit.id === unitId) ? unitId : "";
  return <section className="cc-workspace" aria-labelledby="customer-requirements-heading">
    <header className="cc-workspace-header">
      <div><h2 id="customer-requirements-heading">Customer requirements</h2>
        <p>Review requests before committing to supply. Keep the approved requirements and customer communications together.</p></div>
    </header>
    <div className="cc-card cc-form">
      <label>Organizational unit<select value={selected} disabled={editing || !units.length} onChange={event => {
        setUnitId(event.target.value); onUnitChange(event.target.value);
      }}>
        <option value="">{unitResult ? "Select a unit" : "Loading units…"}</option>
        {units.map(unit => <option key={unit.id} value={unit.id}>{unit.code} · {unit.name}</option>)}
      </select></label>
      {editing && <p role="status">Save or cancel the draft before switching units or leaving this workspace.</p>}
      {unitResult === "error" && <div className="cc-actions"><p role="alert">Units could not be verified.</p>
        <button type="button" className="cc-secondary" onClick={() => { setUnitResult(null); setRetry(value => value + 1); }}>Reload units</button></div>}
      {unitResult && unitResult !== "error" && !units.length && <p>No active units are available.</p>}
      {unitResult && unitResult !== "error" && unitResult.limited && <p>Showing the first 100 visible units.</p>}
    </div>
    {selected && <RequirementRegister key={selected} tenantId={tenantId} unitId={selected} onDraftChange={notify} />}
  </section>;
}
