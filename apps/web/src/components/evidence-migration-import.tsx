"use client";

import { useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { inventoryByteLimit } from "../lib/document-migration-inventory";
import { evidenceInventoryTemplate, evidenceSourceLabel, parseEvidenceInventory, type EvidenceInventory } from "../lib/evidence-migration-inventory";
import {
  DocumentImportResponseError, evidenceControlPageSize, GuideAccessError, isDocumentImportAccessLost,
  loadEvidenceImportControls, loadEvidenceImportSlots, requestEvidenceImport,
  type EvidenceImportBatch, type EvidenceImportReceipt, type GuideRecord,
} from "../lib/guided-journey-data";
import type { ProjectContext } from "../lib/qms-projects";
import { RecordWorkspaceSkeleton } from "./record-workspace-skeleton";

type Props = {
  context: ProjectContext;
  unitName: string;
  disabled: boolean;
  onBusy: (active: boolean) => void;
  onAccessLost: (status: number) => void;
};

function csrf() {
  try {
    return decodeURIComponent(document.cookie.split("; ").find(item => item.startsWith("pm_csrf="))?.slice(8) ?? "");
  } catch {
    return "";
  }
}

export function EvidenceMigrationImport({ context, unitName, disabled, onBusy, onAccessLost }: Props) {
  const [search, setSearch] = useState("");
  const [controls, setControls] = useState<(Awaited<ReturnType<typeof loadEvidenceImportControls>> & { search: string; offset: number }) | null>(null);
  const [control, setControl] = useState<GuideRecord | null>(null);
  const [slots, setSlots] = useState<Awaited<ReturnType<typeof loadEvidenceImportSlots>> | null>(null);
  const [inventory, setInventory] = useState<EvidenceInventory | null>(null);
  const [source, setSource] = useState("");
  const [mapping, setMapping] = useState(new Map<string, string>());
  const [draft, setDraft] = useState<EvidenceImportBatch | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const [receipt, setReceipt] = useState<EvidenceImportReceipt | null>(null);
  const [lookup, setLookup] = useState("");
  const [busy, setBusy] = useState(false);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState("");
  const selection = useRef(0);
  const request = useRef<AbortController | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const reviewButton = useRef<HTMLButtonElement>(null);
  const loadButton = useRef<HTMLButtonElement>(null);
  const pendingFocus = useRef<"heading" | "review" | "load" | null>(null);
  useEffect(() => () => {
    selection.current += 1;
    request.current?.abort();
  }, []);
  useLayoutEffect(() => {
    const target = pendingFocus.current;
    if (busy || !target) return;
    pendingFocus.current = null;
    if (target === "heading") heading.current?.focus();
    else if (target === "review") reviewButton.current?.focus();
    else loadButton.current?.focus();
  }, [busy, draft, receipt]);

  const sourceRows = inventory && "rows" in inventory ? inventory.rows : [];
  const targets = new Set(slots?.eligible.map(item => item.id));
  const validMapping = sourceRows.length > 0 && sourceRows.every(row => targets.has(mapping.get(row.source_id) ?? ""))
    && new Set(sourceRows.map(row => mapping.get(row.source_id))).size === sourceRows.length;

  async function run(action: (signal: AbortSignal) => Promise<void>, write = false) {
    if (disabled || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError("");
    if (write) onBusy(true);
    try {
      await action(AbortSignal.any([controller.signal, AbortSignal.timeout(25000)]));
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof GuideAccessError && isDocumentImportAccessLost(cause)) onAccessLost(cause.status);
      else if (cause instanceof DocumentImportResponseError && cause.status === 404) {
        setError("No receipt was found for this batch and account in the selected unit.");
      } else if (cause instanceof DocumentImportResponseError && cause.status === 409 && write) {
        setDraft(null);
        setUncertain(false);
        setError("A draft changed or source evidence already exists. Refresh the draft list and review the mapping.");
      } else if (cause instanceof GuideAccessError && cause.status === 422) {
        setError(write ? "Check the source labels, summary and mapping." : "Enter a valid batch ID.");
        if (write && !uncertain) setDraft(null);
      } else if (write) {
        setUncertain(true);
        setError("The import could not be confirmed. Retry the same batch or find its receipt by ID.");
      } else setError("The evidence import information could not be verified. Try again.");
    } finally {
      request.current = null;
      if (!controller.signal.aborted) {
        setBusy(false);
        if (write) onBusy(false);
      }
    }
  }

  function resetMapping() {
    setSlots(null);
    setMapping(new Map());
  }

  async function findControls(filter: string, offset = 0) {
    await run(async signal => {
      setControls(null);
      setControl(null);
      resetMapping();
      const results = await loadEvidenceImportControls(context, filter, offset, signal);
      setControls({ ...results, search: filter, offset });
    });
  }

  async function chooseControl(candidate: GuideRecord | null) {
    await run(async signal => {
      setControl(candidate);
      resetMapping();
      if (candidate) setSlots(await loadEvidenceImportSlots(context, candidate.id, signal));
    });
  }

  async function chooseInventory(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    const version = ++selection.current;
    setInventory(null);
    setMapping(new Map());
    setError("");
    if (!file || !/\.csv$/i.test(file.name) || file.size > inventoryByteLimit) {
      setReading(false);
      if (file) setInventory({ error: "Choose a CSV of 256 KB or less." });
      return;
    }
    setReading(true);
    let result: EvidenceInventory;
    try {
      result = parseEvidenceInventory(new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer()));
    } catch {
      result = { error: "Read the evidence CSV again or save it as UTF-8." };
    }
    if (version !== selection.current) return;
    setInventory(result);
    setReading(false);
  }

  function prepare(event: FormEvent) {
    event.preventDefault();
    if (!control || !validMapping || !evidenceSourceLabel(source.trim(), 80)) return;
    setError("");
    pendingFocus.current = "heading";
    setDraft({ batch_id: crypto.randomUUID(), control_instance_id: control.id, source_system: source.trim(),
      rows: sourceRows.map(row => ({ ...row, evidence_id: mapping.get(row.source_id)! })) });
  }

  function displayReceipt(result: EvidenceImportReceipt) {
    pendingFocus.current = "heading";
    setReceipt(result);
    setDraft(null);
    setUncertain(false);
    setInventory(null);
    resetMapping();
  }

  async function send() {
    if (!draft) return;
    await run(async signal => displayReceipt(await requestEvidenceImport(context, { batch: draft, csrf: csrf() }, signal)), true);
  }

  return <section className="guide-inventory guide-evidence-import cc-card cc-form" aria-labelledby="evidence-import-heading" aria-busy={busy}>
    <h5 id="evidence-import-heading">Import control evidence</h5>
    {busy && <RecordWorkspaceSkeleton label="Verifying evidence import information" />}
    {error && <p className="denied-state" role="alert">{error}</p>}
    {receipt ? <>
      <h6 ref={heading} tabIndex={-1}>Evidence import receipt</h6>
      <p role="status">{receipt.entries.length} {receipt.entries.length === 1 ? "evidence draft" : "evidence drafts"} updated. Submit the evidence for independent review in Controls &amp; evidence.</p>
      <p>Batch ID <code>{receipt.batch_id}</code></p>
      <details><summary>View imported evidence</summary><ul aria-label="Imported evidence">
        {receipt.entries.map(item => <li key={item.evidence_id}><strong>{item.source_id}</strong> · {item.source_control}
          <small>{item.source_system} · Evidence ID {item.evidence_id}</small></li>)}
      </ul><p>Implementation ID <code>{receipt.control_instance_id}</code></p></details>
      <div className="cc-actions"><button type="button" className="secondary-action compact-action" disabled={busy || disabled} onClick={() => {
        pendingFocus.current = "load";
        setReceipt(null); setControl(null);
      }}>Start another import</button></div>
    </> : draft ? <>
      <h6 ref={heading} tabIndex={-1}>Confirm evidence import</h6>
      <p>{unitName} · {control?.code} · {control?.name}</p>
      <p>Source system <strong>{draft.source_system}</strong></p>
      <ul aria-label="Evidence mapping for confirmation">{draft.rows.map(row => (
        <li key={row.source_id}><strong>{row.source_id}</strong> · {row.source_control}
          <small>Destination {slots?.eligible.find(slot => slot.id === row.evidence_id)?.name}</small></li>
      ))}</ul>
      <p>Save the batch ID to recover your receipt. <code>{draft.batch_id}</code></p>
      <p>All selected drafts are updated together. Review and approval take place in Controls &amp; evidence.</p>
      <div className="cc-actions">
        <button type="button" className="primary-action compact-action" disabled={busy || disabled} onClick={() => void send()}>
          {uncertain ? "Retry same evidence import" : "Import evidence drafts"}</button>
        {!uncertain && <button type="button" className="secondary-action compact-action" disabled={busy || disabled} onClick={() => {
          pendingFocus.current = "review";
          setDraft(null);
        }}>Edit evidence mapping</button>}
      </div>
    </> : <>
      <p>Map source evidence summaries to unused drafts for an active control implementation.</p>
      <form className="cc-form" onSubmit={event => { event.preventDefault(); void findControls(search.trim()); }}>
        <label htmlFor="evidence-control-search">Find a control by code or name</label>
        <input id="evidence-control-search" value={search} maxLength={160} disabled={busy || disabled} onChange={event => setSearch(event.target.value)} />
        <div className="cc-actions"><button type="submit" ref={loadButton} className="secondary-action compact-action" disabled={busy || disabled}>Find controls</button></div>
      </form>
      {controls && <>
        <label htmlFor="evidence-control-destination">Control implementation</label>
        <select id="evidence-control-destination" value={control?.id ?? ""} disabled={busy || disabled} onChange={event =>
          void chooseControl(controls.rows.find(candidate => candidate.id === event.target.value) ?? null)}>
          <option value="">{controls.rows.length ? "Choose an implementation" : "No matching active implementations on this page"}</option>
          {controls.rows.map(row => <option key={row.id} value={row.id}>{row.code} · {row.name}</option>)}
        </select>
        {(controls.limited || controls.offset > 0) && <div className="cc-actions">
          <button type="button" className="secondary-action compact-action" disabled={busy || disabled || controls.offset === 0}
            onClick={() => void findControls(controls.search, Math.max(0, controls.offset - evidenceControlPageSize))}>Previous controls</button>
          <button type="button" className="secondary-action compact-action" disabled={busy || disabled || !controls.limited}
            onClick={() => void findControls(controls.search, controls.offset + evidenceControlPageSize)}>Next controls</button>
        </div>}
      </>}
      {control && !busy && <div className="cc-actions"><button type="button" className="secondary-action compact-action" disabled={disabled} onClick={() => void chooseControl(control)}>Refresh evidence drafts</button></div>}
      {slots && <>
        {slots.limited && <p>The selector shows eligible drafts among the first 200 requirements.</p>}
        {slots.eligible.length === 0 ? <p role="status">This implementation has no unused evidence drafts in the retrieved requirements.</p> :
          <form className="cc-form" onSubmit={prepare}>
            <div className="cc-actions"><a className="secondary-action compact-action" download="evidence-migration-template.csv"
              href={`data:text/csv;charset=utf-8,${encodeURIComponent(evidenceInventoryTemplate)}`}>Download evidence CSV template</a></div>
            <label htmlFor="evidence-import-csv">Source evidence CSV</label>
            <input id="evidence-import-csv" type="file" accept=".csv,text/csv" disabled={busy || disabled} onChange={chooseInventory} />
            <p>Use a UTF-8 CSV with up to 50 records and 256 KB. Rows stay in the browser until you confirm.</p>
            {reading && <p role="status">Checking the evidence CSV…</p>}
            {inventory && "error" in inventory && <p className="denied-state" role="alert">{inventory.error}</p>}
            {sourceRows.length > 0 && <>
              <label htmlFor="evidence-source-system">Source system</label>
              <input id="evidence-source-system" value={source} maxLength={80} required disabled={busy || disabled} onChange={event => setSource(event.target.value)} />
              {sourceRows.length > slots.eligible.length && <p role="alert" className="denied-state">The implementation has fewer unused drafts than the CSV has records.</p>}
              <ol aria-label="Evidence records to map" className="guide-evidence-mapping">
                {sourceRows.map((row, index) => <li key={row.source_id}>
                  <strong>{row.source_id} · {row.source_control}</strong>
                  <details><summary>Read source summary</summary><p>{row.evidence_summary}</p></details>
                  <label htmlFor={`evidence-mapping-${index}`}>Destination for {row.source_id}</label>
                  <select id={`evidence-mapping-${index}`} required value={mapping.get(row.source_id) ?? ""} disabled={busy || disabled} onChange={event => {
                    const target = event.target.value;
                    setMapping(previous => new Map(previous).set(row.source_id, target));
                  }}>
                    <option value="">Choose an unused evidence draft</option>
                    {slots.eligible.map(slot => <option key={slot.id} value={slot.id}
                      disabled={[...mapping].some(([sourceId, target]) => sourceId !== row.source_id && target === slot.id)}>
                      {slot.sequence} · {slot.name}
                    </option>)}
                  </select>
                </li>)}
              </ol>
              <div className="cc-actions"><button ref={reviewButton} type="submit" className="primary-action compact-action"
                disabled={disabled || busy || !validMapping || !evidenceSourceLabel(source.trim(), 80)}>Review evidence mapping</button></div>
            </>}
          </form>}
      </>}
    </>}
    {(!draft || uncertain) && <details><summary>Find an evidence import receipt</summary>
      <form className="cc-form" onSubmit={event => {
        event.preventDefault();
        void run(async signal => displayReceipt(await requestEvidenceImport(context, { batchId: lookup.trim().toLowerCase() }, signal)));
      }}>
        <label htmlFor="evidence-import-lookup">Evidence batch ID</label>
        <input id="evidence-import-lookup" value={lookup} maxLength={36} required disabled={busy || disabled} onChange={event => setLookup(event.target.value)} />
        <div className="cc-actions"><button type="submit" className="secondary-action compact-action" disabled={busy || disabled}>Find evidence receipt</button></div>
      </form>
    </details>}
  </section>;
}
