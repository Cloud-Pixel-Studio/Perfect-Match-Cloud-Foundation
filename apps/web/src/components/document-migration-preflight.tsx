"use client";

import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { compareMigrationDestination, inventoryByteLimit, inventoryTemplate, reviewDocumentInventory, type InventoryResult } from "../lib/document-migration-inventory";
import { documentImportLimit, GuideAccessError, loadMigrationDestination, type GuideRecord } from "../lib/guided-journey-data";
import type { ProjectContext } from "../lib/qms-projects";
import { DocumentMigrationImport } from "./document-migration-import";
import { RecordWorkspaceSkeleton } from "./record-workspace-skeleton";

const previewLimit = 8;

const processLabels = {
  active: "Active process code matches", archived: "Matching process is archived", ambiguous: "More than one process matches",
  missing: "Process code not found in this unit", unchecked: "Process code not verified in this unit",
};
const documentLabels = {
  existing: "Document code already exists in this unit", no_unit_match: "No matching document code in this unit",
  unchecked: "Document code not verified in this unit",
};
type DestinationResult = { kind: "loading" } | { kind: "error"; message: string }
  | { kind: "checked"; rows: ReturnType<typeof compareMigrationDestination>; limited: boolean; processes: GuideRecord[] };

export function DocumentMigrationPreflight({ context, canCheckDestination, canImportDocuments, destinationLabel, onImportBusy }: {
  context: ProjectContext; canCheckDestination: boolean; canImportDocuments: boolean; destinationLabel: string; onImportBusy: (busy: boolean) => void;
}) {
  const [result, setResult] = useState<InventoryResult | null>(null);
  const [reading, setReading] = useState(false);
  const [selectionVersion, setSelectionVersion] = useState(0);
  const currentRead = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const [destination, setDestination] = useState<DestinationResult | null>(null);
  const [importBusy, setImportBusy] = useState(false);
  const [importAccessLost, setImportAccessLost] = useState(false);
  const destinationRequest = useRef<AbortController | null>(null);
  useEffect(() => () => destinationRequest.current?.abort(), []);
  useEffect(() => () => onImportBusy(false), [onImportBusy]);

  function updateImportBusy(busy: boolean) {
    setImportBusy(busy);
    onImportBusy(busy);
  }

  function resetReview() {
    currentRead.current += 1;
    setSelectionVersion(version => version + 1);
    destinationRequest.current?.abort();
    setDestination(null);
    setResult(null);
    setReading(false);
  }

  function clearPreview() {
    if (fileInput.current) fileInput.current.value = "";
    resetReview();
  }

  async function chooseFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    resetReview();
    const selection = currentRead.current;
    if (!file) return;
    if (!file.name.toLowerCase().endsWith(".csv") || file.size > inventoryByteLimit) {
      setReading(false);
      setResult({ error: "Choose a CSV file of 256 KB or less." });
      return;
    }

    setReading(true);
    let reviewed: InventoryResult;
    try {
      const data = await file.arrayBuffer();
      const csv = new TextDecoder("utf-8", { fatal: true }).decode(data);
      reviewed = reviewDocumentInventory(csv);
    } catch {
      reviewed = { error: "Read the file again or save it as UTF-8 CSV." };
    }
    if (currentRead.current === selection) {
      setResult(reviewed);
      setReading(false);
    }
  }

  async function checkDestination() {
    if (!canCheckDestination || !result || "error" in result || !result.valid.length) return;
    destinationRequest.current?.abort();
    const controller = new AbortController();
    destinationRequest.current = controller;
    setDestination({ kind: "loading" });
    try {
      const index = await loadMigrationDestination(context, controller.signal);
      if (controller.signal.aborted) return;
      const rows = compareMigrationDestination(result.valid, index);
      setDestination({ kind: "checked", rows, limited: index.documents.limited || index.processes.limited,
        processes: index.processes.records.filter(process => process.state === "active") });
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof GuideAccessError && (error.status === 401 || error.status === 409)) {
        clearPreview();
        setDestination({ kind: "error", message: "The session or unit changed. Verify your access before reopening the inventory." });
      } else if (error instanceof GuideAccessError && error.status === 403) {
        setDestination({ kind: "error", message: "Destination checks require project management, process read and document read access in this unit." });
      } else setDestination({ kind: "error", message: "The destination could not be checked. Try again to reload its records." });
    }
  }

  const checked = destination?.kind === "checked" ? destination : null;
  const valid = result && "valid" in result ? result.valid : [];
  const duplicateCodes = new Set(valid.map(row => row.document_code.toLowerCase())).size !== valid.length;
  const hasConflicts = checked?.rows.some(row => row.document === "existing");
  const importBlock = result && "valid" in result && !result.issues.length && !duplicateCodes && checked
    && !hasConflicts && valid.length <= documentImportLimit && checked.processes.length > 0;
  const issuesAtDestination = checked?.rows.filter(row => row.needsReview).length ?? 0;
  const previewRows = checked ? [...checked.rows].sort((a, b) => Number(b.needsReview) - Number(a.needsReview))
    .map(row => ({ ...row, finding: `${processLabels[row.process]} · ${documentLabels[row.document]}` }))
    : result && "valid" in result ? result.valid.map(row => ({ ...row, finding: null })) : [];

  return <section className="guide-inventory cc-card cc-form" aria-labelledby="document-inventory-heading">
    <h5 id="document-inventory-heading">Check a document inventory</h5>
    {importAccessLost ? <p className="denied-state" role="alert">The session or import access could not be verified. Refresh the guide and verify your access before recovering a batch.</p> : <>
    <p id="document-inventory-help">Use a UTF-8 CSV with up to 500 rows and a 256 KB limit. The preview stays in this browser until you clear it or leave the step.</p>
    <div className="cc-actions">
      <a className="secondary-action compact-action" download="document-migration-template.csv"
        href={`data:text/csv;charset=utf-8,${encodeURIComponent(inventoryTemplate)}`}>Download CSV template</a>
      {(result || reading) && <button className="secondary-action compact-action" type="button" disabled={importBusy} onClick={clearPreview}>Clear preview</button>}
    </div>
    <label htmlFor="document-inventory-file">Document inventory CSV</label>
    <input ref={fileInput} id="document-inventory-file" type="file" accept=".csv,text/csv" aria-describedby="document-inventory-help" disabled={importBusy} onChange={chooseFile} />
    {reading && <p role="status">Checking inventory…</p>}
    {result && ("error" in result ? <p className="denied-state" role="alert">{result.error}</p> : <>
      <p role="status">{result.total} rows checked · {result.valid.length} valid · {result.issues.length} need attention</p>
      {result.issues.length > 0 && <ul aria-label="Inventory issues">{result.issues.slice(0, previewLimit).map(issue => (
        <li key={issue.number}><strong>Record {issue.number}</strong> · {issue.messages.join(" ")}</li>
      ))}</ul>}
      {canCheckDestination && result.valid.length > 0 && <div className="cc-actions"><button type="button" className="primary-action compact-action"
        disabled={destination?.kind === "loading" || importBusy} onClick={() => void checkDestination()}>{checked ? "Refresh destination check" : "Check destination unit"}</button></div>}
      {destination?.kind === "loading" && <RecordWorkspaceSkeleton label="Checking destination records" />}
      {checked && <p role="status">{checked.rows.length} rows compared · {issuesAtDestination} need destination review{checked.limited ? " · Partial destination scan" : ""}</p>}
      {previewRows.length > 0 && <ul aria-label="Valid inventory rows">{previewRows.slice(0, previewLimit).map(row => (
        <li key={row.number}><strong>{row.document_code} · {row.source_revision}</strong> · {row.title}
          <small>Source {row.source_id} · Process {row.source_process}</small>
          {row.finding && <small>{row.finding}</small>}</li>
      ))}</ul>}
      {(result.issues.length > previewLimit || result.valid.length > previewLimit) && <p>Showing the first {previewLimit} entries in each list.</p>}
      <p>{canCheckDestination ? "Document codes are unique across the company. This check covers the selected unit and cannot clear a code for import."
        : "Destination checks require verified process and document read access in this unit."}</p>
    </>)}
    {destination?.kind === "error" && <p className="denied-state" role="alert">{destination.message}</p>}
    {canImportDocuments && checked && !importBlock && <p>To import, use a clean CSV with up to {documentImportLimit} rows,
      unique document codes, no known destination conflicts and at least one active destination process.</p>}
    {canImportDocuments && <DocumentMigrationImport key={`${selectionVersion}:${checked !== null}`} context={context}
      destinationLabel={destinationLabel} rows={importBlock ? valid : []} processes={checked?.processes ?? []}
      onBusy={updateImportBusy} onAccessLost={() => { clearPreview(); setImportAccessLost(true); }} />}
    </>}
  </section>;
}
