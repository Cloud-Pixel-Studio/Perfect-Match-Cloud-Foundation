import { describe, expect, it, vi } from "vitest";
import { compareMigrationDestination } from "./document-migration-inventory";
import { loadMigrationDestination, type GuideRecord } from "./guided-journey-data";

const context = { tenantId: "10000000-0000-4000-8000-000000000001", userId: "20000000-0000-4000-8000-000000000001", unitId: "30000000-0000-4000-8000-000000000001" };
const caps = ["projects.read", "projects.manage", "processes.read", "documents.read"];
const makeId = (index: number) => `40000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
const makeDocument = (index: number) => ({ id: makeId(index), tenant_id: context.tenantId, unit_id: context.unitId,
  code: `D-${index}`, title: "Sample instruction", current_revision_id: null, status: "draft" });

function mock(options: { capResult?: string[][]; processRows?: object[]; documents?: object[]; endUser?: string } = {}) {
  let accessReads = 0;
  let identityReads = 0;
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "https://test.invalid");
    if (url.pathname.endsWith("/auth/me")) return Response.json({ id: identityReads++ ? options.endUser ?? context.userId : context.userId, current_tenant_id: context.tenantId });
    if (url.pathname.includes("/organization/units/")) return Response.json({ id: context.unitId, tenant_id: context.tenantId,
      code: "U1", name: "Practice", unit_type: "site", status: "active" });
    if (url.pathname.endsWith("/qms-access/effective")) return Response.json({ unit_id: context.unitId,
      capabilities: options.capResult?.[accessReads++] ?? caps });
    const start = Number(url.searchParams.get("offset"));
    const limit = Number(url.searchParams.get("limit"));
    expect(url.searchParams.get("unit_id")).toBe(context.unitId);
    if (url.pathname.endsWith("/processes")) return Response.json((options.processRows ?? []).slice(start, start + limit));
    if (url.pathname.endsWith("/documents")) return Response.json((options.documents ?? []).slice(start, start + limit + 1));
    throw new Error("Unexpected read");
  });
}

describe("authorized destination inventory", () => {
  it("checks the unit, reads all document pages and rechecks the context before returning", async () => {
    const request = mock({ documents: Array.from({ length: 101 }, (_, index) => makeDocument(index)) });
    const result = await loadMigrationDestination(context, undefined, request);
    expect(result.documents.records).toHaveLength(101);
    expect(result.documents.limited).toBe(false);
    expect(request.mock.calls.filter(([url]) => String(url).includes("/documents?")).map(([url]) => String(url))).toEqual([
      `/api/identity/documents?unit_id=${context.unitId}&limit=100&offset=0`,
      `/api/identity/documents?unit_id=${context.unitId}&limit=100&offset=100`,
    ]);
    expect(request.mock.calls.filter(([url]) => String(url).includes("/auth/me"))).toHaveLength(2);
  });

  it("rejects a missing grant before any index read, even when the user can manage projects", async () => {
    const request = mock({ capResult: [caps.filter(cap => cap !== "documents.read")] });
    await expect(loadMigrationDestination(context, undefined, request)).rejects.toMatchObject({ status: 403 });
    expect(request.mock.calls.every(([url]) => !/\/(documents|processes)\?/.test(String(url)))).toBe(true);
  });

  it("rejects another unit's process or another company's document before publishing results", async () => {
    const process = { id: makeId(0), unit_id: context.unitId.replace(/1$/, "2"), code: "PROC", name: "Wrong unit", status: "active" };
    await expect(loadMigrationDestination(context, undefined, mock({ processRows: [process] }))).rejects.toThrow();
    const foreign = { ...makeDocument(0), tenant_id: context.tenantId.replace(/1$/, "2") };
    await expect(loadMigrationDestination(context, undefined, mock({ documents: [foreign] }))).rejects.toThrow();
  });

  it("discards results when the identity or permissions change during reads", async () => {
    await expect(loadMigrationDestination(context, undefined, mock({ capResult: [caps, ["projects.read"]] }))).rejects.toMatchObject({ status: 403 });
    await expect(loadMigrationDestination(context, undefined, mock({ endUser: makeId(42) }))).rejects.toMatchObject({ status: 409 });
  });

  it("distinguishes matched, archived, missing and unchecked codes", () => {
    const data = (code: string, state = "active"): GuideRecord => ({ id: code, code, state, name: code, qualified: state === "active" });
    const rows = [" PACK ", "Store", "Proc-X", "pack"].map((source_process, index) => ({ number: index + 2, source_id: `S${index}`,
      document_code: `D-${index}`, title: "Demo", source_revision: "A", source_process }));
    const destination = { processes: { limited: false, records: [data("pack"), data("store", "archived")] },
      documents: { limited: false, records: [data("d-0", "obsolete")] } };
    expect(compareMigrationDestination(rows, destination)).toMatchObject([
      { process: "active", document: "existing", needsReview: true },
      { process: "archived", document: "no_unit_match", needsReview: true },
      { process: "missing", document: "no_unit_match", needsReview: true },
      { process: "active", document: "no_unit_match", needsReview: false },
    ]);
    destination.documents.limited = true;
    destination.processes.limited = true;
    expect(compareMigrationDestination(rows, destination)[2]).toMatchObject({ process: "unchecked", document: "unchecked" });
  });
});
