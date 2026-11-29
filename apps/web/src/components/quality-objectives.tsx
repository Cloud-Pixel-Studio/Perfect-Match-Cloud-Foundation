"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { Pagination, scoped, size, usePage, type Page, type Scoped } from "./training-workspace-data";
import { RecordWorkspaceSkeleton } from "./record-workspace-skeleton";

type Plan = Scoped & {
  objective_id: string; unit_id: string; row_version: number; code: string; title: string; indicator: string;
  measurement_unit: string; baseline: string; target: string; direction: "at_least" | "at_most";
  owner_user_id: string; owner_name: string; alignment: string; actions: string; resources: string;
  evaluation: string; communication: string; due_on: string; status: "active" | "retired";
};
type Measurement = Scoped & {
  unit_id: string; objective_id: string; measured_on: string; value: string; notes: string; plan_version: number;
  target: string; direction: Plan["direction"]; measurement_unit: string; target_met: boolean;
};
type ManagedPage<T> = Page<T> & { can_manage: boolean };
type Owner = { user_id: string; display_name: string };
type Editor = { kind: "plan"; original?: Plan } | { kind: "measurement"; plan: Plan; id: string };
const fields = {
  alignment: "Policy, applicable requirements and customer relevance",
  actions: "Actions to achieve the objective",
  resources: "Required resources",
  evaluation: "Evaluation method and frequency",
  communication: "What to communicate, to whom and when",
} as const;
const relation = (value: Plan["direction"]) => value === "at_least" ? "At least" : "At most";
const today = () => new Date().toISOString().slice(0, 10);

function PlanDetails({ plan }: { plan: Plan }) {
  return <dl className="cc-facts">
    <div><dt>Indicator</dt><dd>{plan.indicator} ({plan.measurement_unit})</dd></div>
    <div><dt>Baseline</dt><dd>{plan.baseline} {plan.measurement_unit}</dd></div>
    <div><dt>Target</dt><dd>{relation(plan.direction)} {plan.target} {plan.measurement_unit}</dd></div>
    <div><dt>Responsible</dt><dd>{plan.owner_name}</dd></div>
    <div><dt>Due</dt><dd>{plan.due_on}</dd></div>
    {Object.entries(fields).map(([key, label]) => <div key={key}><dt>{label}</dt>
      <dd className="cc-training-description">{plan[key as keyof typeof fields]}</dd></div>)}
  </dl>;
}

