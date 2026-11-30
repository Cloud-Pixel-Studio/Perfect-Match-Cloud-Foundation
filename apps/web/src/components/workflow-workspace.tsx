"use client";

import { GitBranch, ListChecks, Plus, Rocket, Workflow } from "lucide-react";
import { FormEvent, useCallback, useEffect, useRef, useState } from "react";

import { RecordWorkspaceSkeleton } from "./record-workspace-skeleton";
import { ModalDialog } from "./modal-dialog";
import { RegisterBack, RegisterEntry, WorkspaceHeader, useRegisterNavigation } from "./workspace-register";
import type { WorkspaceTarget } from "../lib/workspace-navigation";

type Props = { role: string; target?: WorkspaceTarget | null };
type Definition = { id: string; code: string; name: string; description: string | null; status: string };
type Version = { id: string; definition_id: string; version_number: number; status: string };
type Step = { id: string; step_key: string; name: string; step_type: string; is_start: boolean; position: number };
type Transition = { id: string; from_step_id: string; to_step_id: string; transition_key: string; label: string };
type Assignment = { id: string; step_id: string; target_type: string; target_user_id: string | null; target_organization_unit_id: string | null; target_application_role: string | null };
type Member = { id: string; display_name: string; role: string };
type Instance = { id: string; workflow_version_id: string; title: string; reference: string | null; status: string; current_step_id: string; row_version: number };
type Action = { id: string; transition_key: string; label: string; to_step_id: string };
type Event = { id: string; instance_id: string; workflow_version_id: string; event_type: string; occurred_at: string; actor_user_id: string; reason: string | null };
type WorkflowEditor =
  | { kind: "step"; item: Step; value: string }
  | { kind: "transition"; item: Transition; value: string }
  | { kind: "assignment"; item: Assignment; value: string };
const api = "/api/identity";

function csrf(): string {
  const item = document.cookie.split("; ").find((cookie) => cookie.startsWith("pm_csrf="));
  return item ? decodeURIComponent(item.split("=").slice(1).join("=")) : "";
}

async function call(path: string, init?: RequestInit): Promise<Response> {
  return fetch(`${api}${path}`, {
    credentials: "include", ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}), ...(init?.method && init.method !== "GET" ? { "X-CSRF-Token": csrf() } : {}) },
  });
}

async function detail(response: Response, fallback: string): Promise<string> {
  try { const body = (await response.json()) as { detail?: string }; return typeof body.detail === "string" ? body.detail : fallback; } catch { return fallback; }
}

