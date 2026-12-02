"use client";

import { CalendarDays, CalendarPlus } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { RecordWorkspaceSkeleton } from "./record-workspace-skeleton";
import { Pagination, scoped, size, TrainingReadError, usePage, type Course, type Page, type Scoped } from "./training-workspace-data";
import { RegisterBack, RegisterEntry, useRegisterNavigation } from "./workspace-register";

type Session = Scoped & {
  course_title: string; course_code: string; starts_at: string; ends_at: string; location: string;
  status: "scheduled" | "closed" | "cancelled"; row_version: number;
};
type Attendance = Scoped & {
  employee_name: string; status: "pending" | "present" | "absent" | "excused"; row_version: number;
};
type Roster = Page<Attendance> & { pending_count: number; total: number };
type Candidate = Scoped & { employee_name: string; job_title: string };
const sessionStates = { scheduled: "Scheduled", closed: "Closed", cancelled: "Cancelled" };
const attendanceStates = { pending: "Pending", present: "Present", absent: "Absent", excused: "Excused" };
const date = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
const showTime = (value: string) => `${date.format(new Date(value))} UTC`;
const localField = (value: string) => new Date(value).toISOString().slice(0, 16);

export function TrainingSessions({ tenantId, onDraftChange }: { tenantId: string; onDraftChange: (active: boolean) => void }) {
  const [list, setList] = useState({ status: "", offset: 0 });
  const [people, setPeople] = useState({ search: "", offset: 0 });
  const [catalog, setCatalog] = useState({ search: "", offset: 0 });
  const [rosterOffset, setRosterOffset] = useState(0);
  const [selectedId, setSelectedId] = useState("");
  const [schedule, setSchedule] = useState<"new" | Session | null>(null);
  const [enrolling, setEnrolling] = useState(false);
  const [revision, setRevision] = useState(0);
  const [lookupRevision, setLookupRevision] = useState(0);
  const [rosterRevision, setRosterRevision] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const request = useRef<AbortController | null>(null);
  const editorHeading = useRef<HTMLHeadingElement>(null);
  const { detailOpen, setDetailOpen, heading, registerHeading, entry, create, openDetail, returnToRegister, returnFromCreate } = useRegisterNavigation();
  const editing = Boolean(schedule || enrolling);
  const prefix = `/training/${tenantId}`;
  const listParams = new URLSearchParams({ offset: String(list.offset), limit: String(size) });
  if (list.status) listParams.set("status", list.status);
  const listData = usePage<Session>(tenantId, `${prefix}/sessions?${listParams}`, revision);
  const rows = listData?.page?.items ?? [];
  const selected = rows.find(row => row.id === selectedId) ?? rows[0];
  const selectedPath = selected ? `${prefix}/sessions/${selected.id}` : null;
  const roster = usePage<Attendance, Roster>(tenantId,
    selectedPath && `${selectedPath}/attendance?offset=${rosterOffset}&limit=${size}`, revision + rosterRevision);
  const candidateParams = new URLSearchParams({ search: people.search, offset: String(people.offset), limit: String(size) });
  const candidates = usePage<Candidate>(tenantId,
    enrolling && selectedPath ? `${selectedPath}/candidates?${candidateParams}` : null, revision + lookupRevision);
  const courseParams = new URLSearchParams({ search: catalog.search, offset: String(catalog.offset), limit: String(size) });
  const courses = usePage<Course>(tenantId, schedule === "new" ? `${prefix}/courses?${courseParams}` : null, revision + lookupRevision);
  const mutable = selected?.status === "scheduled";
  const mayMark = mutable && Date.parse(selected.starts_at) <= now;
  const mayEditSchedule = mutable && roster?.page && roster.page.total === roster.page.pending_count;
  const mayClose = mutable && roster?.page && roster.page.total > 0 && roster.page.pending_count === 0
    && Date.parse(selected.ends_at) <= now;

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => {
      window.clearInterval(timer);
      request.current?.abort();
      onDraftChange(false);
    };
  }, [onDraftChange]);
  useLayoutEffect(() => onDraftChange(editing || saving), [editing, saving, onDraftChange]);
  useLayoutEffect(() => { if (schedule || enrolling) editorHeading.current?.focus(); }, [schedule, enrolling]);

  function refresh() {
    setNow(Date.now());
    setRevision(value => value + 1);
  }

  async function save(path: string, method: "POST" | "PATCH", body: object, message: string, expectedId?: string) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setSaving(true);
    setNotice("");
    setError("");
    try {
      const cookie = document.cookie.split("; ").find(part => part.startsWith("pm_csrf="))?.slice(8) ?? "";
      const row = await scoped<Scoped>(path, tenantId, controller.signal, {
        method, body: JSON.stringify(body),
        headers: { "Content-Type": "application/json", "X-CSRF-Token": decodeURIComponent(cookie) },
      });
      if (row.tenant_id !== tenantId || (expectedId && row.id !== expectedId)) throw new Error("Unexpected record");
      if (controller.signal.aborted) return;
      if (path === `${prefix}/sessions`) {
        setSelectedId(row.id);
        setList({ status: "", offset: 0 });
        setRosterOffset(0);
      }
      if (list.status === "scheduled" && (path.endsWith("/close") || path.endsWith("/cancel"))) setDetailOpen(false);
      setSchedule(null);
      setEnrolling(false);
      setNotice(message);
      refresh();
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause === 409 || cause === 401 || cause === 403) {
        setError(cause === 409 ? "The session or attendance changed. Review the refreshed records before trying again."
          : "Training access changed. Check the refreshed sessions before trying again.");
        setSchedule(null);
        setEnrolling(false);
        refresh();
      } else {
        setError(cause === 422 ? "Check the entered dates and values." : "The change could not be confirmed. Refresh before retrying.");
      }
    } finally {
      if (request.current === controller) request.current = null;
      if (!controller.signal.aborted) setSaving(false);
    }
  }

  function saveSchedule(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!schedule) return;
    const fields = new FormData(event.currentTarget);
    const starts = new Date(`${fields.get("starts")}Z`);
    const ends = new Date(`${fields.get("ends")}Z`);
    if (!Number.isFinite(starts.getTime()) || !Number.isFinite(ends.getTime()) || ends <= starts) {
      setError("Enter a start and an end after the start, both in UTC.");
      return;
    }
    const times = { starts_at: starts.toISOString(), ends_at: ends.toISOString(), location: fields.get("location") };
    if (schedule === "new") {
      void save(`${prefix}/sessions`, "POST", { ...times, course_id: fields.get("course") }, "Session scheduled.");
    } else {
      void save(`${prefix}/sessions/${schedule.id}`, "PATCH",
        { ...times, expected_version: schedule.row_version }, "Session rescheduled.", schedule.id);
    }
  }

  const scheduleForm = schedule && <section className="cc-form training-editor" aria-labelledby="training-session-editor">
      <h4 id="training-session-editor" ref={editorHeading} tabIndex={-1}>{schedule === "new" ? "New training session" : "Reschedule session"}</h4>
      {schedule === "new" && <>
        <form className="cc-form" onSubmit={event => {
          event.preventDefault();
          const search = String(new FormData(event.currentTarget).get("search")).trim();
          setCatalog({ search, offset: 0 });
        }}><label>Find active courses<input type="search" name="search" maxLength={120} disabled={saving} /></label>
          <button className="cc-secondary" type="submit" disabled={saving}>Search courses</button>
        </form>
        {!courses && <p role="status">Loading courses…</p>}
        {courses?.error && <button type="button" className="cc-secondary" onClick={() => setLookupRevision(value => value + 1)}>Retry courses</button>}
        {courses?.page && !courses.page.items.length && <p>No active courses match the search. Add a course in Course catalog.</p>}
        <Pagination offset={catalog.offset} hasMore={courses?.page?.has_more} pending={saving}
          onChange={offset => setCatalog(value => ({ ...value, offset }))} />
      </>}
      {(schedule !== "new" || !!courses?.page?.items.length) && <form className="cc-form"
        aria-label={schedule === "new" ? "New training session" : "Reschedule session"} onSubmit={saveSchedule}>
        {schedule === "new" && <label>Course<select name="course" required key={courses?.key} defaultValue="" disabled={saving}>
          <option disabled value="">Choose a course</option>
          {courses?.page?.items.map(course => <option key={course.id} value={course.id}>{course.code} · {course.title}</option>)}
        </select></label>}
        <div className="cc-form-grid">
          <label>Starts (UTC)<input type="datetime-local" name="starts" required disabled={saving}
            defaultValue={schedule === "new" ? "" : localField(schedule.starts_at)} /></label>
          <label>Ends (UTC)<input type="datetime-local" name="ends" required disabled={saving}
            defaultValue={schedule === "new" ? "" : localField(schedule.ends_at)} /></label>
        </div>
        <label>Location <span>(optional)</span><input name="location" maxLength={160} disabled={saving}
          defaultValue={schedule === "new" ? "" : schedule.location} /></label>
        <button className="cc-primary" type="submit" disabled={saving}>Save session</button>
      </form>}
      <button className="cc-secondary" type="button" disabled={saving} onClick={() => { if (schedule === "new") returnFromCreate(); setSchedule(null); }}>Close schedule form</button>
    </section>;

  return <section className="cc-form" aria-labelledby="training-session-heading">
    <div className="training-list-heading">
      <h3 id="training-session-heading">Training sessions</h3>
      {listData?.page && <button type="button" className="primary-action compact-action" ref={create} disabled={saving || editing} onClick={() => {
        setCatalog({ search: "", offset: 0 }); setError(""); setSchedule("new"); openDetail();
      }}><CalendarPlus size={18} aria-hidden="true" /> Schedule session</button>}
    </div>
    {notice && <p role="status" className="cc-notice">{notice}</p>}
    {error && <p role="alert">{error}</p>}
    {!listData && <RecordWorkspaceSkeleton label="Loading training sessions" />}
    {listData?.error && <TrainingReadError subject="Training sessions" status={listData.status} retry={refresh} />}
    {listData?.page && <div className="shared-record-workspace training-grid"
      data-view={detailOpen && (selected || schedule === "new") ? "detail" : "register"}>
      <aside className="cc-card cc-form shared-register-list" aria-labelledby="training-session-list">
        <h4 id="training-session-list" ref={registerHeading} tabIndex={-1}>Browse sessions</h4>
        <label>Session status<select value={list.status} disabled={saving || !!schedule || enrolling}
          onChange={event => { setList({ status: event.target.value, offset: 0 }); setRosterOffset(0); setDetailOpen(false); }}>
          <option value="">All states</option>
          {Object.entries(sessionStates).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select></label>
        {rows.length ? <ul className="ncr-record-list training-rows" role="list">{rows.map(row => {
          const active = selected?.id === row.id && schedule !== "new";
          return <li key={row.id}><RegisterEntry title={row.course_title} code={row.course_code} state={sessionStates[row.status]}
            detail={showTime(row.starts_at)} icon={<CalendarDays size={17} aria-hidden="true" />} active={active}
            entryRef={active ? entry : undefined} disabled={saving || (editing && !active)} select={() => {
              if (!active) { setSelectedId(row.id); setRosterOffset(0); }
              openDetail();
            }} /></li>;
        })}</ul> : <p className="ncr-empty">No sessions in this view.</p>}
        <div className="cc-actions"><button type="button" className="cc-secondary" disabled={saving || !!schedule || enrolling}
          onClick={refresh}>Refresh sessions</button></div>
        <Pagination offset={list.offset} hasMore={listData.page.has_more} pending={saving || !!schedule || enrolling}
          onChange={offset => { setList(value => ({ ...value, offset })); setRosterOffset(0); setDetailOpen(false); }} />
      </aside>
      {schedule === "new" ? <section className="cc-card cc-form shared-register-detail" aria-label="Schedule training">{scheduleForm}</section>
        : selected && selectedPath && <section className="cc-card cc-form shared-register-detail training-record" aria-labelledby="training-session-detail"
          onFocusCapture={() => { if (!detailOpen) setDetailOpen(true); }}>
        <RegisterBack label="Back to sessions" disabled={saving} onBack={returnToRegister} />
        <header className="training-record-heading">
          <p>{selected.course_code}</p><h4 id="training-session-detail" ref={heading} tabIndex={-1}>{selected.course_title}</h4>
          <span className="cc-chip">{sessionStates[selected.status]}</span>
        </header>
        <dl className="cc-facts training-record-facts">
          <div><dt>Starts</dt><dd>{showTime(selected.starts_at)}</dd></div>
          <div><dt>Ends</dt><dd>{showTime(selected.ends_at)}</dd></div>
          {selected.location && <div><dt>Location</dt><dd>{selected.location}</dd></div>}
        </dl>
        {scheduleForm}
        {mutable && <div className="cc-actions">
          <button className="cc-primary" type="button" disabled={saving || !!schedule || enrolling} onClick={() => {
            setPeople({ search: "", offset: 0 }); setEnrolling(true);
          }}>Enroll employee</button>
          {mayEditSchedule && <>
            <button className="cc-secondary" type="button" disabled={saving || !!schedule || enrolling}
              onClick={() => setSchedule(selected)}>Reschedule</button>
            <button className="cc-secondary" type="button" disabled={saving || !!schedule || enrolling}
              onClick={() => void save(`${selectedPath}/cancel`, "POST", { expected_version: selected.row_version }, "Session cancelled.", selected.id)}>Cancel session</button>
          </>}
          <button className="cc-secondary" type="button" disabled={!mayClose || saving || !!schedule || enrolling}
            onClick={() => void save(`${selectedPath}/close`, "POST", { expected_version: selected.row_version }, "Session closed.", selected.id)}>Close session</button>
        </div>}
        {enrolling && <section className="cc-form" aria-labelledby="training-enrollment-heading">
          <h5 id="training-enrollment-heading" ref={editorHeading} tabIndex={-1}>Enroll an employee with an open assignment</h5>
          <form className="cc-form" onSubmit={event => {
            event.preventDefault();
            const search = String(new FormData(event.currentTarget).get("search")).trim();
            setPeople({ search, offset: 0 });
          }}><label>Search eligible employees<input type="search" name="search" maxLength={120} disabled={saving} /></label>
            <button className="cc-secondary" type="submit" disabled={saving}>Search employees</button>
          </form>
          {!candidates && <p role="status">Loading eligible employees…</p>}
          {candidates?.error && <TrainingReadError subject="Eligible employees" status={candidates.status} retry={() => setLookupRevision(value => value + 1)} />}
          {candidates?.page && !candidates.page.items.length && <p>No eligible employees. First assign this course to an active employee.</p>}
          {!!candidates?.page?.items.length && <form aria-label="Enroll employee" className="cc-form" onSubmit={event => {
            event.preventDefault();
            const assignmentId = new FormData(event.currentTarget).get("employee");
            void save(`${selectedPath}/attendance`, "POST", { assignment_id: assignmentId }, "Employee enrolled.");
          }}><label>Employee<select name="employee" required key={candidates.key} defaultValue="" disabled={saving}>
            <option disabled value="">Choose an employee</option>
            {candidates.page.items.map(person => <option key={person.id} value={person.id}>{person.employee_name} · {person.job_title}</option>)}
          </select></label><button className="cc-primary" type="submit" disabled={saving}>Confirm enrollment</button></form>}
          <Pagination offset={people.offset} hasMore={candidates?.page?.has_more} pending={saving}
            onChange={offset => setPeople(value => ({ ...value, offset }))} />
          <button type="button" className="cc-secondary" disabled={saving} onClick={() => setEnrolling(false)}>Close enrollment form</button>
        </section>}
        <section className="cc-form training-attendance" aria-labelledby="training-roster-heading">
          <h5 id="training-roster-heading">Attendance</h5>
          {!roster && <p role="status">Loading attendance…</p>}
          {roster?.error && <TrainingReadError subject="Attendance" status={roster.status} retry={() => setRosterRevision(value => value + 1)} />}
          {roster?.page && <>
            <p>{roster.page.total ? `${roster.page.total} enrolled · ${roster.page.pending_count} pending` : "No employees enrolled."}</p>
            {mutable && <p>Record attendance after the start. Close the session after the end once every entry is recorded.</p>}
            <ul className="cc-training-list">{roster.page.items.map(row => <li key={row.id}>
              <div><strong>{row.employee_name}</strong><small>{attendanceStates[row.status]}</small></div>
              {mayMark && <form className="cc-form" key={`${row.id}:${row.row_version}`} aria-label={`Attendance for ${row.employee_name}`}
                onSubmit={event => {
                  event.preventDefault();
                  const status = new FormData(event.currentTarget).get("status");
                  void save(`${selectedPath}/attendance/${row.id}`, "PATCH", { status, expected_version: row.row_version }, "Attendance recorded.", row.id);
                }}>
                <label>Attendance status<select required name="status" defaultValue={row.status === "pending" ? "" : row.status}
                  disabled={saving || !!schedule || enrolling}>
                  <option disabled value="">Choose attendance</option>
                  {Object.entries(attendanceStates).filter(([key]) => key !== "pending")
                    .map(([key, value]) => <option key={key} value={key}>{value}</option>)}
                </select></label>
                <button className="cc-secondary" type="submit" disabled={saving || !!schedule || enrolling}>Save attendance</button>
              </form>}
            </li>)}</ul>
            <Pagination offset={rosterOffset} hasMore={roster.page.has_more} pending={saving || !!schedule || enrolling}
              onChange={setRosterOffset} />
          </>}
        </section>
      </section>}
    </div>}
  </section>;
}