export function QualityObjectives({ scope, locked, onEditingChange }: {
  scope: { tenantId: string; unitId: string }; locked: boolean; onEditingChange: (editing: boolean) => void;
}) {
  const { tenantId, unitId } = scope;
  const [open, setOpen] = useState(false);
  const [retired, setRetired] = useState(false);
  const [offset, setOffset] = useState(0);
  const [measureOffset, setMeasureOffset] = useState(0);
  const [planOffset, setPlanOffset] = useState(0);
  const [showHistory, setShowHistory] = useState(false);
  const [revision, setRevision] = useState(0);
  const [selectedId, setSelectedId] = useState("");
  const [editor, setEditor] = useState<Editor | null>(null);
  const [ownerSearch, setOwnerSearch] = useState("");
  const [ownerData, setOwnerData] = useState<{ query: string; items?: Owner[] } | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const mutation = useRef<AbortController | null>(null);
  const base = "/quality-objectives";
  const query = `unit_id=${unitId}`;
  const current = usePage<Plan, ManagedPage<Plan>>(tenantId,
    open ? `${base}?${query}&include_retired=${retired}&limit=${size}&offset=${offset}` : null, revision);
  const unitError = current?.page?.items.some(row => row.unit_id !== unitId);
  const plans = unitError ? [] : current?.page?.items ?? [];
  const selected = plans.find(plan => plan.objective_id === selectedId) ?? plans[0];
  const objectivePath = selected ? `${base}/${selected.objective_id}` : null;
  const measurements = usePage<Measurement>(tenantId,
    open && objectivePath ? `${objectivePath}/measurements?${query}&limit=${size}&offset=${measureOffset}` : null, revision);
  const versions = usePage<Plan>(tenantId,
    open && objectivePath && showHistory ? `${objectivePath}/versions?${query}&limit=${size}&offset=${planOffset}` : null, revision);
  const isPlanning = editor?.kind === "plan";
  const original = isPlanning ? editor.original : undefined;
  const owners = ownerData?.query === ownerSearch ? ownerData : null;
  const busy = saving || locked;

  useEffect(() => () => {
    mutation.current?.abort();
    onEditingChange(false);
  }, [onEditingChange]);
  useEffect(() => {
    if (!isPlanning) return;
    const controller = new AbortController();
    void scoped<Owner[]>(`${base}/owners?${query}&search=${encodeURIComponent(ownerSearch)}`, tenantId, controller.signal)
      .then(items => { if (!controller.signal.aborted) setOwnerData({ query: ownerSearch, items }); })
      .catch(() => { if (!controller.signal.aborted) setOwnerData({ query: ownerSearch }); });
    return () => controller.abort();
  }, [base, isPlanning, ownerSearch, query, tenantId]);

  function changeEditor(next: Editor | null) {
    setEditor(next);
    onEditingChange(next !== null);
    setOwnerSearch("");
    setError("");
    setNotice("");
  }

  async function save(path: string, body: object, message: string) {
    if (mutation.current) return;
    const controller = new AbortController();
    mutation.current = controller;
    setSaving(true); setError(""); setNotice("");
    try {
      const cookie = document.cookie.split("; ").find(part => part.startsWith("pm_csrf="))?.slice(8) ?? "";
      const saved = await scoped<Plan | Measurement>(`${path}?${query}`, tenantId, controller.signal, {
        method: "POST", headers: { "Content-Type": "application/json", "X-CSRF-Token": decodeURIComponent(cookie) },
        body: JSON.stringify(body),
      });
      if (saved.tenant_id !== tenantId || saved.unit_id !== unitId
        || (path !== base && saved.objective_id !== selected?.objective_id)) throw new Error("Unexpected objective");
      if (controller.signal.aborted) return;
      setSelectedId(saved.objective_id);
      if ("status" in saved && saved.status === "retired") setRetired(true);
      changeEditor(null);
      setNotice(message);
      setMeasureOffset(0); setPlanOffset(0);
      setRevision(value => value + 1);
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause === 409 || cause === 403) {
        changeEditor(null);
        setRevision(value => value + 1);
        setError("The plan or your access changed. Review the refreshed record before trying again.");
      } else setError(cause === 422 ? "Check dates, quantities and required fields." : "The change could not be confirmed. Retry to verify the record.");
    } finally {
      if (mutation.current === controller) mutation.current = null;
      if (!controller.signal.aborted) setSaving(false);
    }
  }

  function planSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(event.currentTarget));
    if (original) {
      void save(`${base}/${original.objective_id}/versions`, { ...values, expected_version: original.row_version }, "Plan version recorded.");
    } else {
      void save(base, { ...values, code: String(values.code).trim().toUpperCase() }, "Quality objective created.");
    }
  }

  function measureSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (editor?.kind !== "measurement") return;
    const values = Object.fromEntries(new FormData(event.currentTarget));
    void save(`${base}/${editor.plan.objective_id}/measurements`, {
      ...values, id: editor.id, expected_version: editor.plan.row_version,
    }, "Measurement recorded.");
  }

  return <section className="cc-card cc-form" aria-labelledby="quality-objectives-heading">
    <header><h3 id="quality-objectives-heading">Quality objectives</h3><p>Plan and measure objectives for the selected unit.</p></header>
    <button type="button" className="cc-secondary" aria-expanded={open} disabled={!!editor}
      onClick={() => setOpen(value => !value)}>{open ? "Hide quality objectives" : "Open quality objectives"}</button>
    {open && <>
      {notice && <p role="status" className="cc-notice">{notice}</p>}
      {error && <p role="alert">{error}</p>}
      {!current && <RecordWorkspaceSkeleton label="Loading quality objectives" />}
      {(current?.error || unitError) && <div className="cc-form"><p role="alert">Quality objectives could not be verified for this unit.</p>
        <button type="button" className="cc-secondary" onClick={() => setRevision(value => value + 1)}>Retry</button></div>}
      {current?.page && !unitError && <>
        <div className="cc-actions">
          {current.page.can_manage && <button type="button" className="cc-primary" disabled={busy || !!editor} onClick={() => changeEditor({ kind: "plan" })}>Add objective</button>}
          <label className="cc-directory-check"><input type="checkbox" checked={retired} disabled={busy || !!editor}
            onChange={event => { setRetired(event.target.checked); setOffset(0); }} /> Include retired</label>
        </div>
        {isPlanning && <section className="cc-card cc-form" aria-labelledby="quality-objective-form-heading">
          <h4 id="quality-objective-form-heading">{original ? "Revise objective plan" : "New quality objective"}</h4>
          <form className="cc-form" onSubmit={event => {
            event.preventDefault();
            setOwnerSearch(String(new FormData(event.currentTarget).get("owner_search")).trim());
          }}><label>Find responsible person<input name="owner_search" maxLength={120} type="search" disabled={saving} /></label>
            <button type="submit" className="cc-secondary" disabled={saving}>Search people</button></form>
          {!owners && <p role="status">Loading people…</p>}
          {owners && !owners.items && <p role="alert">Responsible people could not be loaded.</p>}
          <form className="cc-form" aria-label="Quality objective plan" onSubmit={planSubmit}>
            <div className="cc-form-grid">
              {!original && <label>Objective code<input name="code" maxLength={32} required disabled={saving} /></label>}
              <label>Objective title<input name="title" maxLength={160} required defaultValue={original?.title} disabled={saving} /></label>
              <label>Indicator<input name="indicator" maxLength={160} required defaultValue={original?.indicator} disabled={saving} /></label>
              <label>Measurement unit<input name="measurement_unit" maxLength={32} required defaultValue={original?.measurement_unit} disabled={saving} /></label>
              <label>Baseline<input type="number" step=".0001" name="baseline" required defaultValue={original?.baseline} disabled={saving} /></label>
              <label>Target<input type="number" step=".0001" name="target" required defaultValue={original?.target} disabled={saving} /></label>
              <label>Target direction<select name="direction" defaultValue={original?.direction ?? "at_least"} disabled={saving}>
                <option value="at_least">At least</option><option value="at_most">At most</option></select></label>
              <label>Target date<input type="date" name="due_on" required defaultValue={original?.due_on} disabled={saving} /></label>
              <label>Responsible person<select name="owner_user_id" required defaultValue={original?.owner_user_id ?? ""}
                disabled={saving || !owners?.items} key={ownerSearch}>
                <option value="" disabled>Choose a person</option>
                {original && !owners?.items?.some(row => row.user_id === original.owner_user_id) &&
                  <option value={original.owner_user_id}>{original.owner_name}</option>}
                {owners?.items?.map(owner => <option key={owner.user_id} value={owner.user_id}>{owner.display_name}</option>)}
              </select></label>
              {original && <label>Plan status<select name="status" defaultValue={original.status} disabled={saving}>
                <option value="active">Active</option><option value="retired">Retired</option></select></label>}
            </div>
            {Object.entries(fields).map(([key, label]) => <label key={key}>{label}
              <textarea name={key} required rows={2} maxLength={1200} defaultValue={original?.[key as keyof typeof fields]} disabled={saving} />
            </label>)}
            <div className="cc-actions"><button className="cc-primary" type="submit" disabled={saving || !owners?.items}>Save plan</button>
              <button className="cc-secondary" type="button" disabled={saving} onClick={() => changeEditor(null)}>Cancel</button></div>
          </form>
        </section>}
        <div className="cc-split cc-employee-workspace-grid">
          <section className="cc-card cc-form" aria-label="Browse objectives">
            <h4>Objectives in this unit</h4>
            {!plans.length && <p>No objectives in this view.</p>}
            <ul className="cc-person-list">{plans.map(plan => <li key={plan.objective_id}>
              <button type="button" className="cc-pick" aria-pressed={selected?.objective_id === plan.objective_id} disabled={busy || !!editor}
                onClick={() => { setSelectedId(plan.objective_id); setMeasureOffset(0); setPlanOffset(0); setShowHistory(false); }}>
                <span><strong>{plan.title}</strong><small>{plan.code} · {plan.status === "active" ? "Active" : "Retired"}</small></span>
              </button>
            </li>)}</ul>
            <Pagination offset={offset} hasMore={current.page.has_more} pending={busy || !!editor}
              onChange={value => { setOffset(value); setMeasureOffset(0); setPlanOffset(0); setShowHistory(false); }} />
          </section>
          {selected && <section className="cc-card cc-form" aria-labelledby="quality-objective-detail">
            <h4 id="quality-objective-detail">{selected.title}</h4><p>Plan version {selected.row_version}</p>
            <PlanDetails plan={selected} />
            <div className="cc-actions">
              {current.page.can_manage && <button type="button" className="cc-secondary" disabled={busy || !!editor}
                onClick={() => changeEditor({ kind: "plan", original: selected })}>Revise plan</button>}
              {current.page.can_manage && selected.status === "active" && <button type="button" className="cc-primary" disabled={busy || !!editor}
                onClick={() => changeEditor({ kind: "measurement", plan: selected, id: crypto.randomUUID() })}>Record measurement</button>}
              <button type="button" className="cc-secondary" aria-expanded={showHistory} onClick={() => setShowHistory(value => !value)}>Plan history</button>
            </div>
            {editor?.kind === "measurement" && <form className="cc-form" aria-label="Record objective measurement" onSubmit={measureSubmit}>
              <label>Measurement date<input type="date" name="measured_on" max={today()} defaultValue={today()} required disabled={saving} /></label>
              <label>Measured value<input type="number" name="value" step=".0001" required disabled={saving} /></label>
              <label>Source or notes <span>(optional)</span><textarea name="notes" maxLength={1200} rows={2} disabled={saving} /></label>
              <div className="cc-actions"><button type="submit" className="cc-primary" disabled={saving}>Save measurement</button>
                <button type="button" className="cc-secondary" disabled={saving} onClick={() => changeEditor(null)}>Cancel</button></div>
            </form>}
            <section className="cc-form" aria-labelledby="objective-measurements">
              <h5 id="objective-measurements">Measurements</h5>
              {!measurements && <p role="status">Loading measurements…</p>}
              {(measurements?.error || measurements?.page?.items.some(row => row.unit_id !== unitId || row.objective_id !== selected.objective_id)) && <p role="alert">Measurements could not be verified.</p>}
              {measurements?.page && !measurements.page.items.length && <p>No measurements recorded.</p>}
              <ul className="cc-training-list">{measurements?.page?.items.filter(row => row.unit_id === unitId && row.objective_id === selected.objective_id).map(row => <li key={row.id}>
                <div><strong>{row.value} {row.measurement_unit} · {row.target_met ? "Target met" : "Target not met"}</strong>
                  <small>{row.measured_on} · Plan {row.plan_version} · {relation(row.direction)} {row.target} {row.measurement_unit}</small>
                  {row.notes && <small className="cc-training-description">{row.notes}</small>}</div>
              </li>)}</ul>
              <Pagination offset={measureOffset} hasMore={measurements?.page?.has_more} pending={busy} onChange={setMeasureOffset} />
            </section>
            {showHistory && <section className="cc-form" aria-label="Objective plan history">
              {!versions && <p role="status">Loading plan history…</p>}
              {versions?.error && <p role="alert">Plan history could not be loaded.</p>}
              {versions?.page?.items.filter(row => row.unit_id === unitId && row.objective_id === selected.objective_id).map(row => <details key={row.id}>
                <summary>Version {row.row_version} · {row.title}</summary><PlanDetails plan={row} />
              </details>)}
              <Pagination offset={planOffset} hasMore={versions?.page?.has_more} pending={busy} onChange={setPlanOffset} />
            </section>}
          </section>}
        </div>
      </>}
    </>}
  </section>;
}
