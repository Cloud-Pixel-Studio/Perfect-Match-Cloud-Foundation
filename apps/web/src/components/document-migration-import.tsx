"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import type { InventoryRow } from "../lib/document-migration-inventory";
import { DocumentImportResponseError, GuideAccessError, importedDocumentTypes, isDocumentImportAccessLost, requestDocumentImport,
  type DocumentImportDraft, type GuideRecord, type ImportedDocumentType, type ImportReceipt } from "../lib/guided-journey-data";
import type { ProjectContext } from "../lib/qms-projects";
import { DocumentMigrationFiles } from "./document-migration-files";
import { DocumentMigrationReconciliation } from "./document-migration-reconciliation";

type Props = {
  context: ProjectContext;
  destinationLabel: string;
  rows: InventoryRow[];
  processes: GuideRecord[];
  onBusy: (busy: boolean) => void;
  onAccessLost: () => void;
};

function csrf() {
  try {
    return decodeURIComponent(document.cookie.split("; ").find(item => item.startsWith("pm_csrf="))?.slice(8) ?? "");
  } catch {
    return "";
  }
}

export function DocumentMigrationImport({ context, destinationLabel, rows, processes, onBusy, onAccessLost }: Props) {
  const [origin, setOrigin] = useState("");
  const [documentType, setDocumentType] = useState<ImportedDocumentType | "">("");
  const [mapping, setMapping] = useState(new Map<string, string>());
  const [draft, setDraft] = useState<DocumentImportDraft | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const [lookupId, setLookupId] = useState("");
  const [receipt, setReceipt] = useState<ImportReceipt | null>(null);
  const [busy, setBusy] = useState(false);
  const [receiptBusy, setReceiptBusy] = useState<"files" | "reconciliation" | null>(null);
  const [problem, setProblem] = useState("");
  const request = useRef<AbortController | null>(null);
  const stage = useRef<HTMLHeadingElement>(null);
  const reviewButton = useRef<HTMLButtonElement>(null);
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (draft || receipt) stage.current?.focus();
  }, [draft, receipt]);

  const sources = [...new Set(rows.map(row => row.source_process))];
  const mappings = sources.map(source => ({ source, process: processes.find(item => item.id === mapping.get(source)) }));

  function prepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!rows.length || !origin.trim() || !documentType || mappings.some(item => !item.process)) return;
    setProblem("");
    setDraft({ batch_id: crypto.randomUUID(), source_system: origin.trim(), rows: rows.map(row => ({
      process_id: mapping.get(row.source_process)!, code: row.document_code, title: row.title, document_type: documentType,
      source_id: row.source_id, source_revision: row.source_revision, source_process: row.source_process,
    })) });
  }

  async function send(command: { draft: DocumentImportDraft } | { batchId: string }) {
    if (request.current || receiptBusy) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    onBusy(true);
    setProblem("");
    setReceipt(null);
    const posting = "draft" in command;
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]);
      const result = await requestDocumentImport(context, posting ? { ...command, csrf: csrf() } : command, signal);
      if (controller.signal.aborted) return;
      setDraft(null);
      setUncertain(false);
      setReceipt(result);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (isDocumentImportAccessLost(error)) {
        onAccessLost();
      } else if (error instanceof DocumentImportResponseError && error.status === 409 && posting) {
        setProblem("The batch conflicts with destination records or source provenance. Review the CSV and choose a new preview.");
        setDraft(null);
      } else if (error instanceof GuideAccessError && error.status === 422 && !uncertain) {
        setProblem(posting ? "The batch contains unsupported values. Review your CSV and source name." : "Enter a valid batch ID.");
        if (posting) setDraft(null);
      } else if (error instanceof DocumentImportResponseError && error.status === 404 && !posting) {
        setProblem("No receipt is available under this batch ID for your account in this unit.");
      } else {
        if (posting) setUncertain(true);
        setProblem(posting ? "The outcome could not be confirmed. Retry the same batch or look up its receipt using the batch ID."
          : "The receipt could not be verified. Try again.");
      }
    } finally {
      request.current = null;
      if (!controller.signal.aborted) {
        setBusy(false);
        onBusy(false);
      }
    }
  }

  return <section className="guide-import" aria-labelledby="guide-import-heading" aria-busy={busy}>
    <h5 id="guide-import-heading">Import document drafts</h5>
    {receipt ? <div className="cc-form">
      <h6 ref={stage} tabIndex={-1}>Import receipt</h6>
      <p role="status">{receipt.entries.length} {receipt.entries.length === 1 ? "document draft" : "document drafts"} recorded in this batch. Files and approvals follow the document workflow.</p>
      <p>Batch ID <code>{receipt.batch_id}</code></p>
      <details><summary>View source records and draft IDs</summary>
        <ul>{receipt.entries.map(entry => <li key={entry.document_id}><strong>{entry.source_id} · {entry.source_revision}</strong>
          <small>{entry.source_system} · {entry.source_process}</small><small>Document ID {entry.document_id}</small></li>)}</ul>
      </details>
      <DocumentMigrationFiles key={`files:${receipt.batch_id}`} context={context} receipt={receipt}
        disabled={busy || receiptBusy === "reconciliation"} readCsrf={csrf}
        onBusy={active => { setReceiptBusy(active ? "files" : null); onBusy(active); }} onAccessLost={onAccessLost} />
      <DocumentMigrationReconciliation key={`reconciliation:${receipt.batch_id}`} context={context} receipt={receipt}
        disabled={busy || receiptBusy === "files"} readCsrf={csrf}
        onBusy={active => { setReceiptBusy(active ? "reconciliation" : null); onBusy(active); }} onAccessLost={onAccessLost} />
    </div> : draft ? <div className="cc-form">
      <h6 ref={stage} tabIndex={-1}>Confirm the batch</h6>
      <p><strong>{rows.length} {rows.length === 1 ? "document draft" : "document drafts"}</strong> · {destinationLabel} · {importedDocumentTypes[draft.rows[0].document_type]}</p>
      <p>Source system <strong>{draft.source_system}</strong></p>
      <ul>{mappings.map(({ source, process }) => <li key={source}>{source} → {process?.code} · {process?.name}</li>)}</ul>
      <p>Save this batch ID to recover the receipt if the connection is interrupted. <code>{draft.batch_id}</code></p>
      <p>The drafts need files and the usual document review. A conflict cancels the entire batch.</p>
      <div className="cc-actions">
        <button type="button" className="primary-action" disabled={busy} onClick={() => void send({ draft })}>{uncertain ? "Retry same batch" : "Create document drafts"}</button>
        {!uncertain && <button type="button" className="secondary-action" disabled={busy} onClick={() => {
          setDraft(null);
          requestAnimationFrame(() => reviewButton.current?.focus());
        }}>Edit mapping</button>}
      </div>
    </div> : rows.length > 0 && <form className="cc-form" onSubmit={prepare}>
      <p>Map each source process to an active process in {destinationLabel}. Choose one document type for this batch.</p>
      <label>Source system<input required maxLength={80} value={origin} onChange={event => setOrigin(event.target.value)} /></label>
      <label>Document type for this batch<select required value={documentType} onChange={event => setDocumentType(event.target.value as typeof documentType)}>
        <option value="">Choose a document type</option>
        {Object.entries(importedDocumentTypes).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></label>
      {sources.map(source => <label key={source}>Destination for {source}
        <select required value={mapping.get(source) ?? ""} onChange={event => {
          const process = event.target.value;
          setMapping(previous => new Map(previous).set(source, process));
        }}>
          <option value="">Choose an active process</option>
          {processes.map(process => <option key={process.id} value={process.id}>{process.code} · {process.name}</option>)}
        </select>
      </label>)}
      <button className="primary-action" type="submit" ref={reviewButton}>Review {rows.length} {rows.length === 1 ? "draft" : "drafts"}</button>
    </form>}
    {busy && <p role="status">Verifying the batch with the selected unit…</p>}
    {problem && <p role="alert" className="denied-state">{problem}</p>}
    {(!draft || uncertain) && <details className="guide-import-lookup">
      <summary>Find an import receipt</summary>
      <form className="cc-form" onSubmit={event => { event.preventDefault(); void send({ batchId: lookupId.trim().toLowerCase() }); }}>
        <label>Batch ID<input required maxLength={36} value={lookupId} onChange={event => setLookupId(event.target.value)} /></label>
        <button type="submit" className="secondary-action compact-action" disabled={busy || receiptBusy !== null}>Find receipt</button>
      </form>
    </details>}
  </section>;
}
