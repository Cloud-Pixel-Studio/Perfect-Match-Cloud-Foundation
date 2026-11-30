import { describe, expect, it } from "vitest";

import { setWorkspaceTarget, workspaceFromHash, workspaceItems, workspaceSectionsForContext, workspaceTargetFromSearch } from "./workspace-navigation";

describe("workspace navigation", () => {
  it("preserves every module deep link, including existing NCR and CAPA links", () => {
    for (const item of workspaceItems) {
      expect(workspaceFromHash(`#${item.hash}`)).toBe(item.id);
    }
    expect(workspaceFromHash("#ncr-heading")).toBe("nonconformities");
    expect(workspaceFromHash("#capa-heading")).toBe("capa");
    expect(new Set(workspaceItems.map((item) => item.hash)).size).toBe(workspaceItems.length);
  });

  it("opens overview for unknown or empty fragments", () => {
    expect(workspaceFromHash("")).toBe("overview");
    expect(workspaceFromHash("#unknown-module")).toBe("overview");
  });

  it("round-trips an exact action target without preserving stale target fields", () => {
    const target = {
      recordId: "10000000-0000-4000-8000-000000000001",
      subrecordId: "20000000-0000-4000-8000-000000000001",
      source: "capa" as const,
      unitId: "30000000-0000-4000-8000-000000000001",
      processId: "40000000-0000-4000-8000-000000000001",
    };
    const url = setWorkspaceTarget(new URL("https://qms.example/?keep=yes&pm_record=stale#capa-heading"), target);
    expect(workspaceTargetFromSearch(url.search)).toEqual(target);
    expect(url.searchParams.get("keep")).toBe("yes");
    expect(workspaceTargetFromSearch(setWorkspaceTarget(url, null).search)).toBeNull();
  });

  it("rejects malformed or unsupported action targets", () => {
    expect(workspaceTargetFromSearch("?pm_record=not-a-uuid&pm_source=capa")).toBeNull();
    expect(workspaceTargetFromSearch("?pm_record=10000000-0000-4000-8000-000000000001&pm_source=unknown")).toBeNull();
  });
});

describe("persona-aware workspace navigation", () => {
  const ids = (role: string, capabilities: string[]) => workspaceSectionsForContext(role, capabilities)
    .flatMap((section) => section.items.map((item) => item.id));

  it("shows a collaborator only assigned QMS families and self-service access", () => {
    expect(ids("member", ["documents.read", "risks.manage"])).toEqual([
      "overview", "actions", "my-profile", "permissions", "workflows", "documents", "risks",
    ]);
    const sections = workspaceSectionsForContext("member", ["documents.read"]);
    expect(sections.find(section => section.label === "My work")?.items).toContainEqual(
      expect.objectContaining({ id: "permissions", label: "My QMS permissions", hash: "qms-access-heading" }),
    );
    expect(sections.some(section => section.label === "Administration")).toBe(false);
  });

  it("does not treat a tenant owner role as QMS operating authority", () => {
    expect(ids("owner", [])).toEqual([
      "overview", "actions", "my-profile", "implementation-guide", "workflows", "company-control", "employees", "training", "company-storage", "organization", "permissions", "audit",
    ]);
  });

  it("shows customer requirements only with the dedicated read responsibility", () => {
    expect(ids("owner", ["context.read"])).not.toContain("customer-requirements");
    expect(ids("member", ["customer_requirements.manage"])).not.toContain("customer-requirements");
    expect(ids("member", ["customer_requirements.read"])).toContain("customer-requirements");
    expect(workspaceFromHash("#customer-requirements-heading")).toBe("customer-requirements");
  });

  it("offers the company guide to coordinators without granting QMS record access", () => {
    expect(ids("admin", [])).toContain("implementation-guide");
    expect(ids("member", ["documents.read"])).not.toContain("implementation-guide");
    expect(ids("auditor", ["documents.read"])).not.toContain("implementation-guide");
    expect(ids("member", ["context.read"])).toContain("implementation-guide");
    expect(ids("auditor", ["context.read"])).toContain("implementation-guide");
    expect(workspaceFromHash("#implementation-guide-heading")).toBe("implementation-guide");
  });

  it("offers personal account access and reserves company control for company administrators", () => {
    for (const role of ["owner", "admin"]) expect(ids(role, [])).toContain("company-control");
    for (const role of ["member", "auditor"]) {
      expect(ids(role, [])).toContain("my-profile");
      expect(ids(role, ["context.manage"])).not.toContain("company-control");
      expect(ids(role, ["documents.read"])).not.toContain("company-storage");
    }
    expect(workspaceFromHash("#company-control-heading")).toBe("company-control");
  });

  it("gives an auditor assurance navigation plus explicitly granted read areas", () => {
    expect(ids("auditor", ["documents.read", "controls.read"])).toEqual([
      "overview", "actions", "my-profile", "permissions", "workflows", "documents", "controls", "organization", "audit",
    ]);
  });

  it("does not expose the controls workspace for an evidence-review grant alone", () => {
    expect(ids("member", ["evidence.review"])).toEqual([
      "overview", "actions", "my-profile", "permissions", "workflows",
    ]);
  });

  it("separates internal-audit responsibilities from technical audit-trail roles", () => {
    expect(ids("member", ["audits.read"])).toEqual([
      "overview", "actions", "my-profile", "permissions", "workflows", "internal-audits",
    ]);
    expect(ids("owner", [])).not.toContain("internal-audits");
    expect(ids("auditor", [])).not.toContain("internal-audits");
    expect(workspaceFromHash("#internal-audits-heading")).toBe("internal-audits");
    expect(workspaceFromHash("#audit-heading")).toBe("audit");
  });
});

it("offers project readers the guide without granting any other QMS family",()=>{
 for(const role of ['member','auditor']){
  const sections=workspaceSectionsForContext(role,['projects.read']);
  expect(sections.flatMap(s=>s.items.map(i=>i.id))).toContain('implementation-guide');
  expect(sections.flatMap(s=>s.items.map(i=>i.id))).not.toContain('controls');
 }
 expect(workspaceSectionsForContext('member',['projects.manage']).flatMap(s=>s.items.map(i=>i.id))).not.toContain('implementation-guide');
});
