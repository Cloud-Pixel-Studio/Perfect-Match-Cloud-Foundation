"use client";

import { Archive, Network, Plus, RotateCcw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { RecordWorkspaceSkeleton } from "./record-workspace-skeleton";
import { RegisterBack, RegisterEntry, RegisterSearch, WorkspaceHeader, useRegisterNavigation } from "./workspace-register";

type Scope = { id: string; code: string; name: string; can_manage: boolean };
type Process = { id: string; unit_id: string; site_ids: string[]; code: string; name: string; process_type: string; department: string; description: string; inputs: string; outputs: string; status: string; row_version: number; parent_id: string | null; owner_user_id: string | null; sequence: number };
type Member = { id: string; display_name: string };
type Site = { id: string; code: string; name: string; unit_type: string; status: string };
type Draft = Pick<Process, "code" | "name" | "process_type" | "department" | "description" | "inputs" | "outputs" | "owner_user_id" | "parent_id" | "sequence" | "site_ids">;
const empty: Draft = { code: "", name: "", process_type: "core", department: "", description: "", inputs: "", outputs: "", owner_user_id: null, parent_id: null, sequence: 10, site_ids: [] };
const api = "/api/identity/processes";

export function ProcessWorkspace({ preferredUnitId, onUnitChange }: { preferredUnitId?: string; onUnitChange?: (unitId: string) => void }) {
  const [initialPreferredUnitId] = useState(preferredUnitId ?? "");
  const [scopes, setScopes] = useState<Scope[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [sites, setSites] = useState<Site[]>([]);
  const [scope, setScope] = useState("");
  const [rows, setRows] = useState<Process[]>([]);
  const [parentCandidates, setParentCandidates] = useState<Process[]>([]);
  const [parentSearch, setParentSearch] = useState("");
  const [findingParents, setFindingParents] = useState(false);
  const parentEpoch = useRef(0);
  const [selected, setSelected] = useState<Process | null>(null);
  const [draft, setDraft] = useState<Draft>(empty);
  const [search, setSearch] = useState("");
  const [appliedSearch, setAppliedSearch] = useState("");
  const [offset, setOffset] = useState(0);
  const [hasNext, setHasNext] = useState(false);
  const [busy, setBusy] = useState(false);
  const [initialLoading, setInitialLoading] = useState(true);
  const [scopeRefresh, setScopeRefresh] = useState(0);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [editor, setEditor] = useState<"new" | "edit" | null>(null);
  const epoch = useRef(0);
  const canManage = scopes.some((item) => item.id === scope && item.can_manage);
  const { detailOpen, setDetailOpen, heading, registerHeading, entry, create, openDetail, returnToRegister, returnFromCreate } = useRegisterNavigation();

  const load = useCallback(async (unit: string, pageOffset = 0, filter = "") => {
    const revision = ++epoch.current;
    setRows([]); setParentCandidates([]); ++parentEpoch.current; setFindingParents(false); setParentSearch(""); setMembers([]); setSelected(null);
    setDraft(empty); setConfirm(false); setEditor(null); setDetailOpen(false); setMessage(""); setError(""); setBusy(true);
    try {
      const [response, directory] = await Promise.all([fetch(`${api}?unit_id=${encodeURIComponent(unit)}&limit=51&offset=${pageOffset}&search=${encodeURIComponent(filter)}`), fetch("/api/identity/organization/members?limit=100")]);
      if (!directory.ok) throw new Error("Member directory unavailable. Try refreshing.");
      const people = await directory.json() as Member[];
      if (!response.ok) throw new Error("Unable to read processes. Refresh your access.");
      const data = await response.json() as Process[];
      if (epoch.current !== revision) return false;
      if (!Array.isArray(data) || data.some(row => row?.unit_id !== unit)) throw new Error("The process register did not match the selected unit. Refresh the workspace.");
      setAppliedSearch(filter); setOffset(pageOffset); setHasNext(data.length > 50);
      setMembers(people); setRows(data.slice(0, 50)); setParentCandidates(data.slice(0, 50)); setMessage("");
      return true;
    } catch (error) {
      if (epoch.current === revision) setError(error instanceof Error ? error.message : "Service unavailable.");
      return false;
    } finally { if (epoch.current === revision) setBusy(false); }
  }, [setDetailOpen]);

  useEffect(() => {
    const requestEpoch = epoch;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void fetch(`${api}/scopes`, { signal: controller.signal }).then(async (response) => {
        if (!response.ok) throw new Error("Access unavailable.");
        const [data, organizationRows] = await Promise.all([
          response.json() as Promise<Scope[]>,
          fetch("/api/identity/organization/units?limit=100", { signal: controller.signal }).then(async (unitsResponse) => {
            if (!unitsResponse.ok) throw new Error("Site directory unavailable.");
            return await unitsResponse.json() as Site[];
          }),
        ]);
        if (controller.signal.aborted) return;
        setScopes(data); setSites(organizationRows.filter((unit) => unit.unit_type === "site" && unit.status === "active"));
        if (initialPreferredUnitId && data.some((item) => item.id === initialPreferredUnitId)) { setScope(initialPreferredUnitId); void load(initialPreferredUnitId); }
      }).catch(() => { if (!controller.signal.aborted) setError("Process access could not be loaded. Refresh the page."); })
        .finally(() => { if (!controller.signal.aborted) setInitialLoading(false); });
    }, 0);
    return () => { window.clearTimeout(timer); controller.abort(); ++requestEpoch.current; };
  }, [initialPreferredUnitId, load, scopeRefresh]);

  function choose(row: Process | null) {
    ++parentEpoch.current; setParentSearch(""); setFindingParents(false);
    setParentCandidates(rows);
    setSelected(row); setDraft(row ? { code: row.code, name: row.name, process_type: row.process_type, department: row.department, description: row.description, inputs: row.inputs, outputs: row.outputs, owner_user_id: row.owner_user_id, parent_id: row.parent_id, sequence: row.sequence, site_ids: row.site_ids } : empty); setConfirm(false);
  }

  async function findParents() {
    const revision = epoch.current;
    const request = ++parentEpoch.current;
    setFindingParents(true); setError(""); setMessage("");
    try {
      const response = await fetch(`${api}?unit_id=${encodeURIComponent(scope)}&limit=100&search=${encodeURIComponent(parentSearch)}`);
      if (!response.ok) throw new Error("Parent search unavailable. Check your access.");
      const candidates = await response.json() as Process[];
      if (revision !== epoch.current || request !== parentEpoch.current) return;
      if (!Array.isArray(candidates) || candidates.some(row => row?.unit_id !== scope)) throw new Error("The parent search did not match the selected unit.");
      setParentCandidates(candidates);
      setMessage(candidates.length === 100 ? "Refine the parent search to see more specific results." : candidates.length ? "Parent search updated." : "No matching parent processes.");
    } catch (error) {
      if (revision === epoch.current && request === parentEpoch.current) setError(error instanceof Error ? error.message : "Search unavailable.");
    } finally { if (request === parentEpoch.current) setFindingParents(false); }
  }

  async function mutate(action: "save" | "archive" | "restore") {
    if (!canManage || busy || (action === "save" ? !editor || selected?.status === "archived" : !selected)) return;
    const revision = epoch.current;
    const cookie = document.cookie.split("; ").find((value) => value.startsWith("pm_csrf="));
    setBusy(true); setMessage(""); setError("");
    try {
      const path = selected ? `/${selected.id}${action === "save" ? "" : `/${action}`}` : "";
      const body = action !== "save" ? { expected_version: selected?.row_version } : selected ? { ...draft, expected_version: selected.row_version } : { ...draft, unit_id: scope };
      const response = await fetch(`${api}${path}`, { method: selected && action === "save" ? "PATCH" : "POST", headers: { "Content-Type": "application/json", "X-CSRF-Token": cookie ? decodeURIComponent(cookie.slice(8)) : "" }, body: JSON.stringify(body) });
      if (revision !== epoch.current) return;
      if (!response.ok) {
        if (response.status === 401 || response.status === 403 || response.status === 404) {
          choose(null); setRows([]); setMembers([]); setParentCandidates([]); setScopes([]); setScope(""); setEditor(null); setDetailOpen(false);
        }
        throw new Error(response.status === 409 ? "The record or its dependencies changed. Refresh before trying again." : "The change could not be saved. Check your access and fields.");
      }
      const refreshed = await load(scope, offset, appliedSearch);
      if (refreshed) setMessage("Process saved.");
    } catch (error) { if (revision === epoch.current) setError(error instanceof Error ? error.message : "Service unavailable."); }
    finally { setBusy(false); }
  }

  function selectProcess(row: Process) {
    if (selected?.id !== row.id) {
      choose(row); setEditor(null); setMessage(""); setError("");
    }
    openDetail();
  }

  function changeScope(next: string) {
    setScope(next); onUnitChange?.(next); setSearch("");
    if (next) { void load(next); return; }
    ++epoch.current;
    choose(null); setRows([]); setParentCandidates([]); setMembers([]); setOffset(0); setHasNext(false);
    setEditor(null); setDetailOpen(false); setError(""); setMessage("");
  }

  const creating = editor === "new";
  const hasDetail = Boolean(selected || creating);
  const owner = selected?.owner_user_id ? members.find(person => person.id === selected.owner_user_id)?.display_name ?? "Assigned member" : "Unassigned";
  return <section className="process-workspace case-workspace shared-record-workspace" data-view={detailOpen && hasDetail ? "detail" : "register"} aria-labelledby="process-title" aria-busy={initialLoading || busy}>
    <WorkspaceHeader id="process-title" title="Process register" icon={<Network size={22} aria-hidden="true" />}
      description="Define ownership, inputs, outputs and applicable sites."
      refresh={scope || error ? { label: "Refresh processes", disabled: initialLoading || busy, run: () => {
        if (scope) { void load(scope, offset, appliedSearch); return; }
        setInitialLoading(true); setError(""); setScopeRefresh(current => current + 1);
      } } : undefined} />
    {error && <p className="denied-state" role="alert">{error}</p>}
    {message && <p className="workflow-message" role="status">{message}</p>}
    {initialLoading ? <RecordWorkspaceSkeleton label="Loading process access" /> : <>
      <div className="shared-register-toolbar">
        <label>Organization scope<select value={scope} disabled={busy || !scopes.length} onChange={event => changeScope(event.target.value)}>
          <option value="">Select a unit</option>{scopes.map(item => <option key={item.id} value={item.id}>{item.code} · {item.name}</option>)}
        </select></label>
        {scope && <div className="shared-register-tools">
          <RegisterSearch label="Find by code or name" name="Find processes" value={search} onChange={setSearch} disabled={busy} onSearch={() => void load(scope, 0, search.trim())} />
          {canManage && <button ref={create} className="primary-action compact-action" type="button" disabled={busy} onClick={() => {
            if (!creating) { choose(null); setEditor("new"); setError(""); setMessage(""); }
            openDetail();
          }}><Plus size={16} aria-hidden="true" /> New process</button>}
        </div>}
      </div>
      {!scope ? <p className="ncr-empty">{scopes.length ? "Select an organizational unit to see its processes." : "No process access is assigned. Contact your organization owner."}</p>
        : busy && !hasDetail ? <RecordWorkspaceSkeleton label="Loading process register" />
        : <div className="ncr-register-grid shared-record-grid" data-empty={!hasDetail}>
          <aside aria-label="Process register" className="shared-register-list">
            <h3 ref={registerHeading} tabIndex={-1}>Processes <span>{rows.length} on this page</span></h3>
            {rows.length ? <ul className="ncr-record-list" role="list">{rows.map(row => <li key={row.id}>
              <RegisterEntry code={row.code} title={row.name} state={row.status} detail={row.process_type}
                icon={<Network size={17} aria-hidden="true" />} active={selected?.id === row.id} entryRef={selected?.id === row.id ? entry : undefined}
                disabled={busy} select={() => selectProcess(row)} />
            </li>)}</ul> : !error && <p className="ncr-empty">No processes match the selected unit and search.</p>}
            {(offset > 0 || hasNext) && <nav className="document-pagination" aria-label="Process pages">
              <button className="secondary-action compact-action" type="button" disabled={busy || offset === 0} onClick={() => void load(scope, Math.max(0, offset - 50), appliedSearch)}>Previous</button>
              <span>Page {Math.floor(offset / 50) + 1}</span>
              <button className="secondary-action compact-action" type="button" disabled={busy || !hasNext || offset >= 1_000_000} onClick={() => void load(scope, offset + 50, appliedSearch)}>Next</button>
            </nav>}
          </aside>
          {hasDetail && <article className="ncr-detail ncr-case-detail process-detail shared-register-detail" aria-labelledby="process-detail-title">
            <RegisterBack label="Back to process register" disabled={busy} onBack={creating ? returnFromCreate : returnToRegister} />
            <div className="ncr-detail-heading">
              <div>{selected && <p className="eyebrow">{selected.code}</p>}
                <h3 id="process-detail-title" ref={heading} tabIndex={-1}>{selected?.name ?? "Create process"}</h3>
                {selected && <div className="ncr-case-meta"><span className="ncr-case-state">{selected.status}</span><span>{selected.process_type}</span></div>}
              </div>
              {canManage && selected?.status === "active" && !editor && <button type="button" className="secondary-action compact-action" disabled={busy}
                onClick={() => { setEditor("edit"); setConfirm(false); setError(""); setMessage(""); }}>Edit process</button>}
            </div>
            {selected && <dl className="ncr-metadata ncr-case-priority">
              <div><dt>Responsible person</dt><dd>{owner}</dd></div>
              <div><dt>Department</dt><dd>{selected.department || "Not recorded"}</dd></div>
              <div><dt>Applicable sites</dt><dd>{selected.site_ids.length ? selected.site_ids.map(id => sites.find(site => site.id === id)?.name ?? "Assigned site").join(", ") : "None assigned"}</dd></div>
            </dl>}
            {editor && canManage ? <form aria-label={creating ? "Create process" : "Edit process"} onSubmit={event => { event.preventDefault(); void mutate("save"); }}>
                <fieldset disabled={busy}>
                  {(["code", "name", "department"] as const).map((key) => <label key={key}>{key[0].toUpperCase() + key.slice(1)}<input required={key !== "department"} maxLength={key === "code" ? 40 : 160} value={draft[key]} onChange={(event) => setDraft({ ...draft, [key]: event.target.value })} /></label>)}
                  <label>Responsible person<select value={draft.owner_user_id ?? ""} onChange={(event) => setDraft({ ...draft, owner_user_id: event.target.value || null })}><option value="">Unassigned</option>{draft.owner_user_id && !members.some((member) => member.id === draft.owner_user_id) && <option value={draft.owner_user_id}>Previous responsible person (unavailable)</option>}{members.map((member) => <option key={member.id} value={member.id}>{member.display_name}</option>)}</select></label>
                  <p>Responsibility does not grant system access.</p>
                  <label>Applicable sites<select multiple size={Math.min(6, Math.max(3, sites.length))} value={draft.site_ids} onChange={(event) => setDraft({ ...draft, site_ids: Array.from(event.currentTarget.selectedOptions, (option) => option.value) })}>{sites.map((site) => <option key={site.id} value={site.id}>{site.code} · {site.name}</option>)}</select></label>
                  <p>Choose every active site where this process applies. A process can be shared across sites in this tenant.</p>
                  <label>Find a parent process<input maxLength={160} value={parentSearch} onChange={(event) => setParentSearch(event.target.value)} placeholder="Search any process in this unit" /></label>
                  <button type="button" disabled={findingParents} onClick={() => void findParents()}>Find parent</button>
                  <label>Parent process<select value={draft.parent_id ?? ""} onChange={(event) => setDraft({ ...draft, parent_id: event.target.value || null })}><option value="">No parent</option>{draft.parent_id && !parentCandidates.some((row) => row.id === draft.parent_id && row.status === "active" && row.id !== selected?.id) && <option value={draft.parent_id}>Current parent (not available for selection)</option>}{parentCandidates.filter((row) => row.id !== selected?.id && row.status === "active").map((row) => <option key={row.id} value={row.id}>{row.code} · {row.name}</option>)}</select></label>
                  <label>Display order<input type="number" min={0} max={10000} required value={draft.sequence} onChange={(event) => setDraft({ ...draft, sequence: event.target.valueAsNumber })} /></label>
                  <label>Process type<select value={draft.process_type} onChange={(event) => setDraft({ ...draft, process_type: event.target.value })}>{["management", "core", "support", "other"].map((kind) => <option key={kind}>{kind}</option>)}</select></label>
                  {(["description", "inputs", "outputs"] as const).map((key) => <label key={key}>{key[0].toUpperCase() + key.slice(1)}<textarea maxLength={4000} rows={3} value={draft[key]} onChange={(event) => setDraft({ ...draft, [key]: event.target.value })} /></label>)}
                  <div className="ncr-form-actions ncr-wide">
                    <button className="primary-action compact-action" type="submit">Save process</button>
                    <button className="secondary-action compact-action" type="button" onClick={() => {
                      choose(selected); setEditor(null);
                      if (selected) heading.current?.focus(); else returnFromCreate();
                    }}>Cancel editing</button>
                  </div>
                </fieldset>
            </form> : selected && <>
              <section className="ncr-read-section" aria-label="Process definition">
                <h4>Process definition</h4>
                <p>{selected.description || "No description recorded."}</p>
                <dl className="ncr-narratives"><div><dt>Inputs</dt><dd>{selected.inputs || "Not recorded"}</dd></div><div><dt>Outputs</dt><dd>{selected.outputs || "Not recorded"}</dd></div></dl>
              </section>
              <details className="ncr-timeline"><summary>Register details</summary><dl className="ncr-metadata">
                <div><dt>Display order</dt><dd>{selected.sequence}</dd></div><div><dt>Version</dt><dd>{selected.row_version}</dd></div>
                <div><dt>Parent process</dt><dd>{selected.parent_id ? rows.find(row => row.id === selected.parent_id)?.name ?? "Linked process" : "No parent"}</dd></div>
              </dl></details>
      {canManage && selected && (selected.status === "archived" ? <button className="secondary-action compact-action" type="button" disabled={busy} onClick={() => void mutate("restore")}><RotateCcw aria-hidden="true" size={16} /> Restore process</button> : confirm ? <div className="process-confirm"><p>Archive {selected.code}? Active child processes must be archived first.</p><button className="secondary-action compact-action" type="button" disabled={busy} onClick={() => void mutate("archive")}><Archive aria-hidden="true" size={16} /> Confirm archive</button><button className="secondary-action compact-action" type="button" disabled={busy} onClick={() => setConfirm(false)}>Cancel</button></div> : <button className="secondary-action compact-action" type="button" disabled={busy} onClick={() => setConfirm(true)}><Archive aria-hidden="true" size={16} /> Archive process</button>)}
            </>}
          </article>}
        </div>}
    </>}
  </section>;
}
