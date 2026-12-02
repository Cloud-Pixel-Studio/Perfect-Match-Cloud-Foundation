"use client";

import { BookOpen, ClipboardCheck, GraduationCap, Plus } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { RecordWorkspaceSkeleton } from "./record-workspace-skeleton";
import { RegisterBack, RegisterEntry, RegisterSearch, useRegisterNavigation, WorkspaceHeader } from "./workspace-register";

import { Pagination, scoped, size, TrainingReadError, usePage, type Course, type Scoped } from "./training-workspace-data";
import { TrainingSessions } from "./training-sessions";
import { TrainingAssessments } from "./training-assessments";
import { TrainingAcknowledgment } from "./training-acknowledgment";
import { TrainingFollowUp, type FollowUpKind } from "./training-follow-up";

type Assignment = Scoped & {
  employee_id: string; employee_name: string; course_code: string; course_title: string;
  status: "assigned" | "completed" | "cancelled"; assigned_on: string; due_on: string | null;
  completed_on: string | null; row_version: number;
};
type Employee = Scoped & { full_name: string; job_title: string };
const statuses = { assigned: "Assigned", completed: "Completed", cancelled: "Cancelled" };
const today = () => new Date().toISOString().slice(0, 10);
const courseStatus = (course: Course) => course.status === "active" ? "Active" : "Archived";

function dueState(row: Assignment) {
  if (row.status !== "assigned" || !row.due_on) return "";
  const current = today();
  return row.due_on < current ? "Overdue" : row.due_on === current ? "Due today" : "";
}

function assignmentSummary(row: Assignment) {
  if (row.completed_on) return `Completed ${row.completed_on}`;
  const urgency = dueState(row);
  return row.due_on ? `${urgency ? `${urgency} · ` : ""}Due ${row.due_on}` : `Assigned ${row.assigned_on}`;
}