export function WorkflowWorkspace({ role, target }: Props) {
  const canWrite = role === "owner" || role === "admin";
  const [definitions, setDefinitions] = useState<Definition[]>([]);
  const [instances, setInstances] = useState<Instance[]>([]);
  const [selected, setSelected] = useState<Definition | null>(null);
  const [versions, setVersions] = useState<Version[]>([]);
  const [version, setVersion] = useState<Version | null>(null);
  const [steps, setSteps] = useState<Step[]>([]);
  const [transitions, setTransitions] = useState<Transition[]>([]);
  const [assignments, setAssignments] = useState<Assignment[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [instanceDetails, setInstanceDetails] = useState<{ key: string; history: Event[]; actions: Action[] } | null>(null);
  const [instanceError, setInstanceError] = useState("");
  const [instanceBusy, setInstanceBusy] = useState(false);
  const [instanceRefresh, setInstanceRefresh] = useState(0);
  const [selectedInstance, setSelectedInstance] = useState<Instance | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [view, setView] = useState<"instances" | "definitions">("instances");
  const [newDefinition, setNewDefinition] = useState({ code: "", name: "" });
  const [newStep, setNewStep] = useState({ step_key: "", name: "", step_type: "task", is_start: false });
  const [newTransition, setNewTransition] = useState({ from_step_id: "", to_step_id: "", transition_key: "", label: "" });
  const [newAssignment, setNewAssignment] = useState({ step_id: "", target_type: "application_role", target_user_id: "", target_application_role: "member" });
  const [newInstance, setNewInstance] = useState({ workflow_version_id: "", title: "", reference: "" });
  const [cancelReason, setCancelReason] = useState("");
  const [initialLoading, setInitialLoading] = useState(true);
  const [editor, setEditor] = useState<WorkflowEditor | null>(null);
  const [editorError, setEditorError] = useState("");
  const [editorBusy, setEditorBusy] = useState(false);
  const [definitionLoading, setDefinitionLoading] = useState(false);
  const definitionRequest = useRef(0);
  const versionRequest = useRef(0);
  const {
    detailOpen: definitionOpen, heading: definitionHeading, registerHeading: definitionRegisterHeading,
    entry: definitionEntry, openDetail: openDefinition, returnToRegister: backToDefinitions,
  } = useRegisterNavigation();
  const {
    detailOpen: instanceOpen, heading: instanceHeading, registerHeading: instanceRegisterHeading,
    entry: instanceEntry, openDetail: openInstance, returnToRegister: backToInstances,
  } = useRegisterNavigation(target?.source === "workflow");
  const instanceId = selectedInstance?.id;
  const instanceVersion = selectedInstance?.workflow_version_id;
  const instanceRevision = selectedInstance?.row_version;
  const instanceKey = `${instanceId}:${instanceRevision}`;
  const instanceStatus = selectedInstance?.status;
  const currentDetails = instanceDetails?.key === instanceKey ? instanceDetails : null;

  const load = useCallback(async (signal?: AbortSignal) => {
    setInitialLoading(true);
    setError("");
    try {
      const [definitionResponse, instanceResponse, memberResponse] = await Promise.all([call("/workflows", { signal }), call("/workflow-instances", { signal }), call("/organization/members", { signal })]);
      if (!definitionResponse.ok || !instanceResponse.ok || !memberResponse.ok) throw new Error("Workflow workspace could not be loaded.");
      const [nextDefinitions, rows, people] = await Promise.all([definitionResponse.json() as Promise<Definition[]>, instanceResponse.json() as Promise<Instance[]>, memberResponse.json() as Promise<Member[]>]);
      if (signal?.aborted) return;
      if (![nextDefinitions, rows, people].every(Array.isArray)) throw new Error("The workflow register could not be verified.");
      setDefinitions(nextDefinitions); setInstances(rows); setMembers(people);
      const requested = target?.source === "workflow" ? rows.find((item) => item.id === target.recordId) : undefined;
      setSelectedInstance(current => (current ? rows.find(item => item.id === current.id) : requested) ?? null);
      setInstanceRefresh(value => value + 1);
    } catch {
      if (!signal?.aborted) {
        setDefinitions([]); setInstances([]); setMembers([]); setSelected(null); setSelectedInstance(null);
        setError("The workflow register could not be loaded. Try refreshing.");
      }
    } finally { if (!signal?.aborted) setInitialLoading(false); }
  }, [target]);

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => void load(controller.signal), 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [load]);

  useEffect(() => {
    if (!instanceId || !instanceVersion) return;
    const controller = new AbortController();
    const path = `/workflow-instances/${instanceId}`;
    const timer = window.setTimeout(() => {
      setInstanceError(""); setInstanceDetails(null);
      void Promise.all([
        call(`${path}/history?limit=100`, { signal: controller.signal }),
        instanceStatus === "active" && role !== "auditor" ? call(`${path}/actions`, { signal: controller.signal }) : Promise.resolve(null),
      ]).then(async ([historyResponse, actionsResponse]) => {
        if (!historyResponse.ok || (actionsResponse && !actionsResponse.ok)) throw new Error("access");
        const history = await historyResponse.json() as Event[];
        const actions = actionsResponse ? await actionsResponse.json() as Action[] : [];
        if (!Array.isArray(history) || history.some(event => event?.instance_id !== instanceId || event.workflow_version_id !== instanceVersion) || !Array.isArray(actions)) throw new Error("scope");
        if (!controller.signal.aborted) setInstanceDetails({ key: instanceKey, history, actions });
      }).catch(() => {
        if (!controller.signal.aborted) setInstanceError("The instance history and actions could not be verified. Refresh the workspace.");
      });
    }, 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [instanceId, instanceVersion, instanceKey, instanceStatus, instanceRefresh, role]);

  async function choose(definition: Definition) {
    const request = ++definitionRequest.current;
    ++versionRequest.current;
    setDefinitionLoading(true); setError("");
    setSelected(definition); setVersion(null); setVersions([]); setSteps([]); setTransitions([]); setAssignments([]);
    setNewInstance(current => ({ ...current, workflow_version_id: "" }));
    try {
      const response = await call(`/workflows/${definition.id}/versions`);
      if (!response.ok) throw new Error("versions");
      const rows = (await response.json()) as Version[];
      if (request !== definitionRequest.current) return;
      if (!Array.isArray(rows) || rows.some(row => row?.definition_id !== definition.id)) throw new Error("scope");
      setVersions(rows);
      if (rows[0]) await chooseVersion(rows[0]);
    } catch { if (request === definitionRequest.current) setError("Workflow versions could not be verified. Refresh to retry."); }
    finally { if (request === definitionRequest.current) setDefinitionLoading(false); }
  }

  async function chooseVersion(row: Version) {
    const request = ++versionRequest.current;
    setVersion(row); setSteps([]); setTransitions([]); setAssignments([]); setDefinitionLoading(true); setError("");
    try {
      const responses = await Promise.all(["steps", "transitions", "assignments"].map(path => call(`/workflows/versions/${row.id}/${path}`)));
      if (responses.some(response => !response.ok)) throw new Error("version");
      const [nextSteps, nextTransitions, nextAssignments] = await Promise.all(responses.map(response => response.json()));
      if (request !== versionRequest.current) return;
      if ([nextSteps, nextTransitions, nextAssignments].some(items => !Array.isArray(items) || items.some(item => item?.workflow_version_id !== row.id))) throw new Error("scope");
      setSteps(nextSteps as Step[]); setTransitions(nextTransitions as Transition[]); setAssignments(nextAssignments as Assignment[]);
      setNewInstance(current => ({ ...current, workflow_version_id: row.status === "published" ? row.id : "" }));
    } catch { if (request === versionRequest.current) { setVersion(null); setError("This workflow version could not be loaded. Select the version to retry."); } }
    finally { if (request === versionRequest.current) setDefinitionLoading(false); }
  }

  async function submitDefinition(event: FormEvent) {
    event.preventDefault(); setMessage(""); const response = await call("/workflows", { method: "POST", body: JSON.stringify({ ...newDefinition, description: null }) });
    if (response.ok) { setMessage("Workflow definition created."); setNewDefinition({ code: "", name: "" }); await load(); }
    else setError(await detail(response, "The definition could not be created."));
  }

  async function createVersion() {
    if (!selected) return; const response = await call(`/workflows/${selected.id}/versions`, { method: "POST" });
    if (response.ok) { const row = (await response.json()) as Version; await choose(selected); await chooseVersion(row); setMessage("Draft version created."); } else setError(await detail(response, "The draft could not be created."));
  }

  async function addStep(event: FormEvent) {
    event.preventDefault(); if (!version) return; const response = await call(`/workflows/versions/${version.id}/steps`, { method: "POST", body: JSON.stringify({ ...newStep, position: steps.length }) });
    if (response.ok) { setNewStep({ step_key: "", name: "", step_type: "task", is_start: false }); await chooseVersion(version); } else setError(await detail(response, "The step could not be saved."));
  }

  async function addTransition(event: FormEvent) {
    event.preventDefault(); if (!version) return; const response = await call(`/workflows/versions/${version.id}/transitions`, { method: "POST", body: JSON.stringify(newTransition) });
    if (response.ok) { setNewTransition({ from_step_id: "", to_step_id: "", transition_key: "", label: "" }); await chooseVersion(version); } else setError(await detail(response, "The transition could not be saved."));
  }

  async function addAssignment(event: FormEvent) {
    event.preventDefault(); if (!version) return;
    const body = { ...newAssignment, target_user_id: newAssignment.target_type === "user" ? newAssignment.target_user_id : null, target_application_role: newAssignment.target_type === "application_role" ? newAssignment.target_application_role : null, target_organization_unit_id: null };
    const response = await call(`/workflows/versions/${version.id}/assignments`, { method: "POST", body: JSON.stringify(body) });
    if (response.ok) { setNewAssignment({ step_id: "", target_type: "application_role", target_user_id: "", target_application_role: "member" }); await chooseVersion(version); } else setError(await detail(response, "The assignment could not be saved."));
  }

  function openEditor(next: WorkflowEditor) {
    setEditorError("");
    setEditor(next);
  }

  async function saveEditor(event: FormEvent) {
    event.preventDefault();
    if (!version || !editor || !editor.value.trim() || editorBusy) return;
    setEditorBusy(true);
    setEditorError("");
    try {
      let response: Response;
      let successMessage: string;
      let failureMessage: string;
      if (editor.kind === "step") {
        const item = editor.item;
        response = await call(`/workflows/versions/${version.id}/steps/${item.id}`, { method: "PATCH", body: JSON.stringify({ step_key: item.step_key, name: editor.value.trim(), description: null, step_type: item.step_type, is_start: item.is_start, position: item.position }) });
        successMessage = "Step updated.";
        failureMessage = "The step could not be updated.";
      } else if (editor.kind === "transition") {
        const item = editor.item;
        response = await call(`/workflows/versions/${version.id}/transitions/${item.id}`, { method: "PATCH", body: JSON.stringify({ from_step_id: item.from_step_id, to_step_id: item.to_step_id, transition_key: item.transition_key, label: editor.value.trim() }) });
        successMessage = "Transition updated.";
        failureMessage = "The transition could not be updated.";
      } else {
        const item = editor.item;
        response = await call(`/workflows/versions/${version.id}/assignments/${item.id}`, { method: "PATCH", body: JSON.stringify({
          step_id: item.step_id,
          target_type: item.target_type,
          target_user_id: item.target_type === "user" ? editor.value : null,
          target_organization_unit_id: item.target_organization_unit_id,
          target_application_role: item.target_type === "application_role" ? editor.value : null,
        }) });
        successMessage = "Assignment updated.";
        failureMessage = "The assignment could not be updated.";
      }
      if (response.ok) {
        setMessage(successMessage);
        setEditor(null);
        await chooseVersion(version);
      } else {
        setEditorError(await detail(response, failureMessage));
      }
    } catch {
      setEditorError("The change could not be confirmed. Refresh the workflow version before retrying.");
    } finally {
      setEditorBusy(false);
    }
  }

  async function publish() {
    if (!version) return; const response = await call(`/workflows/versions/${version.id}/publish`, { method: "POST" });
    if (response.ok && selected) { await choose(selected); setMessage("Version published."); }
    else if (!response.ok) setError(await detail(response, "Publication validation failed."));
  }

  async function startInstance(event: FormEvent) {
    event.preventDefault(); const response = await call("/workflow-instances", { method: "POST", body: JSON.stringify(newInstance) });
    if (response.ok) { setNewInstance({ workflow_version_id: "", title: "", reference: "" }); setMessage("Instance started."); await load(); } else setError(await detail(response, "The instance could not be started."));
  }

  function inspectInstance(item: Instance) {
    if (selectedInstance?.id !== item.id) { setSelectedInstance(item); setCancelReason(""); setInstanceError(""); }
    openInstance();
  }

  async function transitionInstance(item: Instance, action: Action) {
    if (instanceBusy || item.id !== instanceId || !currentDetails?.actions.some(choice => choice.id === action.id)) return;
    setInstanceBusy(true); setMessage(""); setError("");
    try {
      const response = await call(`/workflow-instances/${item.id}/transition`, { method: "POST", body: JSON.stringify({ transition_id: action.id, expected_version: item.row_version }) });
      if (response.ok) { setMessage(`${item.title} transitioned.`); await load(); }
      else {
        const message = await detail(response, "The workflow action could not be completed.");
        await load(); setError(message);
      }
    } catch { setInstanceError("The action could not be confirmed. Refresh before retrying."); }
    finally { setInstanceBusy(false); }
  }

  async function cancelSelected() {
    if (!canWrite || instanceBusy || !selectedInstance || selectedInstance.status !== "active" || !currentDetails || !cancelReason.trim()) return;
    setInstanceBusy(true); setMessage(""); setError("");
    try {
      const response = await call(`/workflow-instances/${selectedInstance.id}/cancel`, { method: "POST", body: JSON.stringify({ reason: cancelReason }) });
      if (response.ok) { setMessage("Instance cancelled."); setCancelReason(""); await load(); }
      else setError(await detail(response, "The instance could not be cancelled."));
    } catch { setInstanceError("The cancellation could not be confirmed. Refresh before retrying."); }
    finally { setInstanceBusy(false); }
  }

  return <section className="workflow-workspace case-workspace" aria-labelledby="workflow-heading" aria-busy={initialLoading || instanceBusy}>
    <WorkspaceHeader id="workflow-heading" title="Workflows" icon={<Workflow size={22} aria-hidden="true" />}
      description="Review assigned actions, history and workflow definitions."
      refresh={{ label: "Refresh workflows", disabled: initialLoading || instanceBusy || definitionLoading || editorBusy, run: () => {
        void load();
        if (selected) void choose(selected);
      } }} />
    {error && <p className="denied-state" role="alert">{error}</p>}
    {message && <p className="workflow-message" role="status">{message}</p>}
    {initialLoading ? <RecordWorkspaceSkeleton label="Loading workflow workspace" /> : <>
      <nav className="shared-register-switcher workflow-views" aria-label="Workflow views">
        <button type="button" aria-pressed={view === "instances"} disabled={instanceBusy} onClick={() => setView("instances")}>Instances</button>
        <button type="button" aria-pressed={view === "definitions"} disabled={instanceBusy} onClick={() => setView("definitions")}>Definitions</button>
      </nav>
      {view === "instances" ? <div className="ncr-register-grid shared-record-grid shared-record-workspace" data-view={instanceOpen && selectedInstance ? "detail" : "register"} data-empty={!selectedInstance}>
        <aside className="shared-register-list" aria-label="Workflow instance register">
          <h3 ref={instanceRegisterHeading} tabIndex={-1}>Instances <span>{instances.length} visible</span></h3>
          {instances.length ? <ul className="ncr-record-list" role="list">{instances.map(item => <li id={`workflow-instance-${item.id}`} key={item.id}>
            <RegisterEntry code={item.reference || "Workflow instance"} title={item.title} state={item.status}
              detail={`Record v${item.row_version}`} icon={<ListChecks size={17} aria-hidden="true" />}
              active={selectedInstance?.id === item.id} disabled={instanceBusy}
              entryRef={selectedInstance?.id === item.id ? instanceEntry : undefined} select={() => inspectInstance(item)} />
          </li>)}</ul> : !error && <p className="ncr-empty">No workflow instances are visible.</p>}
        </aside>
        {selectedInstance && <article className="ncr-detail ncr-case-detail shared-register-detail" aria-labelledby="workflow-instance-title">
          <RegisterBack label="Back to workflow instances" disabled={instanceBusy} onBack={backToInstances} />
          <div className="ncr-detail-heading"><div><h3 ref={instanceHeading} id="workflow-instance-title" tabIndex={-1}>{selectedInstance.title}</h3>
            <div className="ncr-case-meta"><span className="ncr-case-state">{selectedInstance.status}</span></div></div></div>
          <dl className="ncr-metadata"><div><dt>Reference</dt><dd>{selectedInstance.reference || "Not recorded"}</dd></div>
            <div><dt>Record version</dt><dd>{selectedInstance.row_version}</dd></div>
            <div><dt>Current step</dt><dd>{steps.find(step => step.id === selectedInstance.current_step_id)?.name ?? selectedInstance.current_step_id.slice(0, 8)}</dd></div>
            <div><dt>Workflow version</dt><dd>{versions.find(item => item.id === selectedInstance.workflow_version_id)?.version_number ?? selectedInstance.workflow_version_id.slice(0, 8)}</dd></div>
          </dl>
          {instanceError ? <p className="denied-state" role="alert">{instanceError}</p> : currentDetails ? <>
            {selectedInstance.status === "active" && role !== "auditor" && <section className="ncr-read-section" aria-label="Available workflow actions">
              <h4>Available actions</h4>
              {currentDetails.actions.length ? <div className="instance-actions">{currentDetails.actions.map(action => <button key={action.id}
                className="primary-action compact-action" type="button" disabled={instanceBusy} onClick={() => void transitionInstance(selectedInstance, action)}>
                <GitBranch size={16} aria-hidden="true" /> {action.label}
              </button>)}</div> : <p className="qms-history-caption">You have no actions at the current step.</p>}
            </section>}
            <section className="ncr-read-section" aria-label="Workflow history">
              <h4>History</h4>
              {currentDetails.history.length ? <ul className="step-list" role="list">{currentDetails.history.map(event => <li key={event.id}>
                <strong>{event.event_type.replaceAll("_", " ")}</strong>
                <small><time dateTime={event.occurred_at}>{new Date(event.occurred_at).toLocaleString()}</time>
                  {members.find(member => member.id === event.actor_user_id)?.display_name && ` · ${members.find(member => member.id === event.actor_user_id)?.display_name}`}</small>
                {event.reason && <p className="ncr-description">{event.reason}</p>}
              </li>)}</ul> : <p className="qms-history-caption">No history is recorded for this instance.</p>}
            </section>
            {canWrite && selectedInstance.status === "active" && <details className="control-guidance-read workflow-disclosure">
              <summary>Cancel instance</summary>
              <form className="workflow-form" onSubmit={event => { event.preventDefault(); void cancelSelected(); }}>
                <label>Cancellation reason<textarea required rows={2} maxLength={500} value={cancelReason} onChange={event => setCancelReason(event.target.value)} /></label>
                <button className="secondary-action compact-action" disabled={instanceBusy || !cancelReason.trim()} type="submit">Confirm cancellation</button>
              </form>
            </details>}
          </> : <RecordWorkspaceSkeleton label="Loading workflow history" />}
        </article>}
      </div> : <div className="ncr-register-grid shared-record-grid shared-record-workspace" data-view={definitionOpen && selected ? "detail" : "register"} data-empty={!selected}>
        <aside className="shared-register-list" aria-label="Workflow definition register">
          <h3 ref={definitionRegisterHeading} tabIndex={-1}>Definitions <span>{definitions.length} visible</span></h3>
          {definitions.length ? <ul className="ncr-record-list" role="list">{definitions.map(item => <li key={item.id}>
            <RegisterEntry code={item.code} title={item.name} state={item.status} detail="Workflow definition"
              icon={<Workflow size={17} aria-hidden="true" />} active={selected?.id === item.id} disabled={editorBusy}
              entryRef={selected?.id === item.id ? definitionEntry : undefined} select={() => {
                if (selected?.id !== item.id) void choose(item);
                openDefinition();
              }} />
          </li>)}</ul> : !error && <p className="ncr-empty">No workflow definitions yet.</p>}
          {canWrite && <details className="control-guidance-read workflow-disclosure"><summary>New definition</summary><form aria-label="New definition" className="workflow-form" onSubmit={(event) => void submitDefinition(event)}><label>Code<input required maxLength={40} value={newDefinition.code} onChange={(event) => setNewDefinition({ ...newDefinition, code: event.target.value })} /></label><label>Name<input required maxLength={160} value={newDefinition.name} onChange={(event) => setNewDefinition({ ...newDefinition, name: event.target.value })} /></label><button className="primary-action compact-action" type="submit"><Plus aria-hidden="true" size={17} /> Create definition</button></form></details>}
        </aside>
        {selected && <article className="ncr-detail ncr-case-detail shared-register-detail" aria-labelledby="workflow-definition-title">
          <RegisterBack label="Back to workflow definitions" disabled={editorBusy} onBack={backToDefinitions} />
          <div className="ncr-detail-heading"><div><p className="eyebrow">{selected.code}</p>
            <h3 ref={definitionHeading} id="workflow-definition-title" tabIndex={-1}>{selected.name}</h3>
            <div className="ncr-case-meta"><span className="ncr-case-state">{selected.status}</span></div></div>
            {canWrite && <button type="button" className="secondary-action compact-action" disabled={definitionLoading || editorBusy} onClick={() => void createVersion()}>
              <Plus size={16} aria-hidden="true" /> Draft version
            </button>}</div>
          {selected.description && <p className="ncr-description">{selected.description}</p>}
          {versions.length > 0 && <nav className="shared-register-switcher workflow-versions" aria-label="Workflow versions">
            {versions.map(item => <button key={item.id} type="button" aria-pressed={version?.id === item.id}
              disabled={editorBusy} onClick={() => void chooseVersion(item)}>v{item.version_number} · {item.status}</button>)}
          </nav>}
          {definitionLoading ? <RecordWorkspaceSkeleton label="Loading workflow version" /> : version && <>
            <div className="builder-heading"><h4>Version {version.version_number}</h4>
              {canWrite && version.status === "draft" && <button className="primary-action compact-action" type="button" onClick={() => void publish()}>
                <Rocket size={16} aria-hidden="true" /> Publish
              </button>}</div>
            <section className="ncr-read-section" aria-label="Workflow steps">
              <h4>Steps</h4>
              {steps.length ? <ol className="step-list">{steps.map(step => <li key={step.id}><strong>{step.name}</strong>
                <small>{step.step_key} · {step.step_type}{step.is_start ? " · start" : ""}</small>
                {canWrite && version.status === "draft" && <button className="secondary-action compact-action" type="button"
                  onClick={() => openEditor({ kind: "step", item: step, value: step.name })}>Edit step</button>}
              </li>)}</ol> : <p className="qms-history-caption">No steps defined.</p>}
              {canWrite && version.status === "draft" && <details className="control-guidance-read workflow-disclosure"><summary>Add step</summary><form aria-label="Add step" className="workflow-form" onSubmit={(event) => void addStep(event)}><label>Key<input required maxLength={40} value={newStep.step_key} onChange={(event) => setNewStep({ ...newStep, step_key: event.target.value })} /></label><label>Name<input required maxLength={160} value={newStep.name} onChange={(event) => setNewStep({ ...newStep, name: event.target.value })} /></label><label>Type<select value={newStep.step_type} onChange={(event) => setNewStep({ ...newStep, step_type: event.target.value })}><option value="task">Task</option><option value="approval">Approval</option><option value="end">End</option></select></label><label className="check-label"><input type="checkbox" checked={newStep.is_start} onChange={(event) => setNewStep({ ...newStep, is_start: event.target.checked })} /> Start step</label><button className="secondary-action compact-action" type="submit"><Plus aria-hidden="true" size={16} /> Add step</button></form></details>}
            </section>
            <section className="ncr-read-section" aria-label="Workflow transitions">
              <h4>Transitions</h4>
              {transitions.length ? <ul className="step-list" role="list">{transitions.map(item => <li key={item.id}><strong>{item.label}</strong>
                <small>{steps.find(step => step.id === item.from_step_id)?.name ?? "Previous step"} → {steps.find(step => step.id === item.to_step_id)?.name ?? "Next step"}</small>
                {canWrite && version.status === "draft" && <button className="secondary-action compact-action" type="button"
                  onClick={() => openEditor({ kind: "transition", item, value: item.label })}>Edit transition</button>}
              </li>)}</ul> : <p className="qms-history-caption">No transitions defined.</p>}
              {canWrite && version.status === "draft" && <details className="control-guidance-read workflow-disclosure"><summary>Add transition</summary><form aria-label="Add transition" className="workflow-form" onSubmit={(event) => void addTransition(event)}><label>From<select required value={newTransition.from_step_id} onChange={(event) => setNewTransition({ ...newTransition, from_step_id: event.target.value })}><option value="">Select step</option>{steps.map((step) => <option key={step.id} value={step.id}>{step.name}</option>)}</select></label><label>To<select required value={newTransition.to_step_id} onChange={(event) => setNewTransition({ ...newTransition, to_step_id: event.target.value })}><option value="">Select step</option>{steps.map((step) => <option key={step.id} value={step.id}>{step.name}</option>)}</select></label><label>Key<input required maxLength={40} value={newTransition.transition_key} onChange={(event) => setNewTransition({ ...newTransition, transition_key: event.target.value })} /></label><label>Label<input required maxLength={160} value={newTransition.label} onChange={(event) => setNewTransition({ ...newTransition, label: event.target.value })} /></label><button className="secondary-action compact-action" type="submit"><Plus aria-hidden="true" size={16} /> Add transition</button></form></details>}
            </section>
            <section className="ncr-read-section" aria-label="Workflow assignments">
              <h4>Assignments</h4>
              {assignments.length ? <ul className="step-list" role="list">{assignments.map(item => <li key={item.id}>
                <strong>{steps.find(step => step.id === item.step_id)?.name ?? "Assigned step"}</strong>
                <small>{item.target_application_role || members.find(member => member.id === item.target_user_id)?.display_name || item.target_type.replaceAll("_", " ")}</small>
                {canWrite && version.status === "draft" && ["user", "application_role"].includes(item.target_type) && <button className="secondary-action compact-action"
                  type="button" onClick={() => openEditor({ kind: "assignment", item, value: item.target_user_id ?? item.target_application_role ?? "" })}>Edit assignment</button>}
              </li>)}</ul> : <p className="qms-history-caption">No assignments defined.</p>}
              {canWrite && version.status === "draft" && <details className="control-guidance-read workflow-disclosure"><summary>Add assignment</summary><form aria-label="Add assignment" className="workflow-form" onSubmit={(event) => void addAssignment(event)}><label>Step<select required value={newAssignment.step_id} onChange={(event) => setNewAssignment({ ...newAssignment, step_id: event.target.value })}><option value="">Select step</option>{steps.filter((step) => step.step_type !== "end").map((step) => <option key={step.id} value={step.id}>{step.name}</option>)}</select></label><label>Target type<select value={newAssignment.target_type} onChange={(event) => setNewAssignment({ ...newAssignment, target_type: event.target.value })}><option value="application_role">Application role</option><option value="user">Member</option></select></label>{newAssignment.target_type === "user" ? <label>Member<select required value={newAssignment.target_user_id} onChange={(event) => setNewAssignment({ ...newAssignment, target_user_id: event.target.value })}><option value="">Select member</option>{members.map((member) => <option key={member.id} value={member.id}>{member.display_name}</option>)}</select></label> : <label>Role<select value={newAssignment.target_application_role} onChange={(event) => setNewAssignment({ ...newAssignment, target_application_role: event.target.value })}><option value="member">Member</option><option value="admin">Admin</option><option value="owner">Owner</option></select></label>}<button className="secondary-action compact-action" type="submit"><Plus aria-hidden="true" size={16} /> Add assignment</button></form></details>}
            </section>
          </>}
          {canWrite && !definitionLoading && versions.some(item => item.status === "published") && <details className="control-guidance-read workflow-disclosure"><summary>Start instance</summary><form aria-label="Start instance" className="workflow-form" onSubmit={(event) => void startInstance(event)}><label>Published version<select required value={newInstance.workflow_version_id} onChange={(event) => setNewInstance({ ...newInstance, workflow_version_id: event.target.value })}><option value="">Select published version</option>{versions.filter((item) => item.status === "published").map((item) => <option key={item.id} value={item.id}>v{item.version_number}</option>)}</select></label><label>Title<input required maxLength={200} value={newInstance.title} onChange={(event) => setNewInstance({ ...newInstance, title: event.target.value })} /></label><label>Reference<input maxLength={200} value={newInstance.reference} onChange={(event) => setNewInstance({ ...newInstance, reference: event.target.value })} /></label><button className="primary-action compact-action" type="submit"><Rocket aria-hidden="true" size={16} /> Start instance</button></form></details>}
        </article>}
      </div>}
    </>}
      {editor && <ModalDialog
        description="Review the value before saving. The workflow version remains in draft until it is published."
        onClose={() => { if (!editorBusy) setEditor(null); }}
        open
        title={editor.kind === "step" ? "Edit workflow step" : editor.kind === "transition" ? "Edit transition" : "Edit assignment"}
      >
        <form className="modal-dialog-form" onSubmit={(event) => void saveEditor(event)}>
          {editor.kind === "step" && <label>Step name<input autoFocus required maxLength={160} value={editor.value} onChange={(event) => setEditor({ ...editor, value: event.target.value })} /></label>}
          {editor.kind === "transition" && <label>Transition label<input autoFocus required maxLength={160} value={editor.value} onChange={(event) => setEditor({ ...editor, value: event.target.value })} /></label>}
          {editor.kind === "assignment" && editor.item.target_type === "application_role" && <label>Application role<select autoFocus required value={editor.value} onChange={(event) => setEditor({ ...editor, value: event.target.value })}><option value="member">Member</option><option value="admin">Administrator</option><option value="owner">Owner</option></select></label>}
          {editor.kind === "assignment" && editor.item.target_type === "user" && <label>Assigned member<select autoFocus required value={editor.value} onChange={(event) => setEditor({ ...editor, value: event.target.value })}>{members.map((member) => <option key={member.id} value={member.id}>{member.display_name} · {member.role}</option>)}</select></label>}
          {editorError && <p className="denied-state" role="alert">{editorError}</p>}
          <footer>
            <button className="secondary-action" disabled={editorBusy} onClick={() => setEditor(null)} type="button">Cancel</button>
            <button className="primary-action" disabled={editorBusy || !editor.value.trim()} type="submit">{editorBusy ? "Saving…" : "Save change"}</button>
          </footer>
        </form>
      </ModalDialog>}
  </section>;
}
