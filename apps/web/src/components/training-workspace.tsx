"use client";

import { GraduationCap, Plus } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { RecordWorkspaceSkeleton } from "./record-workspace-skeleton";

import { Pagination, scoped, size, usePage, type Course, type Scoped } from "./training-workspace-data";
import { TrainingSessions } from "./training-sessions";
import { TrainingAssessments } from "./training-assessments";
import { TrainingAcknowledgment } from "./training-acknowledgment";
import { TrainingFollowUp, type FollowUpKind } from "./training-follow-up";

type Assignment = Scoped & {
  employee_name: string; course_code: string; course_title: string;
  status: "assigned" | "completed" | "cancelled"; assigned_on: string; due_on: string | null;
  completed_on: string | null; row_version: number;
};
type Employee = Scoped & { full_name: string; job_title: string };
const statuses = { assigned: "Assigned", completed: "Completed", cancelled: "Cancelled" };
const today = () => new Date().toISOString().slice(0, 10);

export function TrainingWorkspace({ tenantId, company, initialEmployeeId }: {
  tenantId: string; company: string; initialEmployeeId?: string;
}) {
  const [view, setView] = useState<"courses" | "sessions" | "assignments" | "follow-up">(initialEmployeeId ? "assignments" : "courses");
  const [employeeFilter, setEmployeeFilter] = useState(initialEmployeeId);
  const [focusedAssignment, setFocusedAssignment] = useState("");
  const [courseQuery, setCourseQuery] = useState({ search: "", includeArchived: false, offset: 0 });
  const [assignmentQuery, setAssignmentQuery] = useState({ status: "", offset: 0 });
  const [peopleQuery, setPeopleQuery] = useState({ search: "", offset: 0 });
  const [selectedId, setSelectedId] = useState("");
  const [courseEditor, setCourseEditor] = useState<Course | "new" | null>(null);
  const [assignmentCourse, setAssignmentCourse] = useState<Course | null>(null);
  const [closing, setClosing] = useState<{ id: string; command: "complete" | "cancel" } | null>(null);
  const [assessmentId, setAssessmentId] = useState("");
  const [acknowledgmentId, setAcknowledgmentId] = useState("");
  const [revision, setRevision] = useState(0);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const mutation = useRef<AbortController | null>(null);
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
  const assessed = records?.page?.items.find(row => row.id === assessmentId);
  const acknowledgment = records?.page?.items.find(row => row.id === acknowledgmentId);
  const current = view === "courses" ? catalog : records;

  useEffect(() => () => mutation.current?.abort(), []);

  function changeView(next: typeof view) {
    setView(next);
    setCourseEditor(null);
    setAssignmentCourse(null);
    setClosing(null);
    setAssessmentId("");
    setAcknowledgmentId("");
    setFocusedAssignment("");
    setError("");
    setNotice("");
    setRevision(value => value + 1);
  }

  function openFollowUp(id: string, kind: FollowUpKind) {
    changeView("assignments");
    setEmployeeFilter(undefined);
    setAssignmentQuery({ status: "", offset: 0 });
    setFocusedAssignment(id);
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
      if (cause === 409) {
        setError("The change conflicts with existing records. Review the refreshed data before trying again.");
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
    }, "Training assigned.", () => {
      setEmployeeFilter(undefined);
      setAssignmentQuery({ status: "", offset: 0 });
      setView("assignments");
    });
  }

  function finish(event: FormEvent<HTMLFormElement>, row: Assignment, command: "complete" | "cancel") {
    event.preventDefault();
    const body = command === "complete"
      ? { expected_version: row.row_version, completed_on: new FormData(event.currentTarget).get("completed") }
      : { expected_version: row.row_version };
    void save(`/assignments/${row.id}/${command}`, "POST", body,
      command === "complete" ? "Completion recorded." : "Assignment cancelled.");
  }

  return <section className="cc-workspace" aria-labelledby="training-heading">
    <header className="cc-workspace-header">
      <span className="cc-icon"><GraduationCap size={24} aria-hidden="true" /></span>
      <div><p className="cc-overline">{company}</p><h2 id="training-heading">Employee training</h2>
        <p>Assign courses and record employee completions.</p></div>
      {view === "courses" && <button type="button" className="cc-primary" disabled={pending || !!courseEditor || !!assignmentCourse}
        onClick={() => { setCourseEditor("new"); setError(""); setNotice(""); }}>
        <Plus size={18} aria-hidden="true" /> Add course
      </button>}
    </header>
    <nav className="cc-actions" aria-label="Training views">
      <button className={view === "courses" ? "cc-primary" : "cc-secondary"} aria-pressed={view === "courses"}
        type="button" disabled={pending} onClick={() => changeView("courses")}>Course catalog</button>
      <button className={view === "sessions" ? "cc-primary" : "cc-secondary"} aria-pressed={view === "sessions"}
        type="button" disabled={pending} onClick={() => changeView("sessions")}>Sessions</button>
      <button className={view === "assignments" ? "cc-primary" : "cc-secondary"} aria-pressed={view === "assignments"}
        type="button" disabled={pending} onClick={() => changeView("assignments")}>Assignments</button>
      <button className={view === "follow-up" ? "cc-primary" : "cc-secondary"} aria-pressed={view === "follow-up"}
        type="button" disabled={pending} onClick={() => changeView("follow-up")}>Follow-up</button>
    </nav>
    {notice && <p className="cc-notice" role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
    {view === "sessions" && <TrainingSessions tenantId={tenantId} />}
    {view === "follow-up" && <TrainingFollowUp tenantId={tenantId} onOpen={openFollowUp} />}
    {(view === "courses" || view === "assignments") && !current && <RecordWorkspaceSkeleton label="Loading training records" />}
    {current?.error && <div className="cc-card cc-form"><p role="alert">Training records could not be loaded.</p>
      <button type="button" className="cc-secondary" onClick={() => setRevision(value => value + 1)}>Retry</button>
    </div>}
    {view === "courses" && current?.page && <>
      {courseEditor && <form aria-label={courseEditor === "new" ? "New course" : "Edit course"} className="cc-card cc-form" onSubmit={saveCourse}>
        <h3>{courseEditor === "new" ? "New course" : "Edit course"}</h3>
        {courseEditor === "new" && <label>Course code<input name="code" required maxLength={32}
          pattern="[A-Za-z0-9][A-Za-z0-9_\x2D]{0,31}" disabled={pending} /></label>}
        <label>Course title<input name="title" required maxLength={160} disabled={pending}
          defaultValue={courseEditor === "new" ? "" : courseEditor.title} /></label>
        <label>Description <span>(optional)</span><textarea name="description" rows={3} maxLength={1200} disabled={pending}
          defaultValue={courseEditor === "new" ? "" : courseEditor.description} /></label>
        <div className="cc-actions"><button type="submit" className="cc-primary" disabled={pending}>Save course</button>
          <button type="button" className="cc-secondary" disabled={pending} onClick={() => setCourseEditor(null)}>Cancel</button></div>
      </form>}
      {assignmentCourse && <section className="cc-card cc-form" aria-labelledby="training-assignment-form">
        <h3 id="training-assignment-form">Assign {assignmentCourse.title}</h3>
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
      </section>}
      <div className="cc-split cc-employee-workspace-grid">
        <section className="cc-card cc-form" aria-labelledby="training-catalog-heading">
          <h3 id="training-catalog-heading">Browse courses</h3>
          <form className="cc-form" key={courseQuery.search} onSubmit={event => {
            event.preventDefault();
            const search = String(new FormData(event.currentTarget).get("search")).trim();
            setCourseQuery(value => ({ ...value, search, offset: 0 }));
          }}>
            <label>Search by code or title<input type="search" name="search" maxLength={120}
              defaultValue={courseQuery.search} disabled={pending} /></label>
            <div className="cc-actions"><button className="cc-secondary" type="submit" disabled={pending}>Search</button>
              <label className="cc-directory-check"><input type="checkbox" checked={courseQuery.includeArchived} disabled={pending}
                onChange={event => setCourseQuery(value => ({ ...value, includeArchived: event.target.checked, offset: 0 }))} /> Include archived</label>
            </div>
          </form>
          {courses.length ? <ul className="cc-person-list">{courses.map(row => <li key={row.id}>
            <button type="button" className="cc-pick" aria-pressed={row.id === selected?.id} disabled={pending}
              onClick={() => setSelectedId(row.id)}><span><strong>{row.title}</strong><small>{row.code}{row.status === "archived" && " · Archived"}</small></span></button>
          </li>)}</ul> : <p>{courseQuery.search ? "No courses match this search." : "No courses in this view."}</p>}
          <Pagination offset={courseQuery.offset} hasMore={catalog?.page?.has_more} pending={pending}
            onChange={offset => setCourseQuery(value => ({ ...value, offset }))} />
        </section>
        {selected && <section className="cc-card cc-form" aria-labelledby="training-course-detail">
          <span className="cc-chip">{selected.status === "active" ? "Active" : "Archived"}</span>
          <h3 id="training-course-detail">{selected.title}</h3><p>{selected.code}</p>
          {selected.description && <p className="cc-training-description">{selected.description}</p>}
          <div className="cc-actions">
            {selected.status === "active" && <>
              <button type="button" className="cc-primary" disabled={pending || !!courseEditor || !!assignmentCourse}
                onClick={() => { setPeopleQuery({ search: "", offset: 0 }); setAssignmentCourse(selected); }}>Assign to employee</button>
              <button type="button" className="cc-secondary" disabled={pending || !!courseEditor || !!assignmentCourse}
                onClick={() => setCourseEditor(selected)}>Edit course</button>
            </>}
            <button type="button" className="cc-secondary" disabled={pending || !!courseEditor || !!assignmentCourse} onClick={() => {
              const archived = selected.status === "archived";
              void save(`/courses/${selected.id}/${archived ? "restore" : "archive"}`, "POST",
                { expected_version: selected.row_version }, archived ? "Course restored." : "Course archived.");
            }}>{selected.status === "archived" ? "Restore course" : "Archive course"}</button>
          </div>
        </section>}
      </div>
    </>}
    {view === "assignments" && current?.page && <section className="cc-card cc-form" aria-labelledby="training-records-heading">
      <h3 id="training-records-heading">Employee assignments</h3>
      {focusedAssignment && <button className="cc-secondary" type="button" disabled={pending} onClick={() => {
        setFocusedAssignment(""); setAssessmentId(""); setAcknowledgmentId("");
      }}>Show all assignments</button>}
      {employeeFilter && <div className="cc-actions"><span>Showing one employee</span>
        <button className="cc-secondary" type="button" disabled={pending} onClick={() => {
          setEmployeeFilter(undefined);
          setAssignmentQuery(value => ({ ...value, offset: 0 }));
        }}>Show all employees</button></div>}
      <label>Assignment status<select value={assignmentQuery.status} disabled={pending || !!focusedAssignment}
        onChange={event => { setClosing(null); setAssessmentId(""); setAcknowledgmentId(""); setAssignmentQuery({ status: event.target.value, offset: 0 }); }}>
        <option value="">All states</option>
        {Object.entries(statuses).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></label>
      {!records?.page?.items.length && <p>No assignments in this view.</p>}
      <ul className="cc-training-list">{records?.page?.items.map(row => <li key={row.id}>
        <div><strong>{row.course_title}</strong><small>{row.course_code} · {row.employee_name}</small>
          <small>Assigned {row.assigned_on}{row.due_on && ` · Due ${row.due_on}`}{row.completed_on && ` · Completed ${row.completed_on}`}</small></div>
        <span className="cc-chip" data-status={statuses[row.status]}>{statuses[row.status]}</span>
        {row.status === "completed" && <button type="button" className="cc-secondary" disabled={pending}
          aria-expanded={assessmentId === row.id} onClick={() => { setAcknowledgmentId(""); setAssessmentId(currentId => currentId === row.id ? "" : row.id); }}>
          Competence history
        </button>}
        <button type="button" className="cc-secondary" disabled={pending} aria-expanded={acknowledgmentId === row.id}
          onClick={() => { setAssessmentId(""); setAcknowledgmentId(currentId => currentId === row.id ? "" : row.id); }}>
          Acknowledgment
        </button>
        {row.status === "assigned" && closing?.id !== row.id && <div className="cc-training-commands">
          <span className="cc-actions"><button className="cc-secondary" type="button" disabled={pending || !!closing}
            onClick={() => setClosing({ id: row.id, command: "complete" })}>Record completion</button>
            <button className="cc-secondary" type="button" disabled={pending || !!closing}
              onClick={() => setClosing({ id: row.id, command: "cancel" })}>Cancel assignment</button></span>
        </div>}
        {closing?.id === row.id && <form className="cc-form" aria-label={closing.command === "complete" ? "Record completion" : "Cancel assignment"}
          onSubmit={event => finish(event, row, closing.command)}>
          {closing.command === "complete" ? <label>Completion date<input type="date" name="completed" required
            defaultValue={today()} min={row.assigned_on} max={today()} disabled={pending} /></label> : <p>Cancel this open training assignment?</p>}
          <div className="cc-actions"><button className="cc-primary" type="submit" disabled={pending}>{closing.command === "complete" ? "Save completion" : "Confirm cancellation"}</button>
            <button className="cc-secondary" type="button" disabled={pending} onClick={() => setClosing(null)}>Back</button></div>
        </form>}
      </li>)}</ul>
      {assessed?.status === "completed" && assessed.completed_on && <TrainingAssessments key={assessed.id}
        tenantId={tenantId} assignmentId={assessed.id} completedOn={assessed.completed_on}
        employee={assessed.employee_name} course={assessed.course_title} />}
      {acknowledgment && <TrainingAcknowledgment key={acknowledgment.id} tenantId={tenantId}
        assignmentId={acknowledgment.id} assignedOn={acknowledgment.assigned_on}
        employee={acknowledgment.employee_name} course={acknowledgment.course_title} />}
      <Pagination offset={assignmentQuery.offset} hasMore={records?.page?.has_more} pending={pending}
        onChange={offset => { setClosing(null); setAssessmentId(""); setAcknowledgmentId(""); setAssignmentQuery(value => ({ ...value, offset })); }} />
    </section>}
  </section>;
}