export function TrainingWorkspace({ tenantId, company, initialEmployeeId, onDraftChange }: {
  tenantId: string; company: string; initialEmployeeId?: string; onDraftChange: (active: boolean) => void;
}) {
  const [view, setView] = useState<"courses" | "sessions" | "assignments" | "follow-up">(initialEmployeeId ? "assignments" : "courses");
  const [employeeFilter, setEmployeeFilter] = useState(initialEmployeeId);
  const [focusedAssignment, setFocusedAssignment] = useState("");
  const [courseQuery, setCourseQuery] = useState({ search: "", includeArchived: false, offset: 0 });
  const [courseSearch, setCourseSearch] = useState("");
  const [assignmentQuery, setAssignmentQuery] = useState({ status: "", offset: 0 });
  const [peopleQuery, setPeopleQuery] = useState({ search: "", offset: 0 });
  const [selectedId, setSelectedId] = useState("");
  const [selectedAssignmentId, setSelectedAssignmentId] = useState("");
  const [courseEditor, setCourseEditor] = useState<Course | "new" | null>(null);
  const [assignmentCourse, setAssignmentCourse] = useState<Course | null>(null);
  const [closing, setClosing] = useState<{ id: string; command: "complete" | "cancel" } | null>(null);
  const [assessmentId, setAssessmentId] = useState("");
  const [acknowledgmentId, setAcknowledgmentId] = useState("");
  const [revision, setRevision] = useState(0);
  const [pending, setPending] = useState(false);
  const [nestedDraft, setNestedDraft] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const mutation = useRef<AbortController | null>(null);
  const courseEditorHeading = useRef<HTMLHeadingElement>(null);
  const completionForm = useRef<HTMLFormElement>(null);
  const {
    detailOpen: courseDetailOpen, setDetailOpen: courseSetDetailOpen, heading: courseHeading, registerHeading: courseRegisterHeading,
    entry: courseEntry, create: courseCreate, openDetail: courseOpenDetail,
    returnToRegister: courseReturnToRegister, returnFromCreate: courseReturnFromCreate,
  } = useRegisterNavigation();
  const {
    detailOpen: assignmentDetailOpen, setDetailOpen: assignmentSetDetailOpen, heading: assignmentHeading, registerHeading: assignmentRegisterHeading,
    entry: assignmentEntry, openDetail: assignmentOpenDetail, returnToRegister: assignmentReturnToRegister,
  } = useRegisterNavigation();
  const focusAssignment = useRef(false);
  const prefix = `/training/${tenantId}`;
  const courseParams = new URLSearchParams({
    search: courseQuery.search, include_archived: String(courseQuery.includeArchived),
    offset: String(courseQuery.offset), limit: String(size),
  });
  const assignmentParams = new URLSearchParams({ offset: String(assignmentQuery.offset), limit: String(size) });
  if (assignmentQuery.status) assignmentParams.set("status", assignmentQuery.status);
  if (employeeFilter) assignmentParams.set("employee_id", employeeFilter);
  if (focusedAssignment) assignmentParams.set("assignment_id", focusedAssignment);
  const employeeParams = new URLSearchParams({
    search: peopleQuery.search, offset: String(peopleQuery.offset), limit: String(size),
  });
  const catalog = usePage<Course>(tenantId, view === "courses" ? `${prefix}/courses?${courseParams}` : null, revision);
  const records = usePage<Assignment>(tenantId, view === "assignments" ? `${prefix}/assignments?${assignmentParams}` : null, revision);
  const employees = usePage<Employee>(tenantId, assignmentCourse ? `/employees/${tenantId}?${employeeParams}` : null, revision);
  const courses = catalog?.page?.items ?? [];
  const selected = courses.find(row => row.id === selectedId) ?? courses[0];
  const assignmentPage = records?.page?.items.every(row => (!focusedAssignment || row.id === focusedAssignment)
    && (!employeeFilter || row.employee_id === employeeFilter)) ? records.page : undefined;
  const assignments = assignmentPage?.items ?? [];
  const assignment = assignments.find(row => row.id === selectedAssignmentId) ?? assignments[0];
  const current = view === "courses" ? catalog : records;
  const editing = Boolean(courseEditor || assignmentCourse || closing || nestedDraft);
  const locked = pending || editing;

  useEffect(() => () => { mutation.current?.abort(); onDraftChange(false); }, [onDraftChange]);
  useLayoutEffect(() => onDraftChange(locked), [locked, onDraftChange]);
  useLayoutEffect(() => {
    if (courseEditor || assignmentCourse) courseEditorHeading.current?.focus();
  }, [courseEditor, assignmentCourse]);
  useLayoutEffect(() => { if (closing) completionForm.current?.focus(); }, [closing]);
  useLayoutEffect(() => {
    if (!focusAssignment.current || !assignment || !assignmentDetailOpen) return;
    focusAssignment.current = false;
    assignmentHeading.current?.focus();
  }, [assignment, assignmentHeading, assignmentDetailOpen]);

  function changeView(next: typeof view) {
    if (next === view || locked) return;
    setView(next);
    setCourseEditor(null);
    setAssignmentCourse(null);
    setClosing(null);
    setAssessmentId("");
    setAcknowledgmentId("");
    setFocusedAssignment("");
    courseSetDetailOpen(false);
    assignmentSetDetailOpen(false);
    focusAssignment.current = false;
    setError("");
    setNotice("");
    setRevision(value => value + 1);
  }

  function openFollowUp(id: string, kind: FollowUpKind) {
    changeView("assignments");
    setEmployeeFilter(undefined);
    setAssignmentQuery({ status: "", offset: 0 });
    setFocusedAssignment(id);
    setSelectedAssignmentId(id);
    assignmentSetDetailOpen(true);
    focusAssignment.current = true;
    if (kind === "competence") setAssessmentId(id);
    if (kind === "acknowledgments") setAcknowledgmentId(id);
  }

  async function save(path: string, method: "POST" | "PATCH", body: object, message: string, onSaved?: (row: Scoped) => void) {
    if (mutation.current) return;
    const controller = new AbortController();
    mutation.current = controller;
    setPending(true);
    setError("");
    setNotice("");
    try {
      const cookie = document.cookie.split("; ").find(part => part.startsWith("pm_csrf="))?.slice(8) ?? "";
      const row = await scoped<Scoped>(prefix + path, tenantId, controller.signal, {
        method, headers: { "Content-Type": "application/json", "X-CSRF-Token": decodeURIComponent(cookie) },
        body: JSON.stringify(body),
      });
      const expectedId = path.split("/")[2];
      if (row.tenant_id !== tenantId || (expectedId && row.id !== expectedId)) throw new Error("Unexpected record");
      if (controller.signal.aborted) return;
      setCourseEditor(null);
      setAssignmentCourse(null);
      setClosing(null);
      onSaved?.(row);
      setNotice(message);
      setRevision(value => value + 1);
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause === 409 || cause === 401 || cause === 403) {
        setError(cause === 409 ? "The change conflicts with existing records. Review the refreshed data before trying again."
          : "Training access changed. Check the refreshed records before trying again.");
        setCourseEditor(null);
        setAssignmentCourse(null);
        setClosing(null);
        setRevision(value => value + 1);
      } else if (cause === 422) {
        setError("Check the entered values and dates, then try again.");
      } else {
        setError("The training change could not be confirmed. Refresh before trying again.");
      }
    } finally {
      if (mutation.current === controller) mutation.current = null;
      if (!controller.signal.aborted) setPending(false);
    }
  }

  function saveCourse(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const values = { title: String(data.get("title")).trim(), description: String(data.get("description")).trim() };
    if (courseEditor === "new") {
      const code = String(data.get("code")).trim().toUpperCase();
      void save("/courses", "POST", { ...values, code }, "Course added.", row => {
        setSelectedId(row.id);
        setCourseSearch(code);
        setCourseQuery({ search: code, includeArchived: false, offset: 0 });
      });
    } else if (courseEditor) {
      void save(`/courses/${courseEditor.id}`, "PATCH",
        { ...values, expected_version: courseEditor.row_version }, "Course updated.");
    }
  }

  function assign(event: FormEvent<HTMLFormElement>, course: Course) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void save("/assignments", "POST", {
      course_id: course.id, employee_id: data.get("employee"), due_on: data.get("due") || null,
    }, "Training assigned.", row => {
      setEmployeeFilter(undefined);
      setAssignmentQuery({ status: "", offset: 0 });
      setSelectedAssignmentId(row.id);
      assignmentSetDetailOpen(true);
      focusAssignment.current = true;
      setView("assignments");
    });
  }

  function finish(event: FormEvent<HTMLFormElement>, row: Assignment, command: "complete" | "cancel") {
    event.preventDefault();
    const body = command === "complete"
      ? { expected_version: row.row_version, completed_on: new FormData(event.currentTarget).get("completed") }
      : { expected_version: row.row_version };
    void save(`/assignments/${row.id}/${command}`, "POST", body,
      command === "complete" ? "Completion recorded." : "Assignment cancelled.", () => {
        if (assignmentQuery.status === "assigned") setAssignmentQuery({ status: "", offset: 0 });
        focusAssignment.current = true;
      });
  }

  const courseForm = courseEditor && <form aria-label={courseEditor === "new" ? "New course" : "Edit course"} className="cc-form training-editor" onSubmit={saveCourse}>
        <h3 ref={courseEditorHeading} tabIndex={-1}>{courseEditor === "new" ? "New course" : "Edit course"}</h3>
        {courseEditor === "new" && <label>Course code<input name="code" required maxLength={32}
          pattern="[A-Za-z0-9][A-Za-z0-9_\x2D]{0,31}" disabled={pending} /></label>}
        <label>Course title<input name="title" required maxLength={160} disabled={pending}
          defaultValue={courseEditor === "new" ? "" : courseEditor.title} /></label>
        <label>Description <span>(optional)</span><textarea name="description" rows={3} maxLength={1200} disabled={pending}
          defaultValue={courseEditor === "new" ? "" : courseEditor.description} /></label>
        <div className="cc-actions"><button type="submit" className="cc-primary" disabled={pending}>Save course</button>
          <button type="button" className="cc-secondary" disabled={pending} onClick={() => { if (courseEditor === "new") courseReturnFromCreate(); setCourseEditor(null); }}>Cancel</button></div>
      </form>;
  const assignmentForm = assignmentCourse && <section className="cc-form training-editor" aria-labelledby="training-assignment-form">
        <h3 id="training-assignment-form" ref={courseEditorHeading} tabIndex={-1}>Assign {assignmentCourse.title}</h3>
        <form className="cc-form" onSubmit={event => {
          event.preventDefault();
          setPeopleQuery({ search: String(new FormData(event.currentTarget).get("employee_search")).trim(), offset: 0 });
        }}>
          <label>Search employees<input type="search" name="employee_search" maxLength={120} disabled={pending} /></label>
          <button className="cc-secondary" type="submit" disabled={pending}>Find employees</button>
        </form>
        {!employees && <p role="status">Loading employees…</p>}
        {employees?.error && <p role="alert">Employees could not be loaded. Try searching again.</p>}
        {employees?.page && !employees.page.items.length && <p>No active employees match this search.</p>}
        {!!employees?.page?.items.length && <form className="cc-form" aria-label="Assign course" onSubmit={event => assign(event, assignmentCourse)}>
          <label>Employee<select required name="employee" key={employees.key} disabled={pending} defaultValue="">
            <option value="" disabled>Choose an employee</option>
            {employees.page.items.map(row => <option key={row.id} value={row.id}>{row.full_name} · {row.job_title}</option>)}
          </select></label>
          <label>Due date <span>(optional)</span><input type="date" name="due" min={today()} disabled={pending} /></label>
          <button className="cc-primary" type="submit" disabled={pending}>Assign course</button>
        </form>}
        <Pagination offset={peopleQuery.offset} hasMore={employees?.page?.has_more} pending={pending}
          onChange={offset => setPeopleQuery(value => ({ ...value, offset }))} />
        <button className="cc-secondary" type="button" disabled={pending} onClick={() => setAssignmentCourse(null)}>Close assignment form</button>
      </section>;

  function resetAssignments() {
    setSelectedAssignmentId("");
    setAssessmentId("");
    setAcknowledgmentId("");
    assignmentSetDetailOpen(false);
  }

  return <section className="cc-workspace training-workspace" aria-labelledby="training-heading">
    <WorkspaceHeader id="training-heading" title="Employee training" icon={<GraduationCap size={22} aria-hidden="true" />}
      context={company} description="Manage courses, track employee training and review upcoming deadlines."
      action={view === "courses" && catalog?.page && <button type="button" className="primary-action compact-action" ref={courseCreate} disabled={locked}
        onClick={() => { setCourseEditor("new"); setError(""); setNotice(""); courseOpenDetail(); }}>
        <Plus size={18} aria-hidden="true" /> Add course
      </button>} />
    <nav className="shared-register-switcher training-views" aria-label="Training views">
      <button aria-pressed={view === "courses"} type="button" disabled={locked} onClick={() => changeView("courses")}>Course catalog</button>
      <button aria-pressed={view === "assignments"} type="button" disabled={locked} onClick={() => changeView("assignments")}>Assignments</button>
      <button aria-pressed={view === "sessions"} type="button" disabled={locked} onClick={() => changeView("sessions")}>Sessions</button>
      <button aria-pressed={view === "follow-up"} type="button" disabled={locked} onClick={() => changeView("follow-up")}>Follow-up</button>
    </nav>
    {editing && <p className="qms-history-caption" role="status">Save or cancel your draft before switching training views or leaving this workspace.</p>}
    {notice && <p className="workflow-message" role="status">{notice}</p>}
    {error && <p className="denied-state" role="alert">{error}</p>}
    {view === "sessions" && <TrainingSessions tenantId={tenantId} onDraftChange={setNestedDraft} />}
    {view === "follow-up" && <TrainingFollowUp tenantId={tenantId} onOpen={openFollowUp} />}
    {(view === "courses" || view === "assignments") && !current && <RecordWorkspaceSkeleton label={view === "courses" ? "Loading course catalog" : "Loading training assignments"} />}
    {(current?.error || (view === "assignments" && records?.page && !assignmentPage)) && <TrainingReadError
      subject={view === "courses" ? "Courses" : "Assignments"} status={current?.status} retry={() => setRevision(value => value + 1)} />}

    {view === "courses" && catalog?.page && <div className="shared-record-workspace training-grid"
      data-view={courseDetailOpen && (selected || courseEditor === "new") ? "detail" : "register"}>
      <aside className="cc-card cc-form shared-register-list" aria-labelledby="training-catalog-heading">
        <h3 id="training-catalog-heading" ref={courseRegisterHeading} tabIndex={-1}>Browse courses</h3>
        <RegisterSearch label="Search by code or title" name="Search courses" maxLength={120} value={courseSearch} disabled={locked}
          onChange={setCourseSearch} onSearch={() => {
            setCourseQuery(value => ({ ...value, search: courseSearch.trim(), offset: 0 }));
            courseSetDetailOpen(false);
          }} />
        <label className="cc-directory-check"><input type="checkbox" checked={courseQuery.includeArchived} disabled={locked} onChange={event => {
          setCourseQuery(value => ({ ...value, includeArchived: event.target.checked, offset: 0 }));
          courseSetDetailOpen(false);
        }} /> Include archived</label>
        {courses.length ? <ul className="ncr-record-list training-rows" role="list">{courses.map(row => {
          const active = selected?.id === row.id && courseEditor !== "new";
          return <li key={row.id}><RegisterEntry code={row.code} title={row.title} state={courseStatus(row)} detail=""
            icon={<BookOpen aria-hidden="true" size={17} />} active={active} entryRef={active ? courseEntry : undefined}
            disabled={pending || (editing && !active)} select={() => { setSelectedId(row.id); courseOpenDetail(); }} /></li>;
        })}</ul> : <p className="ncr-empty">{courseQuery.search ? "No courses match this search." : "No courses in this view."}</p>}
        <Pagination offset={courseQuery.offset} hasMore={catalog.page.has_more} pending={locked} onChange={offset => {
          setCourseQuery(value => ({ ...value, offset })); courseSetDetailOpen(false);
        }} />
      </aside>
      {courseEditor === "new" ? <section className="cc-card cc-form shared-register-detail" aria-label="Add training course">{courseForm}</section>
        : selected && <section className="cc-card cc-form shared-register-detail training-record" aria-labelledby="training-course-detail"
          onFocusCapture={() => { if (!courseDetailOpen) courseSetDetailOpen(true); }}>
          <RegisterBack label="Back to courses" disabled={pending} onBack={courseReturnToRegister} />
          <header className="training-record-heading">
            <p>{selected.code}</p><h3 id="training-course-detail" tabIndex={-1} ref={courseHeading}>{selected.title}</h3>
            <span className="cc-chip">{courseStatus(selected)}</span>
          </header>
          {selected.description && <p className="cc-training-description">{selected.description}</p>}
          {assignmentForm}
          {courseForm}
          {!editing && <div className="cc-actions">
            {selected.status === "active" && <>
              <button type="button" className="primary-action compact-action" disabled={pending} onClick={() => {
                setPeopleQuery({ search: "", offset: 0 }); setAssignmentCourse(selected);
              }}>Assign to employee</button>
              <button type="button" className="secondary-action compact-action" disabled={pending} onClick={() => setCourseEditor(selected)}>Edit course</button>
            </>}
            <button type="button" className="secondary-action compact-action" disabled={pending} onClick={() => {
              const archived = selected.status === "archived";
              void save(`/courses/${selected.id}/${archived ? "restore" : "archive"}`, "POST", { expected_version: selected.row_version },
                archived ? "Course restored." : "Course archived.", () => {
                  if (!archived && !courseQuery.includeArchived) courseSetDetailOpen(false);
                });
            }}>{selected.status === "archived" ? "Restore course" : "Archive course"}</button>
          </div>}
        </section>}
    </div>}

    {view === "assignments" && assignmentPage && <section className="cc-form" aria-labelledby="training-records-heading">
      <h3 id="training-records-heading">Employee assignments</h3>
      {focusedAssignment && <div className="cc-actions"><span>Opened from follow-up</span>
        <button className="secondary-action compact-action" type="button" disabled={locked} onClick={() => {
          setFocusedAssignment(""); resetAssignments();
        }}>Show all assignments</button></div>}
      {employeeFilter && <div className="cc-actions"><span>Showing one employee</span>
        <button className="secondary-action compact-action" type="button" disabled={locked} onClick={() => {
          setEmployeeFilter(undefined); setAssignmentQuery(value => ({ ...value, offset: 0 })); resetAssignments();
        }}>Show all employees</button></div>}
      <div className="shared-record-workspace training-grid" data-view={assignmentDetailOpen && assignment ? "detail" : "register"}>
        <aside className="cc-card cc-form shared-register-list" aria-labelledby="training-assignment-list">
          <h4 id="training-assignment-list" ref={assignmentRegisterHeading} tabIndex={-1}>Browse assignments</h4>
          <label>Assignment status<select value={assignmentQuery.status} disabled={locked || !!focusedAssignment} onChange={event => {
            resetAssignments(); setAssignmentQuery({ status: event.target.value, offset: 0 });
          }}><option value="">All states</option>
            {Object.entries(statuses).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
          {assignments.length ? <ul className="ncr-record-list training-rows" role="list">{assignments.map(row => {
            const active = assignment?.id === row.id;
            return <li key={row.id}><RegisterEntry title={row.course_title} code={row.employee_name} state={statuses[row.status]} detail={assignmentSummary(row)}
              icon={<ClipboardCheck aria-hidden="true" size={17} />} active={active} entryRef={active ? assignmentEntry : undefined}
              disabled={pending || (editing && !active)} select={() => {
                if (!active) { setAssessmentId(""); setAcknowledgmentId(""); }
                setSelectedAssignmentId(row.id); assignmentOpenDetail();
              }} /></li>;
          })}</ul> : <p className="ncr-empty">No assignments in this view.</p>}
          <Pagination offset={assignmentQuery.offset} hasMore={assignmentPage.has_more} pending={locked} onChange={offset => {
            resetAssignments(); setAssignmentQuery(value => ({ ...value, offset }));
          }} />
        </aside>
        {assignment && <section className="cc-card cc-form shared-register-detail training-record" aria-labelledby="training-assignment-detail"
          onFocusCapture={() => { if (!assignmentDetailOpen) assignmentSetDetailOpen(true); }}>
          <RegisterBack label="Back to assignments" disabled={pending} onBack={assignmentReturnToRegister} />
          <header className="training-record-heading"><p>{assignment.employee_name} · {assignment.course_code}</p>
            <h3 id="training-assignment-detail" ref={assignmentHeading} tabIndex={-1}>{assignment.course_title}</h3>
            <span className="cc-chip" data-status={statuses[assignment.status]}>{statuses[assignment.status]}</span>
          </header>
          <dl className="cc-facts training-record-facts">
            <div><dt>Assigned</dt><dd>{assignment.assigned_on}</dd></div>
            <div><dt>Due</dt><dd>{assignment.due_on ?? "No deadline"}{dueState(assignment) && <span className="training-urgency">{dueState(assignment)}</span>}</dd></div>
            {assignment.completed_on && <div><dt>Completed</dt><dd>{assignment.completed_on}</dd></div>}
          </dl>
          {assignment.status === "assigned" && !closing && <div className="cc-actions">
            <button className="primary-action compact-action" type="button" disabled={locked} onClick={() => setClosing({ id: assignment.id, command: "complete" })}>Record completion</button>
            <button className="secondary-action compact-action" type="button" disabled={locked} onClick={() => setClosing({ id: assignment.id, command: "cancel" })}>Cancel assignment</button>
          </div>}
          {closing?.id === assignment.id && <form className="cc-form training-editor" ref={completionForm} tabIndex={-1} aria-label={closing.command === "complete" ? "Record completion" : "Cancel assignment"}
            onSubmit={event => finish(event, assignment, closing.command)}>
            {closing.command === "complete" ? <label>Completion date<input type="date" name="completed" required
              defaultValue={today()} min={assignment.assigned_on} max={today()} disabled={pending} /></label> : <p>Cancel this open training assignment?</p>}
            <div className="cc-actions"><button className="cc-primary" type="submit" disabled={pending}>{closing.command === "complete" ? "Save completion" : "Confirm cancellation"}</button>
              <button className="cc-secondary" type="button" disabled={pending} onClick={() => setClosing(null)}>Back</button></div>
          </form>}
          <div className="cc-actions" role="group" aria-label="Training evidence">
            {assignment.status === "completed" && <button type="button" className="secondary-action compact-action" disabled={locked}
              aria-expanded={assessmentId === assignment.id} onClick={() => {
                setAcknowledgmentId(""); setAssessmentId(assessmentId === assignment.id ? "" : assignment.id);
              }}>Competence history</button>}
            <button type="button" className="secondary-action compact-action" disabled={locked} aria-expanded={acknowledgmentId === assignment.id}
              onClick={() => { setAssessmentId(""); setAcknowledgmentId(acknowledgmentId === assignment.id ? "" : assignment.id); }}>Acknowledgment</button>
          </div>
          {assessmentId === assignment.id && assignment.status === "completed" && assignment.completed_on && <TrainingAssessments key={assignment.id}
            tenantId={tenantId} assignmentId={assignment.id} completedOn={assignment.completed_on}
            employee={assignment.employee_name} course={assignment.course_title} onDraftChange={setNestedDraft} />}
          {acknowledgmentId === assignment.id && <TrainingAcknowledgment key={assignment.id} tenantId={tenantId}
            assignmentId={assignment.id} assignedOn={assignment.assigned_on} employee={assignment.employee_name}
            course={assignment.course_title} onDraftChange={setNestedDraft} />}
        </section>}
      </div>
    </section>}
  </section>;
}
