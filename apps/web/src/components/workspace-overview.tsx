"use client";

import { ArrowUpRight, Building2, Search, type LucideIcon } from "lucide-react";
import { useRef, useState } from "react";

import { type WorkspaceId, type WorkspaceItem, type WorkspaceTarget } from "../lib/workspace-navigation";
import { ActionCenterWorkspace } from "./action-center-workspace";

const roleNames: Record<string, string> = {
  owner: "Company owner",
  admin: "Company administrator",
  auditor: "Auditor",
  member: "Team member",
};

function directoryLabel(item: WorkspaceItem, role: string) {
  return item.id === "permissions" && role !== "owner" ? "My QMS permissions" : item.label;
}

function directoryDescription(item: WorkspaceItem, role: string) {
  return item.id === "permissions" && role !== "owner"
    ? "Check your assigned responsibilities and their scope."
    : item.description;
}

export function WorkspaceOverview({ tenantName, role, sections, icons, onNavigate }: {
  tenantName: string;
  role: string;
  sections: { label: string; items: WorkspaceItem[] }[];
  icons: Record<WorkspaceId, LucideIcon>;
  onNavigate: (id: WorkspaceId, target?: WorkspaceTarget | null) => void;
}) {
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const personalPermissions = role !== "owner"
    ? sections.flatMap(section => section.items).find(item => item.id === "permissions")
    : undefined;
  const groups = sections.map(section => {
    const items = section.items.filter(item => item.id !== "overview" && item.id !== "actions" && item !== personalPermissions);
    if (personalPermissions && items.some(item => item.id === "my-profile")) items.push(personalPermissions);
    return {
      label: section.label,
      items: items.filter(item => {
        const searchText = [section.label, directoryLabel(item, role), directoryDescription(item, role)].join(" ").toLowerCase();
        return words.every(word => searchText.includes(word));
      }),
    };
  }).filter(section => section.items.length > 0);
  const resultCount = groups.reduce((total, group) => total + group.items.length, 0);

  function focusDirectory() {
    search.current?.focus({ preventScroll: true });
    search.current?.scrollIntoView({ block: "center" });
  }

  return <section className="qms-overview" aria-labelledby="overview-heading">
    <header className="qms-overview-header">
      <div className="qms-overview-company">
        <span className="qms-overview-company-icon"><Building2 aria-hidden="true" size={25} /></span>
        <div>
          <h1 id="overview-heading">Quality overview</h1>
          <p>{tenantName} <span className="qms-overview-role">{roleNames[role] ?? role}</span></p>
        </div>
      </div>
      <button className="secondary-action compact-action" onClick={focusDirectory} type="button">
        <Search aria-hidden="true" size={17} /> Find a module
      </button>
    </header>
    <ActionCenterWorkspace compact role={role} onNavigate={onNavigate} />
    <section className="qms-module-directory" aria-labelledby="module-directory-heading">
      <div className="qms-module-directory-heading">
        <h2 id="module-directory-heading">Module directory</h2>
        <div className="qms-module-search">
          <Search aria-hidden="true" size={18} />
          <input ref={search} type="search" aria-label="Search available modules" placeholder="Search available modules"
            value={query} onChange={event => setQuery(event.target.value)} maxLength={100} />
        </div>
      </div>
      <p className="sr-only" role="status">{words.length > 0 && `${resultCount} ${resultCount === 1 ? "module" : "modules"} found`}</p>
      {groups.length === 0 ? <div className="qms-module-no-results">
        <strong>No modules match your search.</strong>
        <button className="secondary-action compact-action" type="button" onClick={() => { setQuery(""); focusDirectory(); }}>Clear search</button>
      </div> : groups.map(section => <section className="qms-module-group" key={section.label} aria-label={section.label}>
        <h3>{section.label}</h3>
        <div className="qms-overview-grid">{section.items.map(item => {
          const Icon = icons[item.id];
          const label = directoryLabel(item, role);
          return <a className="qms-overview-card" href={`#${item.hash}`} key={item.id} onClick={event => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            onNavigate(item.id);
          }}>
            <span className="qms-overview-card-icon"><Icon aria-hidden="true" size={19} /></span>
            <span className="qms-overview-card-copy"><strong>{label}</strong><small>{directoryDescription(item, role)}</small></span>
            <ArrowUpRight className="qms-overview-card-arrow" aria-hidden="true" size={17} />
          </a>;
        })}</div>
      </section>)}
    </section>
  </section>;
}
