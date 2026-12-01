"use client";

import { ArrowLeft, ChevronRight, RefreshCw, Search } from "lucide-react";
import { type FormEvent, type ReactNode, type Ref, useLayoutEffect, useRef, useState } from "react";

export function WorkspaceHeader({ id, title, description, icon, refresh, action, context }: {
  id: string; title: string; description?: string; icon: ReactNode; context?: string;
  refresh?: { label: string; disabled: boolean; run: () => void };
  action?: ReactNode;
}) {
  return <header className="workspace-heading ncr-workspace-heading shared-workspace-heading">
    <div>{context && <p className="shared-workspace-context">{context}</p>}<h2 id={id}>{icon}{title}</h2>
      {description && <p className="workspace-subtitle">{description}</p>}</div>
    {action}
    {refresh && <button type="button" className="secondary-action compact-action" title={refresh.label}
      disabled={refresh.disabled} onClick={refresh.run}><RefreshCw size={16} aria-hidden="true" /><span className="ncr-refresh-label">{refresh.label}</span></button>}
  </header>;
}

export function RegisterSearch({ label, value, onChange, onSearch, disabled, name, maxLength = 160 }: {
  label: string; value: string; onChange: (value: string) => void;
  onSearch: () => void; disabled?: boolean; name: string; maxLength?: number;
}) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!disabled) onSearch();
  }

  return <form className="shared-register-search" aria-label={name} onSubmit={submit}>
    <label>{label}<input maxLength={maxLength} value={value} onChange={event => onChange(event.target.value)} disabled={disabled} /></label>
    <button type="submit" className="secondary-action compact-action" disabled={disabled}><Search size={16} aria-hidden="true" /> Search</button>
  </form>;
}

export function RegisterEntry({ code, title, state, detail, icon, active, disabled, entryRef, select }: {
  code: string; title: string; state: string; detail: string; icon: ReactNode;
  active: boolean; disabled: boolean; entryRef?: Ref<HTMLButtonElement>; select: () => void;
}) {
  return <button type="button" className="shared-register-entry" aria-pressed={active} disabled={disabled} ref={entryRef} onClick={select}>
    <span className="ncr-case-row-icon">{icon}</span>
    <span className="ncr-case-row-copy"><small>{code}</small><strong>{title}</strong>
      <span className="ncr-case-meta"><span className="ncr-case-state">{state}</span><span>{detail}</span></span>
    </span>
    <ChevronRight className="ncr-case-row-arrow" size={16} aria-hidden="true" />
  </button>;
}

export function RegisterBack({ label, disabled, onBack }: { label: string; disabled: boolean; onBack: () => void }) {
  return <button type="button" className="secondary-action compact-action ncr-case-back" disabled={disabled} onClick={onBack}>
    <ArrowLeft size={16} aria-hidden="true" /> {label}
  </button>;
}

export function useRegisterNavigation(initialDetail = false) {
  const [detailOpen, setDetailOpen] = useState(initialDetail);
  const heading = useRef<HTMLHeadingElement>(null);
  const registerHeading = useRef<HTMLHeadingElement>(null);
  const entry = useRef<HTMLButtonElement>(null);
  const create = useRef<HTMLButtonElement>(null);
  const pendingFocus = useRef<"detail" | "entry" | "create" | null>(null);

  useLayoutEffect(() => {
    const destination = pendingFocus.current;
    if (!destination) return;
    pendingFocus.current = null;
    const target = destination === "detail" ? heading.current
      : (destination === "create" ? create.current : entry.current) ?? registerHeading.current;
    target?.focus();
  }, [detailOpen]);

  function openDetail() {
    if (!detailOpen && window.matchMedia("(max-width: 800px)").matches) pendingFocus.current = "detail";
    setDetailOpen(true);
  }

  function returnToRegister() {
    pendingFocus.current = "entry";
    setDetailOpen(false);
  }

  function returnFromCreate() {
    pendingFocus.current = "create";
    setDetailOpen(false);
  }

  return { detailOpen, setDetailOpen, heading, registerHeading, entry, create, openDetail, returnToRegister, returnFromCreate };
}
