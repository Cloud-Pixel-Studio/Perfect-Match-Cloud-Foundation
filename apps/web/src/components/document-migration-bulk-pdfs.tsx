"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  attachDocumentImportPdf, documentImportPdfLimit, DocumentImportResponseError, isDocumentImportAccessLost,
  loadDocumentImportFiles, type ImportReceipt,
} from "../lib/guided-journey-data";
import {
  migrationPdfSelectionLimit, migrationSha256, pdfDestinationState, pdfPreviewLabels, planMigrationPdfs,
  type PdfPreview, type SelectedPdf,
} from "../lib/document-migration-bulk-pdfs";
import { reconcileDocumentBatch, type CheckedSourceManifest } from "../lib/document-migration-reconciliation";
import type { ProjectContext } from "../lib/qms-projects";
import { RecordWorkspaceSkeleton } from "./record-workspace-skeleton";

type Props = {
  context: ProjectContext;
  receipt: ImportReceipt;
  manifest: CheckedSourceManifest;
  disabled: boolean;
  readCsrf: () => string;
  onBusy: (value: boolean) => void;
  onAccessLost: () => void;
  onFilesChanged: () => void;
};

async function inspectPdf(file: File): Promise<SelectedPdf> {
  if (file.size < 8 || file.size > documentImportPdfLimit) return { file, sha256: null };
  const bytes = await file.arrayBuffer();
  const signature = new TextDecoder().decode(new Uint8Array(bytes, 0, 5));
  return { file, sha256: signature === "%PDF-" ? await migrationSha256(bytes) : null };
}

