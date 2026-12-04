"use client";

import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import {
  decideMigrationReview, getMigrationReview, listMigrationReviews, reviewLabels, reviewPageSize,
  type ReviewDecision, type ReviewSummary, type ReviewView,
} from "../lib/document-migration-review";
import { DocumentImportResponseError, GuideAccessError, isDocumentImportAccessLost } from "../lib/guided-journey-data";
import type { ProjectContext } from "../lib/qms-projects";
import { RecordWorkspaceSkeleton } from "./record-workspace-skeleton";

type Props = {
  context: ProjectContext;
  canReview: boolean;
  canReadFiles: boolean;
  disabled: boolean;
  onBusy: (value: boolean) => void;
  onAccessLost: (status: number) => void;
};

function csrf() {
  try {
    return decodeURIComponent(document.cookie.split("; ").find(item => item.startsWith("pm_csrf="))?.slice(8) ?? "");
  } catch {
    return "";
  }
}

export function DocumentMigrationReviewRegister({ context, canReview, canReadFiles, disabled, onBusy, onAccessLost }: Props) {
  const [page, setPage] = useState<{ items: ReviewSummary[]; offset: number; has_more: boolean } | null>(null);
  const [filter, setFilter] = useState("");
  const [scopeFilter, setScopeFilter] = useState("");
  const [selected, setSelected] = useState<ReviewView | null>(null);
  const [choice, setChoice] = useState<ReviewDecision["status"] | "">("");
  const [note, setNote] = useState("");
  const [pending, setPending] = useState<ReviewDecision | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const listButton = useRef<HTMLButtonElement>(null);
  const rowButtons = useRef(new Map<string, HTMLButtonElement>());
  const pendingFocus = useRef<"detail" | { rowId: string } | null>(null);
  const drafts = useRef(new Map<string, { choice: typeof choice; note: string; pending: ReviewDecision | null }>());
  const role = canReview ? "reviewer" : "author";
  useEffect(() => () => { request.current?.abort(); onBusy(false); }, [onBusy]);
  useLayoutEffect(() => {
    const target = pendingFocus.current;
    if (busy || !target) return;
    pendingFocus.current = null;
    if (target === "detail") detailHeading.current?.focus();
    else (rowButtons.current.get(target.rowId) ?? listButton.current)?.focus();
  }, [busy, selected]);

  function showReview(review: ReviewView) {
    setSelected(review);
    setPage(current => current && { ...current,
      items: current.items.map(item => item.id === review.id ? review : item) });
    if (review.status !== "submitted") {
      drafts.current.delete(review.id);
      pendingFocus.current = "detail";
    }
  }

  async function run(action: (signal: AbortSignal, controller: AbortController) => Promise<void>, write = false) {
    if (request.current || disabled) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError("");
    setMessage("");
    if (write) onBusy(true);
    try {
      await action(AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]), controller);
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof GuideAccessError && isDocumentImportAccessLost(cause)) onAccessLost(cause.status);
      else setError(cause instanceof GuideAccessError && cause.status === 422
        ? "Enter a valid batch ID or leave the filter blank." : "The review could not be verified. Try again.");
    } finally {
      request.current = null;
      if (!controller.signal.aborted) {
        setBusy(false);
        if (write) onBusy(false);
      }
    }
  }

  async function load(offset: number, batchId: string) {
    await run(async signal => {
      setPage(null);
      const data = await listMigrationReviews(context, role, offset, batchId, signal);
      setPage({ ...data, offset });
      setScopeFilter(batchId);
    });
  }

  async function open(id: string) {
    await run(async signal => {
      const review = await getMigrationReview(context, role, id, signal);
      showReview(review);
      const draft = drafts.current.get(id);
      setChoice(draft?.choice ?? "");
      setNote(draft?.note ?? "");
      setPending(draft?.pending ?? null);
      pendingFocus.current = "detail";
    });
  }

  function back(id: string) {
    if (selected?.can_decide) drafts.current.set(id, { choice, note, pending });
    pendingFocus.current = { rowId: id };
    setSelected(null);
    setPending(null);
    setError("");
    setMessage("");
  }

  async function decide(event: FormEvent) {
    event.preventDefault();
    if (!selected?.can_decide || selected.author_user_id === context.userId || !choice || !note.trim()) return;
    const command = pending ?? { status: choice, reason: note.trim() };
    await run(async (signal, controller) => {
      try {
        const result = await decideMigrationReview(context, selected.id, command, csrf(), signal);
        showReview(result);
        setPending(null);
        setMessage("Decision recorded.");
      } catch (cause) {
        if (controller.signal.aborted || isDocumentImportAccessLost(cause)) throw cause;
        const conflict = cause instanceof DocumentImportResponseError && cause.status === 409;
        const uncertain = !(cause instanceof GuideAccessError) || cause.status === 408 || cause.status >= 500;
        if (!conflict && !uncertain) {
          setPending(null);
          setError("The decision was not recorded. Review your reason and permissions.");
          return;
        }
        if (uncertain) setPending(command);
        try {
          const recoverySignal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
          const current = await getMigrationReview(context, role, selected.id, recoverySignal);
          showReview(current);
          if (current.status === "submitted") {
            if (conflict) {
              setPending(null);
              setError("The destination may have changed. Review the evidence or return the submission for a new comparison.");
            } else setError("The decision could not be confirmed. Retry the same decision.");
          } else {
            setPending(null);
            if (current.status === command.status && current.reviewer_user_id === context.userId && current.reason === command.reason) {
              setMessage("Decision confirmed from the saved review.");
            } else setError("A different decision has already been recorded.");
          }
        } catch (recoveryError) {
          if (controller.signal.aborted || isDocumentImportAccessLost(recoveryError)) throw recoveryError;
          setPending(command);
          setError("The outcome is unknown. Retry the same decision or reopen the review once access is available.");
        }
      }
    }, true);
  }

  return <section className="guide-import guide-review-register cc-card cc-form" aria-labelledby="guide-import-review-heading" aria-busy={busy}>
    <h5 id="guide-import-review-heading">{canReview ? "Migration review queue" : "My migration reviews"}</h5>
    {busy && <RecordWorkspaceSkeleton label="Checking migration reviews" />}
    {error && <p className="denied-state" role="alert">{error}</p>}
    {message && <p role="status">{message}</p>}
    {selected ? <>
      <div className="cc-actions"><button type="button" className="secondary-action compact-action" disabled={busy || disabled} onClick={() => back(selected.id)}>Back to reviews</button></div>
      <h6 ref={detailHeading} tabIndex={-1}>Review batch <code>{selected.batch_id}</code></h6>
      <dl className="guide-outputs guide-import-file-detail">
        <div><dt>Status</dt><dd>{reviewLabels[selected.status]}</dd></div>
        <div><dt>Submitted by</dt><dd><code>{selected.author_user_id}</code></dd></div>
        {selected.reviewer_user_id && <div><dt>Decided by</dt><dd><code>{selected.reviewer_user_id}</code></dd></div>}
        {selected.decided_at && <div><dt>Decision date</dt><dd><time dateTime={selected.decided_at}>{new Date(selected.decided_at).toLocaleString()}</time></dd></div>}
        {selected.reason && <div><dt>Decision reason</dt><dd>{selected.reason}</dd></div>}
      </dl>
      <details><summary>{selected.entries.length} {selected.entries.length === 1 ? "compared record" : "compared records"}</summary>
        <p>Source manifest SHA-256 <code>{selected.manifest_sha256}</code></p>
        <ul aria-label="Reviewed source records">
          {selected.entries.map(entry => <li key={entry.revision_id}>
            <strong>{entry.document_code} · {entry.title}</strong>
            <small>{entry.source_system} · {entry.source_id} · Revision {entry.source_revision} · {entry.source_process}</small>
            {entry.pdf_sha256 ? <small>PDF · {entry.pdf_size} bytes · <code>{entry.pdf_sha256}</code></small> : <small>Source declared no PDF</small>}
            {entry.pdf_sha256 && canReadFiles && <a href={`/api/identity/documents/${entry.document_id}/revisions/${entry.revision_id}/file`}>Download PDF for {entry.document_code}</a>}
          </li>)}
        </ul>
      </details>
      {selected.can_decide && <form className="cc-form" onSubmit={event => void decide(event)}>
        <label>Decision<select required value={choice} disabled={busy || disabled || pending !== null} onChange={event => setChoice(event.target.value as typeof choice)}>
          <option value="">Choose a decision</option><option value="accepted">Accept migration</option><option value="returned">Return for changes</option>
        </select></label>
        <label>Reason<textarea rows={3} value={note} maxLength={1000} required disabled={busy || disabled || pending !== null}
          onChange={event => setNote(event.target.value.replace(/[\r\n]+/g, " "))} /></label>
        <div className="cc-actions"><button type="submit" className="primary-action compact-action" disabled={busy || disabled || !choice || !note.trim()}>
          {pending ? "Retry same decision" : "Record decision"}
        </button></div>
      </form>}
    </> : <>
      <form className="cc-form" onSubmit={event => { event.preventDefault(); void load(0, filter.trim().toLowerCase()); }}>
        <label>Filter by batch ID<input maxLength={36} value={filter} onChange={event => setFilter(event.target.value)} disabled={busy || disabled} /></label>
        <div className="cc-actions"><button ref={listButton} type="submit" className="secondary-action compact-action" disabled={busy || disabled}>{page ? "Refresh reviews" : "Load reviews"}</button></div>
      </form>
      {page && (page.items.length ? <ul aria-label="Migration reviews">{page.items.map(item => (
        <li key={item.id}><button type="button" className="secondary-action compact-action" disabled={busy || disabled}
          ref={element => { if (element) rowButtons.current.set(item.id, element); else rowButtons.current.delete(item.id); }}
          onClick={() => void open(item.id)}>{reviewLabels[item.status]} · {item.batch_id}</button></li>
      ))}</ul> : <p role="status">No migration reviews for this selection.</p>)}
      {page && (page.offset > 0 || page.has_more) && <div className="cc-actions">
        <button type="button" className="secondary-action compact-action" disabled={busy || disabled || page.offset === 0}
          onClick={() => void load(Math.max(0, page.offset - reviewPageSize), scopeFilter)}>Previous reviews</button>
        <button type="button" className="secondary-action compact-action" disabled={busy || disabled || !page.has_more}
          onClick={() => void load(page.offset + reviewPageSize, scopeFilter)}>Next reviews</button>
      </div>}
    </>}
  </section>;
}
