"use client";

import { ArrowLeft, ChevronRight, FileCheck2, FilePlus2, FileText, RefreshCw, ShieldCheck, Upload } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { RecordWorkspaceSkeleton } from "./record-workspace-skeleton";

type Unit = { id: string; code: string; name: string; status: string };
type Capability = { unit_id: string; capabilities: string[] };
type ProcessRef = { id: string; code: string; name: string };
type Member = { id: string; display_name: string; role: string };
type DocumentRow = { id: string; unit_id: string; process_id: string; code: string; title: string; document_type: string; owner_user_id: string | null; status: string; current_revision_id: string | null; row_version: number; created_at: string };
type Revision = { id: string; document_id: string; revision: string; status: string; prepared_by_user_id: string; prepared_by_display_name: string; reviewed_by_user_id: string | null; reviewed_by_display_name: string | null; approved_by_user_id: string | null; approved_by_display_name: string | null; change_summary: string; revision_date: string; effective_date: string | null; review_date: string | null; file_state: string; file_sha256: string | null; file_size: number | null; row_version: number; created_at: string };
const api = "/api/identity";
const canView = (caps: string[]) => ["documents.read", "documents.author", "documents.review", "documents.approve", "documents.release", "documents.obsolete"].some((cap) => caps.includes(cap));
function csrf(): string {
  const cookie = document.cookie.split("; ").find((item) => item.startsWith("pm_csrf="));
  return cookie ? decodeURIComponent(cookie.slice("pm_csrf=".length)) : "";
}
const displayLabel = (value: string) => value.replaceAll("_", " ").replace(/^./, first => first.toUpperCase());

