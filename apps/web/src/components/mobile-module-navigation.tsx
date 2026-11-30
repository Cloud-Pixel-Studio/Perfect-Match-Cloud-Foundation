"use client";

import { ArrowRight, Check, ChevronDown, PanelsTopLeft, Search, type LucideIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { filterWorkspaceSections, type WorkspaceId, type WorkspaceItem, type WorkspaceSection } from "../lib/workspace-navigation";
import { ModalDialog } from "./modal-dialog";

export function MobileModuleNavigation({ current, disabled, sections, icons, onNavigate }: {
  current: WorkspaceItem;
  disabled: boolean;
  sections: WorkspaceSection[];
  icons: Record<WorkspaceId, LucideIcon>;
  onNavigate: (id: WorkspaceId) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [selection, setSelection] = useState<WorkspaceId | null>(null);
  const groups = filterWorkspaceSections(sections, query);
  const count = groups.reduce((total, group) => total + group.items.length, 0);

  useEffect(() => {
    if (!open) return;
    const desktop = window.matchMedia("(width > 920px)");
    const onChange = (event: MediaQueryListEvent) => {
      if (event.matches) setOpen(false);
    };
    desktop.addEventListener("change", onChange);
    return () => desktop.removeEventListener("change", onChange);
  }, [open]);

  function navigateAfterDismissal() {
    if (!selection) return;
    setSelection(null);
    if (!disabled && sections.some(section => section.items.some(item => item.id === selection))) onNavigate(selection);
  }

  return <div className="qms-mobile-navigation">
    <button className="qms-module-trigger" type="button" aria-haspopup="dialog" aria-expanded={open}
      disabled={disabled || selection !== null} onClick={() => { setQuery(""); setOpen(true); }}>
      <span className="qms-module-trigger-icon"><PanelsTopLeft aria-hidden="true" size={20} /></span>
      <span className="qms-module-trigger-copy"><small>Module</small><strong>{current.label}</strong></span>
      <ChevronDown className="qms-module-trigger-chevron" aria-hidden="true" size={17} />
    </button>

    <ModalDialog open={open} title="Browse modules" variant="drawer" onClose={() => setOpen(false)} onDismissed={navigateAfterDismissal}>
      <div className="qms-module-drawer-search">
        <div className="qms-module-search">
          <Search aria-hidden="true" size={18} />
          <input type="search" aria-label="Search available modules" placeholder="Search available modules"
            value={query} onChange={event => setQuery(event.target.value)} onKeyDown={event => {
              if (event.key === "Escape" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                setOpen(false);
              }
            }} maxLength={100} />
        </div>
        <p className="sr-only" role="status">{query.trim() && `${count} ${count === 1 ? "module" : "modules"} found`}</p>
      </div>
      <nav className="qms-module-drawer-list" aria-label="Available modules">
        {groups.length === 0 ? <p className="qms-module-drawer-empty">No modules match your search.</p>
          : groups.map(group => <section className="qms-module-drawer-group" aria-label={group.label} key={group.label}>
            <h3>{group.label}</h3>
            {group.items.map(item => {
              const Icon = icons[item.id];
              const active = current.id === item.id;
              return <a href={`#${item.hash}`} key={item.id} aria-current={active ? "page" : undefined} onClick={event => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                event.preventDefault();
                setSelection(item.id);
                setOpen(false);
              }}>
                <Icon aria-hidden="true" size={19} />
                <span>{item.label}</span>
                {active ? <Check aria-hidden="true" size={17} /> : <ArrowRight aria-hidden="true" size={17} />}
              </a>;
            })}
          </section>)}
      </nav>
    </ModalDialog>
  </div>;
}
