"use client";

import { useEffect, useRef, useState } from "react";
import {
  attachDocumentImportPdf, documentImportPdfLimit, DocumentImportResponseError, GuideAccessError,
  loadDocumentImportFiles, type ImportFile, type ImportReceipt,
} from "../lib/guided-journey-data";
import type { ProjectContext } from "../lib/qms-projects";
import { RecordWorkspaceSkeleton } from "./record-workspace-skeleton";

type Props = {
  context: ProjectContext;
  receipt: ImportReceipt;
  disabled: boolean;
  readCsrf: () => string;
  onBusy: (busy: boolean) => void;
  onAccessLost: () => void;
};

const fileLabels = {
  missing: "PDF missing", clean: "PDF accepted", rejected: "PDF rejected", quarantined: "PDF quarantined",
};

function lostAccess(error: unknown) {
  return error instanceof GuideAccessError
    && (error.status === 401 || error.status === 403 || error.status === 409 && !(error instanceof DocumentImportResponseError));
}

function uploadProblem(error: unknown) {
  const status = error instanceof DocumentImportResponseError ? error.status : 0;
  switch (status) {
    case 409: return "The revision changed. Check its refreshed status before choosing a PDF.";
    case 413: return "Choose a PDF of 20 MiB or less.";
    case 415: return "Choose a valid PDF.";
    case 507: return "The company has insufficient storage for this PDF.";
    default: return "This upload could not be confirmed. Check the file status before trying again.";
  }
}

export function DocumentMigrationFiles({ context, receipt, disabled, readCsrf, onBusy, onAccessLost }: Props) {
  const [files, setFiles] = useState<ImportFile[] | null>(null);
  const [selectedId, setSelectedId] = useState("");
  const [pdf, setPdf] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const request = useRef<AbortController | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const selected = files?.find(file => file.revision_id === selectedId) ?? files?.[0];
  const entry = receipt.entries.find(row => row.revision_id === selected?.revision_id);
  useEffect(() => () => request.current?.abort(), []);

  async function checkFiles() {
    if (!disabled && !busy) await run(null);
  }

  async function run(attachment: { file: File; entry: ImportReceipt["entries"][number] } | null) {
    if (request.current || disabled) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    onBusy(true);
    setError("");
    setMessage("");
    setPdf(null);
    if (fileInput.current) fileInput.current.value = "";
    try {
      let digest: string | null = null;
      let failure: unknown;
      if (attachment) {
        try {
          const fingerprint = await crypto.subtle.digest("SHA-256", await attachment.file.arrayBuffer());
          digest = Array.from(new Uint8Array(fingerprint), byte => byte.toString(16).padStart(2, "0")).join("");
          const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60000)]);
          await attachDocumentImportPdf(context, attachment.entry, attachment.file, readCsrf(), signal);
        } catch (cause) {
          if (lostAccess(cause) || controller.signal.aborted) throw cause;
          failure = cause;
        }
      }
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]);
      const latest = await loadDocumentImportFiles(context, receipt, signal);
      if (controller.signal.aborted) return;
      setFiles(latest);
      if (attachment) {
        const current = latest.find(file => file.revision_id === attachment.entry.revision_id);
        if (digest && current?.sha256 === digest && current.size === attachment.file.size) {
          if (current.file_state === "clean") setMessage("PDF accepted. This revision still follows document review.");
          else if (current.file_state === "rejected") setError("The scanner rejected this PDF. It is unavailable for use.");
          else setMessage("The PDF is quarantined. Check its status again before using it.");
        } else if (current?.file_state !== "missing") {
          setError("This revision already has a different PDF. The existing file was kept.");
        } else setError(uploadProblem(failure));
      }
    } catch (cause) {
      if (controller.signal.aborted) return;
      setFiles(null);
      if (lostAccess(cause)) onAccessLost();
      else setError(attachment ? "The upload outcome is unknown. Refresh file status before trying again." : "File status could not be verified. Try again.");
    } finally {
      request.current = null;
      if (!controller.signal.aborted) {
        setBusy(false);
        onBusy(false);
      }
    }
  }

  return <section className="guide-import-files cc-form" aria-labelledby="guide-import-files-heading" aria-busy={busy}>
    <h6 id="guide-import-files-heading">Source PDFs</h6>
    <p>Attach a PDF to its original source record. Each file uses the normal private storage, scan and review workflow.</p>
    <div className="cc-actions"><button type="button" className="secondary-action compact-action" onClick={() => void checkFiles()} disabled={busy || disabled}>
      {files ? "Refresh file status" : "Check file status"}
    </button></div>
    {busy && <RecordWorkspaceSkeleton label="Checking imported document files" />}
    {error && <p role="alert" className="denied-state">{error}</p>}
    {message && <p role="status">{message}</p>}
    {files && selected && entry && <>
      <p>{files.filter(file => file.file_state === "clean").length} of {files.length} PDFs accepted</p>
      <label>Imported document
        <select value={selected.revision_id} disabled={busy || disabled} onChange={event => {
          setSelectedId(event.target.value); setPdf(null); setError(""); setMessage("");
        }}>
          {files.map((file, index) => <option key={file.revision_id} value={file.revision_id}>
            {receipt.entries[index].source_id} · {file.code} · {fileLabels[file.file_state]}
          </option>)}
        </select>
      </label>
      <dl className="guide-outputs guide-import-file-detail">
        <div><dt>Destination document</dt><dd>{selected.code} · {selected.title}</dd></div>
        <div><dt>Source revision</dt><dd>{entry.source_id} · {entry.source_revision}</dd></div>
        <div><dt>File status</dt><dd>{fileLabels[selected.file_state]}</dd></div>
      </dl>
      {selected.can_attach && <>
        <label>Source PDF
          <input ref={fileInput} key={selected.revision_id} type="file" accept=".pdf,application/pdf" disabled={busy || disabled} onChange={event => {
            const file = event.currentTarget.files?.[0] ?? null;
            setMessage("");
            if (file && (file.size < 8 || file.size > documentImportPdfLimit || !/\.pdf$/i.test(file.name) && file.type !== "application/pdf")) {
              event.currentTarget.value = "";
              setPdf(null);
              setError("Choose a PDF of 20 MiB or less.");
              return;
            }
            setError("");
            setPdf(file);
          }} />
        </label>
        {pdf && <p>Selected file <strong>{pdf.name}</strong></p>}
        <div className="cc-actions"><button type="button" className="primary-action compact-action" disabled={!pdf || busy || disabled}
          onClick={() => { if (pdf) void run({ file: pdf, entry }); }}>Attach selected PDF</button></div>
      </>}
    </>}
  </section>;
}