export function DocumentsWorkspace({ userId, onAccessDenied, preferredUnitId, onUnitChange }: { userId: string; onAccessDenied?: () => void; preferredUnitId?: string; onUnitChange?: (unitId: string) => void }) {
  const [initialPreferredUnitId] = useState(preferredUnitId ?? "");
  const [units, setUnits] = useState<Unit[]>([]);
  const [unitId, setUnitId] = useState("");
  const [caps, setCaps] = useState<string[]>([]);
  const [processes, setProcesses] = useState<ProcessRef[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [processSearch, setProcessSearch] = useState("");
  const [memberSearch, setMemberSearch] = useState("");
  const [processOffset, setProcessOffset] = useState(0);
  const [memberOffset, setMemberOffset] = useState(0);
  const [processHasNext, setProcessHasNext] = useState(false);
  const [memberHasNext, setMemberHasNext] = useState(false);
  const [rows, setRows] = useState<DocumentRow[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [readingDocument, setReadingDocument] = useState(false);
  const [revisions, setRevisions] = useState<Revision[]>([]);
  const [selectedRevision, setSelectedRevision] = useState("");
  const [search, setSearch] = useState("");
  const [appliedSearch, setAppliedSearch] = useState("");
  const [offset, setOffset] = useState(0);
  const [hasNext, setHasNext] = useState(false);
  const [createDocument, setCreateDocument] = useState(false);
  const [createRevision, setCreateRevision] = useState(false);
  const [confirmObsolete, setConfirmObsolete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [scopeLoading, setScopeLoading] = useState(false);
  const [verifiedUnitId, setVerifiedUnitId] = useState("");
  const [referenceGeneration, setReferenceGeneration] = useState(0);
  const [referencesReady, setReferencesReady] = useState(false);
  const [referenceError, setReferenceError] = useState("");
  const scopeEpoch = useRef(0);
  const scopeRequest = useRef<AbortController | null>(null);
  const mutationEpoch = useRef(0);
  const preferredSelection = useRef<{ documentId: string; revisionId?: string } | null>(null);
  const detailTitle = useRef<HTMLHeadingElement>(null);
  const registerSelection = useRef<HTMLButtonElement>(null);
  const accessDeniedRef = useRef(onAccessDenied);
  const [unitsLoading, setUnitsLoading] = useState(true);
  const [message, setMessage] = useState("Loading document access…");
  const [error, setError] = useState("");

  const visibleRows = verifiedUnitId === unitId ? rows : [];
  const selected = visibleRows.find((row) => row.id === selectedId) ?? null;
  const revision = revisions.find((row) => row.id === selectedRevision && row.document_id === selected?.id) ?? null;
  const verifiedCaps = verifiedUnitId === unitId ? caps : [];
  const canAuthor = verifiedCaps.includes("documents.author");
  const canReadProcesses = verifiedCaps.includes("processes.read");
  const canCreateDocument = canAuthor && canReadProcesses && referencesReady;
  const canReview = verifiedCaps.includes("documents.review");
  const canApprove = verifiedCaps.includes("documents.approve");
  const canRelease = verifiedCaps.includes("documents.release");
  const canObsolete = verifiedCaps.includes("documents.obsolete");

  const loadUnits = useCallback(async (signal?: AbortSignal) => {
    const response = await fetch(`${api}/organization/units?limit=100`, { credentials: "include", signal });
    if (!response.ok) throw new Error("Organizational units could not be loaded.");
    const data = await response.json() as Unit[];
    if (signal?.aborted) return;
    setUnits(data.filter((unit) => unit.status === "active"));
    const nextUnit = data.find((unit) => unit.id === initialPreferredUnitId && unit.status === "active")?.id
      ?? data.find((unit) => unit.status === "active")?.id ?? "";
    setUnitId(nextUnit);
  }, [initialPreferredUnitId]);

  useEffect(() => { accessDeniedRef.current = onAccessDenied; }, [onAccessDenied]);

  const invalidateAccess = useCallback((message: string) => {
    ++scopeEpoch.current; ++mutationEpoch.current;
    scopeRequest.current?.abort(); preferredSelection.current = null;
    setReadingDocument(false);
    setVerifiedUnitId(""); setCaps([]); setRows([]); setRevisions([]); setSelectedId(""); setSelectedRevision(""); setProcesses([]); setMembers([]); setReferencesReady(false); setReferenceError(""); setProcessHasNext(false); setMemberHasNext(false); setHasNext(false); setCreateDocument(false); setCreateRevision(false); setConfirmObsolete(false); setScopeLoading(false); setBusy(false); setMessage(""); setError(message);
    accessDeniedRef.current?.();
  }, []);

  const loadScope = useCallback(async (unit: string, signal?: AbortSignal, pageOffset = 0, filter = "", selection?: { documentId: string; revisionId?: string }) => {
    if (signal?.aborted) return false;
    const epoch = ++scopeEpoch.current;
    scopeRequest.current?.abort();
    const controller = new AbortController();
    scopeRequest.current = controller;
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    const current = () => !controller.signal.aborted && epoch === scopeEpoch.current;
    setScopeLoading(Boolean(unit)); setReferenceError(""); setError(""); setMessage(""); setVerifiedUnitId(""); setCaps([]); setProcesses([]); setMembers([]); setReferencesReady(false); setProcessHasNext(false); setMemberHasNext(false); setRows([]); setRevisions([]); setSelectedId(""); setSelectedRevision(""); setOffset(pageOffset); setHasNext(false); setCreateDocument(false); setCreateRevision(false); setConfirmObsolete(false);
    try {
      if (!unit) { setMessage("No active organizational unit is available."); return false; }
      const accessResponse = await fetch(`${api}/qms-access/effective?unit_id=${encodeURIComponent(unit)}`, { credentials: "include", signal: controller.signal });
      if (!current()) return false;
      if (!accessResponse.ok) throw new Error(accessResponse.status === 401 ? "Your session has expired. Sign in again." : "Unit permissions could not be verified.");
      const access = await accessResponse.json() as Capability;
      if (!current()) return false;
      if (access.unit_id !== unit) throw new Error("Unit permissions did not match the requested scope.");
      if (!canView(access.capabilities)) { setMessage("No document responsibilities are assigned for this unit."); return false; }
      const query = new URLSearchParams({ unit_id: unit, limit: "50", offset: String(pageOffset), search: filter });
      const response = await fetch(`${api}/documents?${query}`, { credentials: "include", signal: controller.signal });
      if (!current()) return false;
      if (!response.ok) throw new Error("Document register could not be loaded. Refresh your access.");
      const docs = await response.json() as DocumentRow[];
      if (!current()) return false;
      if (!Array.isArray(docs) || docs.some(row => !row || row.unit_id !== unit)) throw new Error("The document register did not match the selected unit.");
      setVerifiedUnitId(unit); setCaps(access.capabilities); setReferenceGeneration(epoch);
      const page = docs.slice(0, 50);
      const target = page.find((row) => row.id === selection?.documentId);
      preferredSelection.current = target && selection ? selection : null;
      setRows(page); setSelectedId(target?.id ?? page[0]?.id ?? "");
      setHasNext(docs.length > 50); setOffset(pageOffset); setAppliedSearch(filter);
      return true;
    } catch (cause) {
      if (current()) setError(cause instanceof Error ? cause.message : "Document service unavailable.");
      return false;
    } finally {
      signal?.removeEventListener("abort", abort);
      if (current()) setScopeLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!unitId || !canAuthor || !canReadProcesses) return;
    const controller = new AbortController();
    const epoch = referenceGeneration;
    const current = () => !controller.signal.aborted && epoch === scopeEpoch.current;
    const timer = window.setTimeout(() => {
      if (!current()) return;
      setReferenceError(""); setReferencesReady(false); setProcesses([]); setMembers([]); setProcessHasNext(false); setMemberHasNext(false);
      const processQuery = new URLSearchParams({ unit_id: unitId, limit: "50", offset: String(processOffset), search: processSearch });
      const memberQuery = new URLSearchParams({ limit: "50", offset: String(memberOffset), search: memberSearch });
      void Promise.all([
        fetch(`${api}/documents/processes?${processQuery}`, { credentials: "include", signal: controller.signal }),
        fetch(`${api}/organization/members?${memberQuery}`, { credentials: "include", signal: controller.signal }),
      ]).then(async ([processResponse, memberResponse]) => {
        if (!processResponse.ok || !memberResponse.ok) throw new Error("Document creation references could not be loaded.");
        const [processRows, memberRows] = await Promise.all([processResponse.json() as Promise<ProcessRef[]>, memberResponse.json() as Promise<Member[]>]);
        if (current()) {
          setProcesses(processRows); setMembers(memberRows);
          setProcessHasNext(processRows.length === 50); setMemberHasNext(memberRows.length === 50);
          setReferencesReady(true);
        }
      }).catch(() => { if (current()) { setProcesses([]); setMembers([]); setReferencesReady(false); setReferenceError("Document creation references could not be loaded. Refresh or adjust the reference search to retry."); } });
    }, 180);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [unitId, canAuthor, canReadProcesses, referenceGeneration, processSearch, memberSearch, processOffset, memberOffset]);

  useEffect(() => () => {
    ++scopeEpoch.current; ++mutationEpoch.current;
    scopeRequest.current?.abort();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void loadUnits(controller.signal)
        .catch(() => { if (!controller.signal.aborted) setError("Organizational units could not be loaded."); })
        .finally(() => { if (!controller.signal.aborted) setUnitsLoading(false); });
    }, 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [loadUnits]);

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => { void loadScope(unitId, controller.signal); }, 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [unitId, loadScope]);

  useEffect(() => {
    if (!selected) return;
    const controller = new AbortController();
    const epoch = scopeEpoch.current;
    const current = () => !controller.signal.aborted && epoch === scopeEpoch.current;
    const timer = window.setTimeout(() => {
      void fetch(`${api}/documents/${selected.id}/revisions`, { credentials: "include", signal: controller.signal })
        .then(async (response) => {
          if (!current()) return null;
          if (response.status === 401 || response.status === 403) {
            invalidateAccess(response.status === 401 ? "Your session has expired. Sign in again." : "This document action is not permitted. Refresh your access before continuing.");
            return null;
          }
          if (!response.ok) throw new Error("Revision history unavailable.");
          return await response.json() as Revision[];
        })
        .then((data) => {
          if (data && current()) {
            const revisions = data.filter((row) => row.document_id === selected.id);
            const preferred = preferredSelection.current?.documentId === selected.id ? preferredSelection.current.revisionId : undefined;
            setRevisions(revisions); setSelectedRevision(revisions.find((row) => row.id === preferred)?.id ?? revisions[0]?.id ?? "");
          }
        })
        .catch(() => { if (current()) { setRevisions([]); setSelectedRevision(""); setError("Revision history could not be loaded."); } });
    }, 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [selected, invalidateAccess]);

  const processName = useMemo(() => new Map(processes.map((item) => [item.id, `${item.code} · ${item.name}`])), [processes]);

  async function jsonMutation(path: string, body: object, method = "POST") {
    const operation = ++mutationEpoch.current;
    const current = () => operation === mutationEpoch.current;
    const selection = selected ? { documentId: selected.id, revisionId: revision?.id } : undefined;
    setBusy(true); setError(""); setMessage("");
    try {
      const response = await fetch(`${api}${path}`, { method, credentials: "include", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf() }, body: JSON.stringify(body) });
      if (!current()) return false;
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
          invalidateAccess(response.status === 401 ? "Your session has expired. Sign in again." : "This document action is not permitted. Refresh your access before continuing.");
          return false;
        }
        if (response.status === 409 && "expected_version" in body) await loadScope(unitId, undefined, offset, appliedSearch, selection);
        throw new Error(response.status === 409 ? "This record changed or its workflow state no longer permits that action. The register was refreshed when possible; review it before trying again." : response.status === 503 ? "The document service is temporarily unavailable. Your changes have not been confirmed." : "The change could not be saved.");
      }
      const loaded = await loadScope(unitId, undefined, offset, appliedSearch, selection);
      if (current()) setMessage(loaded ? "The change was saved and recorded in the audit trail." : "The change was saved. Refresh the register to confirm its current state.");
      return current();
    } catch (cause) { if (current()) setError(cause instanceof Error ? cause.message : "Document service unavailable."); return false; }
    finally { if (current()) setBusy(false); }
  }

  async function addDocument(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!canAuthor || !unitId || busy) return;
    if (!referencesReady || !canReadProcesses) return;
    const data = new FormData(event.currentTarget);
    if (!processes.some((process) => process.id === data.get("process_id"))) return;
    if (await jsonMutation("/documents", { unit_id: unitId, process_id: data.get("process_id"), code: data.get("code"), title: data.get("title"), document_type: data.get("document_type"), owner_user_id: data.get("owner_user_id") || null })) setCreateDocument(false);
  }

  async function addRevision(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!selected || !canAuthor || busy) return;
    const data = new FormData(event.currentTarget);
    if (await jsonMutation(`/documents/${selected.id}/revisions`, { revision: data.get("revision"), change_summary: data.get("change_summary"), revision_date: data.get("revision_date") })) setCreateRevision(false);
  }

  async function uploadFile(file: File | undefined) {
    if (!selected || !revision || !file || !canAuthor || busy) return;
    const operation = ++mutationEpoch.current;
    const current = () => operation === mutationEpoch.current;
    const selection = { documentId: selected.id, revisionId: revision.id };
    setBusy(true); setError(""); setMessage("");
    try {
      const response = await fetch(`${api}/documents/${selected.id}/revisions/${revision.id}/file`, { method: "PUT", credentials: "include", headers: { "Content-Type": file.type || "application/octet-stream", "X-CSRF-Token": csrf() }, body: file });
      if (!current()) return;
      if (response.status === 401 || response.status === 403) {
        invalidateAccess(response.status === 401 ? "Your session has expired. Sign in again." : "This document action is not permitted. Refresh your access before continuing.");
        return;
      }
      if (response.status === 409) {
        await loadScope(unitId, undefined, offset, appliedSearch, selection);
        throw new Error("This record changed or its state no longer permits this upload. Review the refreshed revision before trying again.");
      }
      if (response.status === 507) {
        throw new Error("This PDF does not fit in the company’s remaining storage. Ask a company administrator to review Storage usage.");
      }
      if (!response.ok) throw new Error(response.status === 503 ? "The document file service is temporarily unavailable. No successful upload was confirmed." : response.status === 415 ? "Only a valid PDF file is accepted." : response.status === 413 ? "The PDF exceeds the 20 MiB limit." : "The PDF could not be uploaded.");
      const result = await response.json() as { file_state: string };
      if (!current()) return;
      await loadScope(unitId, undefined, offset, appliedSearch, selection);
      if (current()) setMessage(result.file_state === "clean" ? "PDF accepted after the security scan." : result.file_state === "rejected" ? "The scanner rejected this file; it is unavailable for use." : "Upload processed. Review the current file status before use.");
    } catch (cause) { if (current()) setError(cause instanceof Error ? cause.message : "Upload unavailable."); }
    finally { if (current()) setBusy(false); }
  }

  async function command(action: "submit" | "approve" | "reject" | "release") {
    if (!selected || !revision || busy) return;
    await jsonMutation(`/documents/${selected.id}/revisions/${revision.id}/${action}`, { expected_version: revision.row_version });
  }

  function closeDocumentForm() {
    setCreateDocument(false); setProcessSearch(""); setMemberSearch(""); setProcessOffset(0); setMemberOffset(0);
  }

  function openDocument(id: string) {
    if (id !== selectedId) {
      preferredSelection.current = null;
      setRevisions([]); setSelectedRevision(""); setSelectedId(id); setCreateRevision(false); setConfirmObsolete(false);
    }
    setReadingDocument(true);
    if (window.matchMedia("(max-width: 760px)").matches) {
      window.requestAnimationFrame(() => detailTitle.current?.focus());
    }
  }

  function returnToRegister() {
    setReadingDocument(false);
    window.requestAnimationFrame(() => registerSelection.current?.focus());
  }

  const formatSize = (size: number | null) => size == null ? "Not uploaded" : `${(size / (1024 * 1024)).toFixed(2)} MiB`;
  const formatDate = (value: string | null, includeTime = false) => {
    if (!value) return "Not recorded";
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
    const options: Intl.DateTimeFormatOptions = { dateStyle: "medium" };
    if (includeTime && !dateOnly) options.timeStyle = "short";
    if (dateOnly) options.timeZone = "UTC";
    return new Intl.DateTimeFormat(undefined, options).format(new Date(value));
  };
  return <section className="documents-workspace" aria-labelledby="documents-heading" aria-busy={scopeLoading}>
    <div className="workspace-heading document-workspace-heading"><div><p className="eyebrow">Controlled information</p><h2 id="documents-heading"><FileCheck2 aria-hidden="true" size={22} /> Document control</h2><p className="workspace-subtitle">Revisions, independent review, approval and release.</p></div>
      <button className="secondary-action compact-action" title="Refresh" type="button" disabled={busy || scopeLoading} onClick={() => void loadScope(unitId, undefined, offset, appliedSearch)}><RefreshCw size={16} aria-hidden="true" /><span className="document-refresh-label">Refresh</span></button></div>
    <p className="qms-access-note"><ShieldCheck size={17} aria-hidden="true" /> PDFs are scanned before private storage.</p>
    {error && <p role="alert" className="denied-state">{error}</p>}{message && <p role="status" className="workflow-message">{message}</p>}
    {unitsLoading || (scopeLoading && Boolean(unitId) && rows.length === 0 && !error) ? <RecordWorkspaceSkeleton label="Loading document control" /> : <>
    <div className="documents-toolbar"><label htmlFor="documents-unit">Organizational unit<select id="documents-unit" value={unitId} disabled={busy} onChange={(event) => { setReadingDocument(false); setSearch(""); setAppliedSearch(""); setOffset(0); setProcessOffset(0); setMemberOffset(0); setProcessSearch(""); setMemberSearch(""); setCreateDocument(false); setCreateRevision(false); setConfirmObsolete(false); setUnitId(event.target.value); onUnitChange?.(event.target.value); }}><option value="">Select a unit</option>{units.map((unit) => <option key={unit.id} value={unit.id}>{unit.name} · {unit.code}</option>)}</select></label>
      <form className="document-search" onSubmit={(event) => { event.preventDefault(); setReadingDocument(false); void loadScope(unitId, undefined, 0, search.trim()); }}><label htmlFor="document-search">Find by code or title<input id="document-search" maxLength={160} value={search} onChange={(event) => setSearch(event.target.value)} /></label><button className="secondary-action compact-action" type="submit" disabled={busy || scopeLoading}>Search</button></form>
      {canAuthor && <button className="primary-action compact-action" type="button" disabled={busy || scopeLoading || !canCreateDocument} onClick={() => setCreateDocument((value) => !value)}><FilePlus2 size={16} aria-hidden="true" /> New document</button>}</div>
    {canAuthor && !canReadProcesses && <p className="qms-history-caption">Document creation also requires process read access so each controlled document can be linked to an authorized active process.</p>}
    {canAuthor && canReadProcesses && !referencesReady && !referenceError && <p className="qms-history-caption" role="status">Loading authorized processes and owners…</p>}
    {referenceError && canAuthor && canReadProcesses && <p className="denied-state document-reference-error" role="alert">{referenceError}</p>}
    {createDocument && canAuthor && canReadProcesses && <form className="document-form" onSubmit={(event) => void addDocument(event)}><h3>Register a controlled document</h3><fieldset disabled={busy || scopeLoading}>
      <label>Code<input name="code" required maxLength={40} /></label><label>Title<input name="title" required maxLength={200} /></label>
      <label>Document type<select name="document_type"><option value="procedure">Procedure</option><option value="policy">Policy</option><option value="work_instruction">Work instruction</option><option value="form">Form</option><option value="record_template">Record template</option><option value="manual">Manual</option><option value="other">Other</option></select></label>
      <label>Find process<input maxLength={160} value={processSearch} onChange={(event) => { setReferencesReady(false); setProcessSearch(event.target.value); setProcessOffset(0); }} placeholder="Search code or name" /></label>
      <nav className="document-pagination" aria-label="Process search pages"><button type="button" className="secondary-action compact-action" disabled={processOffset === 0} onClick={() => { setReferencesReady(false); setProcessOffset(Math.max(0, processOffset - 50)); }}>Previous processes</button><span>Results {processOffset + (processes.length ? 1 : 0)}–{processOffset + processes.length}</span><button type="button" className="secondary-action compact-action" disabled={!processHasNext} onClick={() => { setReferencesReady(false); setProcessOffset(processOffset + 50); }}>More processes</button></nav>
      <label>Process<select name="process_id" required disabled={!referencesReady}><option value="">Select an active process</option>{processes.map((process) => <option key={process.id} value={process.id}>{process.code} · {process.name}</option>)}</select></label>
      {referencesReady && processes.length === 0 && <p className="qms-history-caption">No active processes match this search. Adjust the process search before creating the document.</p>}
      <label>Find document owner<input maxLength={160} value={memberSearch} onChange={(event) => { setReferencesReady(false); setMemberSearch(event.target.value); setMemberOffset(0); }} placeholder="Search tenant members" /></label>
      <nav className="document-pagination" aria-label="Member search pages"><button type="button" className="secondary-action compact-action" disabled={memberOffset === 0} onClick={() => { setReferencesReady(false); setMemberOffset(Math.max(0, memberOffset - 50)); }}>Previous members</button><span>Results {memberOffset + (members.length ? 1 : 0)}–{memberOffset + members.length}</span><button type="button" className="secondary-action compact-action" disabled={!memberHasNext} onClick={() => { setReferencesReady(false); setMemberOffset(memberOffset + 50); }}>More members</button></nav>
      <label>Document owner (optional)<select name="owner_user_id" disabled={!referencesReady}><option value="">No owner assigned</option>{members.map((member) => <option key={member.id} value={member.id}>{member.display_name} · {member.role}</option>)}</select></label>
      <div className="document-form-actions"><button className="primary-action compact-action" type="submit" disabled={!referencesReady || processes.length === 0}>Create document</button><button className="secondary-action compact-action" type="button" onClick={closeDocumentForm}>Cancel</button></div>
    </fieldset></form>}
    <div className="documents-grid" data-view={readingDocument && selected ? "detail" : "register"} data-empty={!selected}>
      <aside className="document-list" aria-labelledby="document-register-heading">
        <h3 id="document-register-heading">Document register <span>{visibleRows.length}</span></h3>
        {visibleRows.length ? <ul role="list">{visibleRows.map(row => {
          const active = row.id === selectedId;
          return <li key={row.id}><button type="button" ref={active ? registerSelection : undefined}
            disabled={busy || scopeLoading} className={active ? "selected" : ""} aria-pressed={active}
            onClick={() => openDocument(row.id)}>
            <span className="document-record-icon"><FileText size={18} aria-hidden="true" /></span>
            <span className="document-record-copy">
              <small>{row.code}</small><strong>{row.title}</strong>
              <span className="document-record-meta"><span className="document-status" data-state={row.status}>{displayLabel(row.status)}</span><small>{displayLabel(row.document_type)}</small></span>
            </span>
            <ChevronRight className="document-record-arrow" size={16} aria-hidden="true" />
          </button></li>;
        })}</ul> : verifiedUnitId && verifiedUnitId === unitId && appliedSearch
          ? <div className="document-register-empty"><p>No documents match this search.</p><button className="secondary-action compact-action" type="button"
            onClick={() => { setSearch(""); void loadScope(unitId); }}>Clear search</button></div>
          : <p className="document-register-empty">{verifiedUnitId && verifiedUnitId === unitId ? "No controlled documents in this unit yet." : "No documents to display."}</p>}
        {visibleRows.length > 0 && <nav className="document-pagination" aria-label="Document register pages">
          <span>Showing {offset + 1}–{offset + visibleRows.length}</span>
          {(offset > 0 || hasNext) && <>
            <button type="button" className="secondary-action compact-action" disabled={busy || scopeLoading || offset === 0}
              onClick={() => { setReadingDocument(false); void loadScope(unitId, undefined, Math.max(0, offset - 50), appliedSearch); }}>Previous</button>
            <button type="button" className="secondary-action compact-action" disabled={busy || scopeLoading || !hasNext}
              onClick={() => { setReadingDocument(false); void loadScope(unitId, undefined, offset + 50, appliedSearch); }}>Next</button>
          </>}
        </nav>}
      </aside>
      {selected && <section className="document-detail" aria-labelledby="document-detail-title">
        <button type="button" className="secondary-action compact-action document-back" disabled={busy} onClick={returnToRegister}>
          <ArrowLeft size={16} aria-hidden="true" /> Back to register
        </button>
        <div className="detail-heading">
          <div>
            <p className="eyebrow">{selected.code}</p>
            <h3 id="document-detail-title" tabIndex={-1} ref={detailTitle}>{selected.title}</h3>
            <div className="document-record-meta"><span className="document-status" data-state={selected.status}>{displayLabel(selected.status)}</span>
              <span>{displayLabel(selected.document_type)}</span><span>{processName.get(selected.process_id) ?? "Linked process"}</span></div>
          </div>
          <div className="document-heading-actions">{canAuthor && selected.status !== "obsolete" && <button type="button" className="secondary-action compact-action" disabled={busy} onClick={() => setCreateRevision((value) => !value)}>New revision</button>}{canObsolete && selected.status !== "obsolete" && (confirmObsolete ? <><button type="button" className="secondary-action compact-action" disabled={busy} onClick={() => { void jsonMutation(`/documents/${selected.id}/obsolete`, { expected_version: selected.row_version }); setConfirmObsolete(false); }}>Confirm obsolete</button><button type="button" className="secondary-action compact-action" disabled={busy} onClick={() => setConfirmObsolete(false)}>Cancel</button></> : <button type="button" className="secondary-action compact-action" disabled={busy} onClick={() => setConfirmObsolete(true)}>Obsolete</button>)}</div>
        </div>
        {createRevision && canAuthor && <form className="document-form" onSubmit={(event) => void addRevision(event)}><h4>Prepare a revision</h4><fieldset disabled={busy}><label>Revision code<input name="revision" required maxLength={40} /></label><label>Revision date<input name="revision_date" type="date" required defaultValue={new Date().toISOString().slice(0, 10)} /></label><label className="document-wide">Change summary<textarea name="change_summary" maxLength={4000} rows={3} /></label><div className="document-form-actions"><button className="primary-action compact-action" type="submit">Create revision</button><button className="secondary-action compact-action" type="button" onClick={() => setCreateRevision(false)}>Cancel</button></div></fieldset></form>}
        <h4 className="revision-heading" id="document-revision-history">Revision history</h4>
        {revisions.length ? <ul className="document-revisions" role="list" aria-labelledby="document-revision-history">
          {revisions.map(item => <li key={item.id}><button type="button" className="revision-select" disabled={busy}
            onClick={() => setSelectedRevision(item.id)} aria-pressed={item.id === selectedRevision}>
            <span className="document-revision-label"><strong>{item.revision}</strong><span className="document-status" data-state={item.status}>{displayLabel(item.status)}</span></span>
            <span className="document-revision-meta">
              <span>{item.file_state === "clean" ? "PDF accepted" : `PDF ${item.file_state === "missing" ? "not uploaded" : item.file_state.replaceAll("_", " ")}`}{item.file_size != null && ` · ${formatSize(item.file_size)}`}</span>
              <span>Prepared <time dateTime={item.created_at}>{formatDate(item.created_at)}</time></span>
              {item.id === selected.current_revision_id && selected.status !== "obsolete" && <strong>Current release</strong>}
            </span>
          </button></li>)}
        </ul> : <p className="workspace-subtitle">No revisions yet.</p>}
        {revision && <div className="revision-actions"><div><strong>Revision {revision.revision}</strong><p>{revision.change_summary || "No change summary provided."}</p>{revision.file_sha256 && <small>SHA-256 · {revision.file_sha256}</small>}</div>
          <dl className="revision-decisions"><div><dt>Revision date</dt><dd>{formatDate(revision.revision_date)}</dd></div><div><dt>Prepared by</dt><dd>{revision.prepared_by_display_name ?? `User ${revision.prepared_by_user_id.slice(0, 8)}`} · {formatDate(revision.created_at, true)}</dd></div><div><dt>Reviewed by</dt><dd>{revision.reviewed_by_display_name ?? (revision.reviewed_by_user_id ? `User ${revision.reviewed_by_user_id.slice(0, 8)}` : "Not reviewed")}{revision.review_date && ` · ${formatDate(revision.review_date)}`}</dd></div><div><dt>Approved by</dt><dd>{revision.approved_by_display_name ?? (revision.approved_by_user_id ? `User ${revision.approved_by_user_id.slice(0, 8)}` : "Not approved")}{revision.approved_by_user_id && revision.review_date && ` · ${formatDate(revision.review_date)}`}</dd></div><div><dt>Effective date</dt><dd>{formatDate(revision.effective_date)}</dd></div></dl>
          {canAuthor && revision.status === "draft" && revision.file_state === "missing" && <label className="upload-control"><Upload size={16} aria-hidden="true" /> Attach PDF<input type="file" accept="application/pdf,.pdf" disabled={busy} onChange={(event) => { void uploadFile(event.target.files?.[0]); event.currentTarget.value = ""; }} /></label>}
          {canReview && ["draft", "rejected"].includes(revision.status) && <button type="button" className="secondary-action compact-action" disabled={busy} onClick={() => void command("submit")}>Submit for review</button>}
          {canReview && revision.status === "under_review" && <button type="button" className="secondary-action compact-action" disabled={busy} onClick={() => void command("reject")}>Reject</button>}
          {canApprove && revision.status === "under_review" && <button type="button" className="primary-action compact-action" disabled={busy || revision.file_state !== "clean" || revision.prepared_by_user_id === userId} onClick={() => void command("approve")}>Approve</button>}
          {canRelease && revision.status === "approved" && <button type="button" className="primary-action compact-action" disabled={busy || revision.file_state !== "clean"} onClick={() => void command("release")}>Release</button>}
          {revision.file_state === "clean" && caps.includes("documents.read") && <a className="secondary-action compact-action" href={`${api}/documents/${selected.id}/revisions/${revision.id}/file`}>Download PDF</a>}
        </div>}
      </section>}
    </div>
    </>}
  </section>;
}
