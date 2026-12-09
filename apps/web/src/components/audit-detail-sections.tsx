"use client";

import { ClipboardCheck, ClipboardList, FileCheck2, ShieldCheck, UsersRound } from "lucide-react";
import { type ReactNode, useId, useState } from "react";

const sections = [
  { id: "scope", label: "Scope & criteria", icon: ClipboardList },
  { id: "people", label: "People & schedule", icon: UsersRound },
  { id: "readiness", label: "Readiness", icon: ShieldCheck },
  { id: "execution", label: "Execution", icon: ClipboardCheck },
  { id: "report", label: "Report", icon: FileCheck2 },
] as const;

type Section = (typeof sections)[number]["id"];

/** Keep editors mounted: section navigation must never discard a draft. */
export function AuditDetailSections({ scope, people, readiness, execution, report, disabled }: {
  scope: ReactNode; people: ReactNode; readiness: ReactNode; execution?: ReactNode; report?: ReactNode; disabled: boolean;
}) {
  const [active, setActive] = useState<Section>("scope");
  const [openedExecution, setOpenedExecution] = useState(false);
  const [openedReport, setOpenedReport] = useState(false);
  const prefix = useId();
  const visible = sections.filter(item => (item.id !== "execution" || execution) && (item.id !== "report" || report));
  const current = visible.some(item => item.id === active) ? active : "readiness";
  const content = { scope, people, readiness, execution: openedExecution ? execution : null, report: openedReport ? report : null };
  function select(id: Section) {
    setActive(id);
    if (id === "execution") setOpenedExecution(true);
    if (id === "report") setOpenedReport(true);
  }

  return <div className="ia-detail-sections">
    <div className="ia-detail-navigation" data-tab-count={visible.length} role="tablist" aria-label="Audit detail sections">
      {visible.map(({ id, label, icon: Icon }, index) => <button
        key={id} type="button" role="tab" id={`${prefix}-${id}-tab`}
        aria-controls={`${prefix}-${id}-panel`} aria-selected={current === id}
        tabIndex={current === id ? 0 : -1} disabled={disabled}
        onClick={() => select(id)}
        onKeyDown={(event) => {
          if (disabled || event.altKey || event.ctrlKey || event.metaKey) return;
          const next = event.key === "Home" ? 0 : event.key === "End" ? visible.length - 1
            : event.key === "ArrowRight" ? (index + 1) % visible.length
            : event.key === "ArrowLeft" ? (index + visible.length - 1) % visible.length : null;
          if (next === null) return;
          event.preventDefault();
          select(visible[next].id);
          document.getElementById(`${prefix}-${visible[next].id}-tab`)?.focus();
        }}
      ><Icon size={16} aria-hidden="true" /><span>{label}</span></button>)}
    </div>
    {visible.map(({ id }) => <div key={id} className="ia-detail-section" role="tabpanel"
      id={`${prefix}-${id}-panel`} aria-labelledby={`${prefix}-${id}-tab`}
      hidden={current !== id} tabIndex={0}>
      {content[id]}
    </div>)}
  </div>;
}
