"use client";

import { Building2, ChevronDown, ChevronRight, Plus } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { RecordWorkspaceSkeleton } from "./record-workspace-skeleton";
import { RegisterBack, RegisterEntry, RegisterSearch, WorkspaceHeader, useRegisterNavigation } from "./workspace-register";

type Unit = { id: string; tenant_id: string; parent_id: string | null; unit_type: "site" | "department" | "team"; code: string; name: string; description: string | null; status: "active" | "archived" };
type Assignment = { id: string; tenant_id: string; unit_id: string; user_id: string; user_display_name: string | null; assignment_role: "member" | "lead"; is_primary: boolean; status: "active" | "inactive" };
type Member = { id: string; display_name: string; role: string };
type Directory = { revision: number; units?: Unit[]; members?: Member[]; error?: string };
type DirectoryAssignments = { key: string; rows?: Assignment[]; error?: string };
type Editor = { kind: "create" | "edit"; name: string; code: string };

const api = "/api/identity/organization";
const labels = { site: "Site", department: "Department", team: "Team" };
const types = ["site", "department", "team"] as const;
const pageSize = 100;

function csrfToken(): string {
  const item = document.cookie.split("; ").find(cookie => cookie.startsWith("pm_csrf="));
  return item ? decodeURIComponent(item.slice("pm_csrf=".length)) : "";
}

async function readRows<T>(resource: "units" | "members" | "assignments", tenantId: string, signal: AbortSignal, unitId?: string): Promise<T[]> {
  const rows: T[] = [];
  const limit = resource === "units" ? 1_000_000 : 10_000;
  for (let offset = 0; offset <= limit; offset += pageSize) {
    const params = new URLSearchParams({ limit: String(pageSize), offset: String(offset) });
    if (unitId) params.set("unit_id", unitId);
    const response = await fetch(`${api}/${resource}?${params}`, { credentials: "include", cache: "no-store", signal });
    if (!response.ok || (resource !== "assignments" && response.headers.get("X-Tenant-ID") !== tenantId)) throw new Error("Unverified organization data");
    const page = await response.json() as T[];
    if (!Array.isArray(page) || page.length > pageSize) throw new Error("Unverified organization page");
    rows.push(...page);
    if (page.length < pageSize) return rows;
  }
  throw new Error("Organization listing exceeds capacity");
}

function unitPath(unit: Unit, byId: ReadonlyMap<string, Unit>): string {
  const path: string[] = [];
  const visited = new Set([unit.id]);
  let current = unit.parent_id ? byId.get(unit.parent_id) : undefined;
  while (current && !visited.has(current.id)) {
    path.unshift(current.name);
    visited.add(current.id);
    current = current.parent_id ? byId.get(current.parent_id) : undefined;
  }
  return path.join(" / ") || (unit.parent_id ? "Parent unit unavailable" : "Company root");
}

