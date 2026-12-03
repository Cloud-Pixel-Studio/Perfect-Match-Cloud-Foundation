"use client";

import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { inventoryByteLimit } from "../lib/document-migration-inventory";
import {
  parseSourceManifest, reconcileDocumentBatch, reconciliationLabels, sourceManifestTemplate,
  type CheckedSourceManifest, type DocumentReconciliation,
} from "../lib/document-migration-reconciliation";
import { DocumentImportResponseError, isDocumentImportAccessLost, loadDocumentImportFiles, type ImportReceipt } from "../lib/guided-journey-data";
import { reviewLabels, reviewSubmission, submitMigrationReview, type ReviewSubmission, type ReviewView } from "../lib/document-migration-review";
import type { ProjectContext } from "../lib/qms-projects";
import { RecordWorkspaceSkeleton } from "./record-workspace-skeleton";
import { DocumentMigrationBulkPdfs } from "./document-migration-bulk-pdfs";
import { migrationSha256 } from "../lib/document-migration-bulk-pdfs";

type Props = {
  context: ProjectContext;
  receipt: ImportReceipt;
  disabled: boolean;
  readCsrf: () => string;
  onBusy: (busy: boolean) => void;
  onAccessLost: () => void;
};

function downloadReport(report: DocumentReconciliation) {
  const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `document-reconciliation-${report.batch_id}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function DocumentMigrationReconciliation({ context, receipt, disabled, readCsrf, onBusy, onAccessLost }: Props) {
  const [manifest, setManifest] = useState<CheckedSourceManifest | { error: string } | null>(null);
  const [report, setReport] = useState<DocumentReconciliation | null>(null);
  const [reading, setReading] = useState(false);
  const [checking, setChecking] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [error, setError] = useState("");
  const [pending, setPending] = useState<ReviewSubmission | null>(null);
  const [submitted, setSubmitted] = useState<ReviewView | null>(null);
  const selection = useRef(0);
  const request = useRef<AbortController | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const resultHeading = useRef<HTMLHeadingElement>(null);
  const acknowledged = useRef<HTMLParagraphElement>(null);
  useEffect(() => () => {
    selection.current += 1;
    request.current?.abort();
  }, []);
  useEffect(() => {
    if (report) resultHeading.current?.focus();
  }, [report]);
  useEffect(() => {
    if (submitted) acknowledged.current?.focus();
  }, [submitted]);

  async function chooseManifest(event: ChangeEvent<HTMLInputElement>) {
    if (request.current) return;
    const file = event.currentTarget.files?.[0];
    const version = ++selection.current;
    setManifest(null);
    setReport(null);
    setPending(null);
    setSubmitted(null);
    setError("");
    if (!file || !/\.csv$/i.test(file.name) || file.size > inventoryByteLimit) {
      setReading(false);
      if (file) setError("Choose a CSV of 256 KB or less.");
      return;
    }
    setReading(true);
    try {
      const bytes = await file.arrayBuffer();
      const parsed = parseSourceManifest(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      if ("error" in parsed) {
        if (version === selection.current) setManifest(parsed);
      } else {
        const sha256 = await migrationSha256(bytes);
        if (version === selection.current) setManifest({ ...parsed, sha256 });
      }
    } catch {
      if (version === selection.current) setManifest({ error: "Read the file again or save it as UTF-8 CSV." });
    } finally {
      if (version === selection.current) setReading(false);
    }
  }

  function clearManifest() {
    selection.current += 1;
    setManifest(null);
    setReport(null);
    setPending(null);
    setSubmitted(null);
    setReading(false);
    setError("");
    if (input.current) {
      input.current.value = "";
      input.current.focus();
    }
  }

  async function compare(download = false) {
    if (disabled || bulkBusy || request.current || !manifest || "error" in manifest) return;
    const controller = new AbortController();
    request.current = controller;
    setReport(null);
    setError("");
    setChecking(true);
    onBusy(true);
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]);
      const files = await loadDocumentImportFiles(context, receipt, signal);
      if (controller.signal.aborted) return;
      const current = reconcileDocumentBatch(context, receipt, files, manifest, new Date().toISOString());
      setReport(current);
      if (download) downloadReport(current);
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (isDocumentImportAccessLost(cause)) onAccessLost();
      else setError("The comparison could not be verified. Try again to refresh the destination status.");
    } finally {
      request.current = null;
      if (!controller.signal.aborted) {
        setChecking(false);
        onBusy(false);
      }
    }
  }

  async function sendForReview() {
    if (disabled || bulkBusy || request.current || !report || report.summary.needs_review || !manifest || "error" in manifest) return;
    const submission = pending ?? reviewSubmission(receipt.batch_id, crypto.randomUUID(), manifest);
    const controller = new AbortController();
    request.current = controller;
    setChecking(true);
    onBusy(true);
    setPending(submission);
    setError("");
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]);
      const result = await submitMigrationReview(context, submission, readCsrf(), signal);
      if (controller.signal.aborted) return;
      setSubmitted(result);
      setPending(null);
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (isDocumentImportAccessLost(cause)) onAccessLost();
      else if (cause instanceof DocumentImportResponseError && cause.status < 500 && cause.status !== 408) {
        setPending(null);
        setError(cause.status === 409 ? "The destination changed or a review already exists. Refresh the comparison and check your reviews."
          : "The submission was rejected. Verify the comparison before sending it again.");
      } else setError("The submission could not be confirmed. Retry the same submission or check your reviews by batch ID.");
    } finally {
      request.current = null;
      if (!controller.signal.aborted) {
        setChecking(false);
        onBusy(false);
      }
    }
  }

  const differences = report?.rows.filter(row => row.findings.length > 0) ?? [];

  return <section className="guide-import-reconciliation cc-form" aria-labelledby="guide-reconciliation-heading" aria-busy={reading || checking}>
    <h6 id="guide-reconciliation-heading">Reconcile with the source</h6>
    <p id="guide-manifest-help">Use a UTF-8 CSV for this batch. Add each expected PDF’s SHA-256 and size in bytes. Leave both PDF fields blank when the source has no PDF. The CSV stays in this browser.</p>
    <div className="cc-actions">
      <a className="secondary-action compact-action" download="document-source-manifest.csv"
        href={`data:text/csv;charset=utf-8,${encodeURIComponent(sourceManifestTemplate)}`}>Download manifest template</a>
      {(manifest || reading || error) && <button className="secondary-action compact-action" type="button" disabled={bulkBusy || checking || disabled} onClick={clearManifest}>Clear manifest</button>}
    </div>
    <label htmlFor="guide-source-manifest">Source manifest CSV</label>
    <input ref={input} id="guide-source-manifest" type="file" accept=".csv,text/csv" aria-describedby="guide-manifest-help"
      disabled={bulkBusy || checking || disabled} onChange={chooseManifest} />
    {reading && <p role="status">Reading the source manifest…</p>}
    {(error || manifest && "error" in manifest) && <p role="alert" className="denied-state">{error || (manifest && "error" in manifest && manifest.error)}</p>}
    {checking && <RecordWorkspaceSkeleton label="Checking the latest migration status" />}
    {manifest && "rows" in manifest && manifest.rows.some(row => row.pdf) && <DocumentMigrationBulkPdfs key={manifest.sha256}
      context={context} receipt={receipt} manifest={manifest} disabled={checking || disabled} readCsrf={readCsrf}
      onBusy={active => { setBulkBusy(active); onBusy(active); }} onAccessLost={onAccessLost}
      onFilesChanged={() => { setReport(null); setError(""); }} />}
    {manifest && "rows" in manifest && !report && <div className="cc-actions">
      <button className="primary-action compact-action" type="button" disabled={bulkBusy || checking || disabled} onClick={() => void compare()}>Compare batch</button>
    </div>}
    {report && <>
      <h6 ref={resultHeading} tabIndex={-1}>Reconciliation results</h6>
      <p role="status">{report.summary.matched} records match · {report.summary.needs_review} need review</p>
      <dl className="guide-outputs guide-import-file-detail">
        <div><dt>Manifest records</dt><dd>{report.summary.source}</dd></div>
        <div><dt>Imported records</dt><dd>{report.summary.imported}</dd></div>
      </dl>
      {differences.length > 0 && <ul aria-label="Reconciliation differences">
        {differences.map(row => <li key={row.source_id}><strong>{row.source_id}</strong>
          <small>{row.findings.map(finding => reconciliationLabels[finding]).join(" · ")}</small></li>)}
      </ul>}
      <p>Compared at <time dateTime={report.observed_at}>{new Date(report.observed_at).toLocaleString()}</time>. Download the report for an independent review.</p>
      {submitted && <p role="status" ref={acknowledged} tabIndex={-1}>Review recorded · {reviewLabels[submitted.status]} · <code>{submitted.id}</code></p>}
      <div className="cc-actions">
        {!submitted && report.summary.needs_review === 0 && <button className="primary-action compact-action" type="button" disabled={bulkBusy || disabled || checking} onClick={() => void sendForReview()}>
          {pending ? "Retry same submission" : "Send for independent review"}
        </button>}
        <button className="secondary-action compact-action" type="button" disabled={bulkBusy || disabled || checking} onClick={() => void compare(true)}>Download reconciliation report</button>
        <button className="secondary-action compact-action" type="button" disabled={bulkBusy || disabled || checking} onClick={() => void compare()}>Refresh comparison</button>
      </div>
      {!submitted && report.summary.needs_review === 0 && <p>Sending saves the matched record details and manifest fingerprint for the reviewer.</p>}
    </>}
  </section>;
}