export function DocumentMigrationBulkPdfs({ context, receipt, manifest, disabled, readCsrf, onBusy, onAccessLost, onFilesChanged }: Props) {
  const [selected, setSelected] = useState<File[]>([]);
  const [preview, setPreview] = useState<PdfPreview[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [checkedAfterRun, setCheckedAfterRun] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  const resultHeading = useRef<HTMLHeadingElement>(null);
  const focusResult = useRef(false);
  useEffect(() => () => request.current?.abort(), []);
  useLayoutEffect(() => {
    if (busy || !preview || !focusResult.current) return;
    focusResult.current = false;
    resultHeading.current?.focus();
  }, [busy, preview]);

  async function acquire(action: (controller: AbortController) => Promise<void>) {
    if (disabled || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError("");
    onBusy(true);
    try {
      await action(controller);
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (isDocumentImportAccessLost(cause)) onAccessLost();
      else setError("The PDF status could not be verified. Check the selection again before uploading.");
    } finally {
      request.current = null;
      if (!controller.signal.aborted) {
        setBusy(false);
        onBusy(false);
      }
    }
  }

  function readStatus(controller: AbortController) {
    return loadDocumentImportFiles(context, receipt, AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]));
  }

  async function checkSelection() {
    await acquire(async controller => {
      setPreview(null);
      setCheckedAfterRun(false);
      const fingerprints: SelectedPdf[] = [];
      for (const file of selected) {
        controller.signal.throwIfAborted();
        fingerprints.push(await inspectPdf(file));
      }
      const files = await readStatus(controller);
      controller.signal.throwIfAborted();
      setPreview(planMigrationPdfs(fingerprints, reconcileDocumentBatch(context, receipt, files, manifest, new Date().toISOString())));
      focusResult.current = true;
    });
  }

  async function attach() {
    if (!preview) return;
    await acquire(async controller => {
      setCheckedAfterRun(true);
      // A fresh snapshot rules out changes since the preview and on a later retry.
      const fingerprints = preview.map(item => item.selected);
      const plan = (files: Awaited<ReturnType<typeof readStatus>>) => planMigrationPdfs(fingerprints,
        reconcileDocumentBatch(context, receipt, files, manifest, new Date().toISOString()));
      let next = plan(await readStatus(controller));
      let outcomes = next;
      onFilesChanged();
      setPreview(outcomes);
      function record(index: number, item: PdfPreview) {
        outcomes = outcomes.map((prior, position) => position === index ? item : prior);
        setPreview(outcomes);
      }
      for (let index = 0; index < fingerprints.length; index += 1) {
        controller.signal.throwIfAborted();
        const item = next[index];
        if (item.state !== "ready" || !item.destination) {
          record(index, item);
          continue;
        }
        record(index, { ...item, state: "unconfirmed" });
        let uploadFailure: unknown;
        try {
          const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60000)]);
          await attachDocumentImportPdf(context, item.destination, item.selected.file, readCsrf(), signal);
        } catch (cause) {
          if (controller.signal.aborted || isDocumentImportAccessLost(cause)) throw cause;
          uploadFailure = cause;
        }

        const files = await readStatus(controller);
        controller.signal.throwIfAborted();
        const status = files.find(file => file.revision_id === item.destination?.revision_id);
        if (!status) throw new Error("The reviewed destination could not be recovered.");
        next = plan(files);
        const observed = pdfDestinationState(item.selected, status);
        const state = observed === "ready" ? "unconfirmed" : observed;
        record(index, { ...item, state });
        if (state === "unconfirmed") {
          setError(uploadFailure instanceof DocumentImportResponseError && uploadFailure.status === 507
            ? "The company has insufficient storage. Remaining files were kept in the selection."
            : "The upload could not be confirmed. Check the selection again. Remaining files were kept.");
          break;
        }
      }
      focusResult.current = true;
    });
  }

  const count = preview?.filter(item => item.state === "ready").length ?? 0;
  return <details className="guide-bulk-pdfs">
    <summary>Attach several source PDFs</summary>
    <section className="cc-form" aria-labelledby="migration-bulk-pdfs-heading" aria-busy={busy}>
      <h6 id="migration-bulk-pdfs-heading">Attach by manifest</h6>
      <p id="migration-bulk-pdfs-help">Select up to {migrationPdfSelectionLimit} PDFs. The manifest links each file to a source record by SHA-256 and size.</p>
      <label htmlFor="migration-bulk-pdf-selection">Source PDF selection</label>
      <input id="migration-bulk-pdf-selection" type="file" multiple accept=".pdf,application/pdf"
        disabled={disabled || busy} aria-describedby="migration-bulk-pdfs-help" onChange={event => {
          const files = Array.from(event.currentTarget.files ?? []);
          setPreview(null);
          setCheckedAfterRun(false);
          setError("");
          if (files.length > migrationPdfSelectionLimit) {
            event.currentTarget.value = "";
            setSelected([]);
            setError(`Select no more than ${migrationPdfSelectionLimit} PDFs at a time.`);
          } else setSelected(files);
        }} />
      {selected.length > 0 && <div className="cc-actions">
        <button type="button" className={count && !checkedAfterRun ? "secondary-action compact-action" : "primary-action compact-action"}
          disabled={disabled || busy} onClick={() => void checkSelection()}>Check selected PDFs</button>
        {count > 0 && !checkedAfterRun && <button type="button" className="primary-action compact-action"
          disabled={disabled || busy} onClick={() => void attach()}>Attach matched PDFs</button>}
      </div>}
      {busy && <RecordWorkspaceSkeleton label="Verifying selected source PDFs" />}
      {error && <p className="denied-state" role="alert">{error}</p>}
      {preview && <>
        <h6 ref={resultHeading} tabIndex={-1}>{checkedAfterRun ? "PDF upload results" : "PDF matches"}</h6>
        <p role="status">{preview.filter(item => item.state === "present").length} accepted · {count} ready</p>
        <ul aria-label="Source PDF results">{preview.map(({ selected, destination, state }, index) => (
          <li key={index}><strong>{selected.file.name}</strong>{destination && <small>{destination.source_id} · {destination.code}</small>}
            <small>{pdfPreviewLabels[state]}</small></li>
        ))}</ul>
        {preview.some(item => item.state === "ambiguous") && <p>Use the individual PDF control to select the destination when several records share the same file.</p>}
      </>}
    </section>
  </details>;
}