export function OrganizationWorkspace({ role, tenantId, company }: { role: string; tenantId: string; company: string }) {
  const canEdit = role === "owner" || role === "admin";
  const [snapshot, setSnapshot] = useState<Directory | null>(null);
  const [assignmentSnapshot, setAssignmentSnapshot] = useState<DirectoryAssignments | null>(null);
  const [revision, setRevision] = useState(0);
  const [selectedId, setSelectedId] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState(false);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [draftParent, setDraftParent] = useState<string | null>(null);
  const [assignUser, setAssignUser] = useState("");
  const [assignRole, setAssignRole] = useState<"member" | "lead">("member");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [unconfirmed, setUnconfirmed] = useState(false);
  const mutation = useRef<AbortController | null>(null);
  const { detailOpen, setDetailOpen, heading, registerHeading, entry, create, openDetail, returnToRegister, returnFromCreate } = useRegisterNavigation();

  const directory = snapshot?.revision === revision ? snapshot : null;
  const units = directory?.units ?? [];
  const members = directory?.members ?? [];
  const selected = units.find(unit => unit.id === selectedId) ?? units[0] ?? null;
  const unitId = selected?.id;
  const pendingParent = draftParent ?? selected?.parent_id ?? "";
  const assignmentKey = `${tenantId}:${unitId}:${revision}`;
  const assignments = assignmentSnapshot?.key === assignmentKey ? assignmentSnapshot : null;
  const activeAssignments = assignments?.rows?.filter(item => item.status === "active") ?? [];
  const creating = editor?.kind === "create";
  const readOnly = saving || unconfirmed;
  const byId = new Map(units.map(unit => [unit.id, unit]));
  const matches = query ? units.filter(unit => `${unit.code} ${unit.name} ${labels[unit.unit_type]}`.toLowerCase().includes(query)) : [];
  const children = new Map<string | null, Unit[]>();
  for (const unit of units) {
    const parent = unit.parent_id && byId.has(unit.parent_id) ? unit.parent_id : null;
    const siblings = children.get(parent) ?? [];
    siblings.push(unit);
    children.set(parent, siblings);
  }
  const activeChildren = (children.get(unitId ?? "") ?? []).some(unit => unit.status === "active");
  const canArchive = Boolean(assignments?.rows) && !activeChildren && activeAssignments.length === 0;

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void Promise.all([
      readRows<Unit>("units", tenantId, signal),
      canEdit ? readRows<Member>("members", tenantId, signal) : Promise.resolve([]),
    ]).then(([units, members]) => {
      if (units.some(row => row?.tenant_id !== tenantId) || new Set(units.map(row => row.id)).size !== units.length) throw new Error("Unverified units");
      if (!signal.aborted) setSnapshot({ revision, units, members });
    }).catch(() => {
      if (!signal.aborted) setSnapshot({ revision, error: "Organization data could not be verified. Refresh to try again." });
    });
    return () => controller.abort();
  }, [tenantId, canEdit, revision]);

  useEffect(() => {
    if (!unitId) return;
    const controller = new AbortController();
    const { signal } = controller;
    void readRows<Assignment>("assignments", tenantId, signal, unitId).then(rows => {
      if (rows.some(row => row?.tenant_id !== tenantId || row?.unit_id !== unitId)) throw new Error("Unverified assignments");
      if (!signal.aborted) setAssignmentSnapshot({ key: assignmentKey, rows });
    }).catch(() => {
      if (!signal.aborted) setAssignmentSnapshot({ key: assignmentKey, error: "Assignments could not be verified for this unit. Refresh to try again." });
    });
    return () => controller.abort();
  }, [tenantId, unitId, assignmentKey]);

  useEffect(() => () => mutation.current?.abort(), []);

  async function mutate<T extends { tenant_id: string }>(path: string, method: "POST" | "PATCH", body: object | undefined, matches: (row: T) => boolean, success: string) {
    if (!canEdit || mutation.current || unconfirmed) return null;
    const controller = new AbortController();
    const { signal } = controller;
    mutation.current = controller;
    setSaving(true); setNotice(""); setError("");
    try {
      const response = await fetch(api + path, {
        method, credentials: "include", signal, headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken() },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (signal.aborted) return null;
      if (response.status === 401 || response.status === 403) {
        setSnapshot({ revision, error: "Organization access changed. Refresh your access." });
        setEditor(null); return null;
      }
      if (response.status >= 500) throw new Error("Unconfirmed outcome");
      if (!response.ok) {
        setError(response.status === 409 ? "The organization structure changed. Refresh and review the selected unit." : "The change could not be saved. Review the fields and try again.");
        return null;
      }
      const row = await response.json() as T;
      if (signal.aborted) return null;
      if (row?.tenant_id !== tenantId || !matches(row)) throw new Error("Unconfirmed outcome");
      setNotice(success);
      setRevision(value => value + 1);
      return row;
    } catch {
      if (!signal.aborted) {
        setUnconfirmed(true);
        setError("The change could not be confirmed. Refresh the organization before retrying.");
      }
      return null;
    } finally {
      if (mutation.current === controller) mutation.current = null;
      if (!signal.aborted) setSaving(false);
    }
  }

  function toggle(unitId: string) {
    setExpanded(current => {
      const next = new Set(current);
      if (next.has(unitId)) next.delete(unitId); else next.add(unitId);
      return next;
    });
  }

  function openUnit(unit: Unit) {
    if (unit.id !== selected?.id || creating) {
      setEditor(null); setDraftParent(null); setAssignUser(""); setAssignRole("member"); setNotice(""); setError("");
    }
    setSelectedId(unit.id);
    openDetail();
  }

  function renderUnit(unit: Unit, nested = false): ReactNode {
    const branches = children.get(unit.id) ?? [];
    const open = expanded.has(unit.id);
    const active = selected?.id === unit.id && !creating;
    return <li key={unit.id} className="organization-entry">
      <div className="organization-entry-row">
        {nested && branches.length > 0 && <button className="organization-branch-toggle" type="button"
          aria-expanded={open} aria-controls={`organization-children-${unit.id}`}
          aria-label={`${open ? "Collapse" : "Expand"} ${unit.name}`} onClick={() => toggle(unit.id)}>
          {open ? <ChevronDown size={17} aria-hidden="true" /> : <ChevronRight size={17} aria-hidden="true" />}
        </button>}
        <RegisterEntry code={unit.code} title={unit.name} state={unit.status} detail={nested ? labels[unit.unit_type] : unitPath(unit, byId)}
          icon={<Building2 size={17} aria-hidden="true" />} active={active} disabled={saving} entryRef={active ? entry : undefined}
          select={() => openUnit(unit)} />
      </div>
      {nested && branches.length > 0 && <ul id={`organization-children-${unit.id}`} role="list" hidden={!open} className="organization-children">
        {open && branches.map(child => renderUnit(child, true))}
      </ul>}
    </li>;
  }

  async function submitUnit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editor) return;
    const fields = { name: editor.name.trim(), code: editor.code.trim() };
    if (!fields.name || !fields.code) { setError("Enter a unit name and code."); return; }
    const saved = editor.kind === "create"
      ? await mutate<Unit>("/units", "POST", { ...fields, unit_type: "site" },
        row => row.unit_type === "site" && typeof row.id === "string" && row.code.toUpperCase() === fields.code.toUpperCase(), "Site added.")
      : selected && await mutate<Unit>(`/units/${selected.id}`, "PATCH", fields, row => row.id === selected.id, "Unit updated.");
    if (saved) { setSelectedId(saved.id); setEditor(null); }
  }

  const unitEditor = editor && <form className="organization-command" aria-label={creating ? "New site" : "Edit unit"} onSubmit={submitUnit}>
    <fieldset disabled={readOnly}>
      <label>Name<input required maxLength={160} value={editor.name} onChange={event => setEditor({ ...editor, name: event.target.value })} /></label>
      <label>Code<input required maxLength={40} value={editor.code} onChange={event => setEditor({ ...editor, code: event.target.value })} /></label>
    </fieldset>
    <div className="ncr-form-actions"><button className="primary-action compact-action" type="submit" disabled={readOnly}>{creating ? "Create site" : "Save unit"}</button>
      <button className="secondary-action compact-action" type="button" disabled={saving} onClick={() => {
        setEditor(null);
        if (creating) returnFromCreate(); else heading.current?.focus();
      }}>Cancel editing</button></div>
  </form>;

  return <section className="organization-workspace case-workspace shared-record-workspace"
    data-view={detailOpen && (creating || selected) ? "detail" : "register"} aria-labelledby="organization-workspace-heading" aria-busy={!directory || saving}>
    <WorkspaceHeader id="organization-workspace-heading" title="Organization" icon={<Building2 size={22} aria-hidden="true" />}
      context={company} description="Browse sites, departments and teams, and review their assigned people."
      refresh={{ label: "Refresh organization", disabled: saving || !directory, run: () => {
        setUnconfirmed(false); setError(""); setNotice(""); setRevision(value => value + 1);
      } }} />
    {notice && <p role="status" className="workflow-message">{notice}</p>}
    {error && <p role="alert" className="denied-state">{error}</p>}
    {!directory && <RecordWorkspaceSkeleton label="Loading organization structure" />}
    {directory?.error && <p role="alert" className="denied-state">{directory.error}</p>}
    {directory?.units && <>
      <div className="shared-register-toolbar directory-toolbar"><div className="shared-register-tools">
        <RegisterSearch label="Find a unit" name="Search organization units" value={search} onChange={setSearch}
          disabled={saving} onSearch={() => {
            setQuery(search.trim().toLowerCase());
            setDetailOpen(false);
          }} />
        {canEdit && <button ref={create} className="primary-action compact-action" type="button" disabled={readOnly}
          onClick={() => {
            if (!creating) { setEditor({ kind: "create", name: "", code: "" }); setError(""); setNotice(""); }
            openDetail();
          }}><Plus size={16} aria-hidden="true" /> Add site</button>}
      </div></div>
      <div className="ncr-register-grid shared-record-grid" data-empty={!selected && !creating}>
        <aside className="shared-register-list" aria-label="Organization units">
          <h3 ref={registerHeading} tabIndex={-1}>Units <span>{query ? matches.length : units.length}</span></h3>
          {query ? matches.length ? <ul role="list" className="ncr-record-list">{matches.map(unit => renderUnit(unit))}</ul>
            : <p className="ncr-empty">No units match this search.</p>
            : units.length ? types.map(type => {
              const roots = (children.get(null) ?? []).filter(item => item.unit_type === type);
              return roots.length > 0 && <div className="organization-root-group" key={type}>
                <h4>{labels[type]}s</h4><ul role="list" className="ncr-record-list">{roots.map(unit => renderUnit(unit, true))}</ul>
              </div>;
            }) : <p className="ncr-empty">No organization units yet.</p>}
        </aside>
        {creating ? <section className="ncr-detail ncr-case-detail shared-register-detail" aria-labelledby="organization-unit-heading">
          <RegisterBack label="Back to organization units" disabled={saving} onBack={returnFromCreate} />
          <div className="ncr-detail-heading"><h3 id="organization-unit-heading" ref={heading} tabIndex={-1}>New site</h3></div>
          {unitEditor}
        </section> : selected && <section className="ncr-detail ncr-case-detail shared-register-detail" aria-labelledby="organization-unit-heading"
          onFocusCapture={() => { if (!detailOpen) setDetailOpen(true); }}>
          <RegisterBack label="Back to organization units" disabled={saving} onBack={returnToRegister} />
          <div className="ncr-detail-heading">
            <div><p className="eyebrow">{selected.code}</p><h3 id="organization-unit-heading" ref={heading} tabIndex={-1}>{selected.name}</h3>
              <div className="ncr-case-meta"><span className="ncr-case-state">{selected.status}</span><span>{labels[selected.unit_type]}</span></div></div>
            {canEdit && selected.status === "active" && !editor && <button type="button" className="secondary-action compact-action" disabled={readOnly}
              onClick={() => setEditor({ kind: "edit", name: selected.name, code: selected.code })}>Edit unit</button>}
          </div>
          <dl className="ncr-metadata"><div><dt>Parent path</dt><dd>{unitPath(selected, byId)}</dd></div>
            <div><dt>Active assignments</dt><dd>{assignments?.rows ? activeAssignments.length : "—"}</dd></div></dl>
          {selected.description && <p className="ncr-description">{selected.description}</p>}
          {unitEditor}
          <section className="ncr-read-section" aria-label="People assigned to this unit">
            <h4>Assigned people</h4>
            {!assignments && <p className="qms-history-caption" role="status">Loading assignments…</p>}
            {assignments?.error && <p className="denied-state" role="alert">{assignments.error}</p>}
            {assignments?.rows && (activeAssignments.length ? <ul className="step-list" role="list">{activeAssignments.map(item => <li key={item.id}>
              <strong>{item.user_display_name ?? "Assigned member"}</strong>
              <small>{item.assignment_role === "lead" ? "Organization lead" : "Organization member"}{item.is_primary ? " · Primary" : ""}</small>
            </li>)}</ul> : <p className="qms-history-caption">No active assignments for this unit.</p>)}
            {canEdit && selected.status === "active" && !editor && assignments?.rows && <details className="control-guidance-read organization-disclosure" key={selected.id}>
              <summary>Assign a member</summary>
              <form className="organization-command" aria-label="Assign a member" onSubmit={event => {
                event.preventDefault();
                const requested = assignUser;
                if (!requested) return;
                void mutate<Assignment>("/assignments", "POST", { unit_id: selected.id, user_id: requested, assignment_role: assignRole, is_primary: false },
                  row => row.unit_id === selected.id && row.user_id === requested && row.assignment_role === assignRole, "Member assigned.").then(row => { if (row) setAssignUser(""); });
              }}>
                <fieldset disabled={readOnly}>
                  <label>Member<select required value={assignUser} onChange={event => setAssignUser(event.target.value)}>
                    <option value="">Select a member</option>{members.filter(member => !activeAssignments.some(item => item.user_id === member.id)).map(member =>
                      <option key={member.id} value={member.id}>{member.display_name} ({member.role})</option>)}</select></label>
                  <label>Assignment role<select value={assignRole} onChange={event => setAssignRole(event.target.value as "member" | "lead")}>
                    <option value="member">Member</option><option value="lead">Lead</option></select></label>
                </fieldset>
                <p className="qms-history-caption">QMS permissions are assigned separately from unit roles.</p>
                <button type="submit" className="primary-action compact-action" disabled={readOnly || !assignUser}>Assign member</button>
              </form>
            </details>}
          </section>
          {canEdit && selected.status === "active" && !editor && <details className="control-guidance-read organization-disclosure" key={`structure-${selected.id}`}>
            <summary>Move or archive unit</summary>
            <form className="organization-command" aria-label="Move unit" onSubmit={event => {
              event.preventDefault();
              const parent = pendingParent || null;
              void mutate<Unit>(`/units/${selected.id}/move`, "POST", { parent_id: parent },
                row => row.id === selected.id && row.parent_id === parent, "Unit moved.").then(row => { if (row) setDraftParent(null); });
            }}>
              <fieldset disabled={readOnly}><label>Parent unit<select value={pendingParent} onChange={event => setDraftParent(event.target.value)}>
                <option value="">Company root</option>{units.filter(unit => unit.id !== selected.id && unit.status === "active").map(unit =>
                  <option key={unit.id} value={unit.id}>{unit.name} ({labels[unit.unit_type]})</option>)}</select></label></fieldset>
              <button type="submit" className="secondary-action compact-action" disabled={readOnly || (pendingParent || null) === selected.parent_id}>Move unit</button>
            </form>
            <div className="organization-command">
              {!canArchive && <p className="qms-history-caption">{activeChildren || activeAssignments.length
                ? "Review the active child units and assignments before archiving this unit."
                : "Assignments must be verified before archiving this unit."}</p>}
              <button type="button" className="secondary-action compact-action" disabled={readOnly || !canArchive}
              onClick={() => void mutate<Unit>(`/units/${selected.id}/archive`, "POST", undefined,
                row => row.id === selected.id && row.status === "archived", "Unit archived.")}>Archive unit</button></div>
          </details>}
        </section>}
      </div>
    </>}
  </section>;
}
