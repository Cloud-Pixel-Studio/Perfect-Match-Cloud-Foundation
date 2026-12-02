"use client";

import { useState } from "react";
import { ArrowRight } from "lucide-react";
import { Pagination, size, TrainingReadError, usePage, type Scoped } from "./training-workspace-data";
import { RecordWorkspaceSkeleton } from "./record-workspace-skeleton";

export type FollowUpKind = "assignments" | "competence" | "acknowledgments";
type Alert = Scoped & {
  assignment_id: string; employee_name: string; course_title: string; target_date: string;
  status: "overdue" | "due_today" | "upcoming" | "pending";
};
const kinds: Record<FollowUpKind, string> = {
  assignments: "Assignment deadlines",
  competence: "Competence expiry",
  acknowledgments: "Pending acknowledgments",
};
const states = { overdue: "Overdue", due_today: "Due today", upcoming: "Upcoming", pending: "Pending" };

export function TrainingFollowUp({ tenantId, onOpen }: {
  tenantId: string; onOpen: (id: string, kind: FollowUpKind) => void;
}) {
  const [kind, setKind] = useState<FollowUpKind>("assignments");
  const [windowDays, setWindowDays] = useState(30);
  const [offset, setOffset] = useState(0);
  const [revision, setRevision] = useState(0);
  const params = new URLSearchParams({ kind, window_days: String(windowDays), offset: String(offset), limit: String(size) });
  const view = usePage<Alert>(tenantId, `/training/${tenantId}/follow-up?${params}`, revision);

  return <section className="cc-card cc-form training-follow-up" aria-labelledby="training-follow-up-heading">
    <header><h3 id="training-follow-up-heading">Training follow-up</h3></header>
    <div className="cc-form-grid">
      <label>Review<select value={kind} onChange={event => { setKind(event.target.value as FollowUpKind); setOffset(0); }}>
        {Object.entries(kinds).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
      {kind !== "acknowledgments" && <label>Look ahead<select value={windowDays}
        onChange={event => { setWindowDays(Number(event.target.value)); setOffset(0); }}>
        {[7, 15, 30, 60, 90].map(days => <option key={days} value={days}>{days} days</option>)}
      </select></label>}
    </div>
    {kind !== "acknowledgments" && <p>Includes past-due items. Dates use UTC.</p>}
    {!view && <RecordWorkspaceSkeleton label="Loading training follow-up" />}
    {view?.error && <TrainingReadError subject="Training follow-up" status={view.status} retry={() => setRevision(value => value + 1)} />}
    {view?.page && !view.page.items.length && <p>No items require attention in this view.</p>}
    {!!view?.page?.items.length && <ul className="cc-training-list training-attention" role="list">{view.page.items.map(row => <li key={row.id}>
      <div><strong>{row.course_title}</strong><small>{row.employee_name}</small><small>
        {kind === "acknowledgments" ? "Assigned" : kind === "competence" ? "Expires" : "Due"} {row.target_date}
      </small></div>
      <span className="cc-chip" data-attention={row.status}>
        {kind === "competence" && row.status === "overdue" ? "Expired" : states[row.status]}
      </span>
      <button type="button" className="secondary-action compact-action" onClick={() => onOpen(row.assignment_id, kind)}
        aria-label={`Open assignment for ${row.employee_name} · ${row.course_title}`}>Open assignment <ArrowRight size={16} aria-hidden="true" /></button>
    </li>)}</ul>}
    <Pagination offset={offset} hasMore={view?.page?.has_more} pending={false} onChange={setOffset} />
  </section>;
}
