import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

const tenant = "10000000-0000-4000-8000-000000000001";
const author = "20000000-0000-4000-8000-000000000001";
const reviewer = "20000000-0000-4000-8000-000000000002";
const unit = "30000000-0000-4000-8000-000000000001";
const requirementId = "40000000-0000-4000-8000-000000000001";
const csrf = "synthetic-test-csrf-token";

for (const variant of [
  { name: "mobile-light", width: 375, height: 812, theme: "light" },
  { name: "tablet-light", width: 768, height: 1024, theme: "light" },
  { name: "desktop-dark", width: 1280, height: 900, theme: "dark" },
] as const) test(`a design preserves its controls, approver and baseline at ${variant.name}`, async ({ page }, info) => {
  type Role = "designer" | "reviewer" | "customer-reader";
  type Version = {
    design_id: string; row_version: number; status: string; controls: Record<string, { result: string }>;
  } & Record<string, unknown>;
  let role: Role = "designer";
  const canManage = () => role === "designer";
  const canReview = () => role === "reviewer";
  const canRead = () => role !== "customer-reader";
  const history: Version[] = [];
  const scope = { tenant_id: tenant, unit_id: unit, requirement_id: requirementId, created_at: "2026-11-29T17:00:00Z" };
  const requirement = { ...scope, row_version: 2, cycle: 1, status: "approved", title: "Incoming inspection",
    customer_name: "Synthetic Components", offering: "Inspection service", source_type: "written", source_reference: "Order 41",
    requirements: {}, feasibility: "Capacity available", change_reason: null, document_updates: null,
    actor_name: "Synthetic reviewer", review_note: "Approved request", approved_version: 2,
    approved_cycle: 1, distribution_recorded: false, can_decide: false, approval_ready: false };
  const designPath = `/customer-requirements/${requirementId}/designs`;
  let designRequests = 0;
  await page.setViewportSize({ width: variant.width, height: variant.height });
  await page.emulateMedia({ colorScheme: variant.theme });
  await page.context().addCookies([{ name: "pm_csrf", value: csrf, domain: "127.0.0.1", path: "/" }]);
  await page.route("**/api/identity/**", async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace("/api/identity", "");
    const ok = (json: unknown, status = 200) => route.fulfill({ json, status, headers: { "X-Tenant-ID": tenant } });
    if (path === "/auth/me") return ok({ id: canReview() ? reviewer : author, display_name: "Synthetic design team", current_tenant_id: tenant });
    if (path === "/auth/tenants") return ok([{ id: tenant, name: "Synthetic Company", slug: "synthetic", role: "member" }]);
    if (path === "/qms-access/active-capabilities") return ok({ capabilities: [
      "customer_requirements.read", ...(canRead() ? ["design_development.read"] : []),
      ...(canManage() ? ["design_development.manage"] : []),
      ...(canReview() ? ["design_development.approve"] : []),
    ] });
    if (path === "/organization/units") return ok([{ id: unit, tenant_id: tenant, code: "SITE-A", name: "Synthetic facility", status: "active", unit_type: "site" }]);
    if (path === "/customer-requirements") return ok({
      items: [requirement], has_more: false, can_manage: false, can_read_releases: false, can_read_designs: canRead(),
    });
    if (!path.startsWith(designPath)) return ok({}, 404);
    designRequests += 1;
    expect(canRead()).toBe(true);
    expect(url.searchParams.get("unit_id")).toBe(unit);
    const current = history[0];
    if (request.method() === "GET") {
      if (path.endsWith("/versions")) return ok({ items: history, has_more: false });
      const items = current ? [{ ...current, approved_version: history.find(row => row.status === "approved")?.row_version ?? null,
        can_review: canReview() && current.status === "draft",
        approval_ready: Object.values(current.controls).filter(control => control.result === "passed").length === 3 }] : [];
      return ok({ items, has_more: false, approved_source_version: 2, can_manage: canManage() });
    }
    expect(request.headers()["x-csrf-token"]).toBe(csrf);
    const body = request.postDataJSON();
    let record: Version;
    if (path.endsWith("/decision")) {
      expect(canReview()).toBe(true);
      expect(body).toMatchObject({ expected_version: 1, decision: "approved" });
      record = { ...current, ...scope, row_version: 2, status: "approved", decision_note: body.decision_note, actor_name: "Synthetic design approver" };
    } else if (path.endsWith("/versions")) {
      expect(canManage()).toBe(true);
      expect(body).toMatchObject({ expected_version: 2, source_version: 2 });
      expect(Object.keys(body.controls)).toHaveLength(0);
      expect(body.notes).toMatchObject({ change_reason: "Update the report handoff", conformity_impact: "Review the revised transfer",
        preventive_actions: "Run the updated pilot before approval" });
      record = { ...current, ...scope, ...body, row_version: 3, status: "draft", is_change: true, decision_note: null, actor_name: "Synthetic designer" };
    } else {
      expect(canManage()).toBe(true);
      expect(body.source_version).toBe(2);
      expect(Object.keys(body.notes)).toHaveLength(15);
      expect(body.controls).toMatchObject({
        review: { result: "passed", evidence: "Design review record" },
        verification: { result: "passed", evidence: "Verification record" },
        validation: { result: "passed", evidence: "Validation record" },
      });
      record = { ...scope, ...body, row_version: 1, status: "draft", is_change: false, decision_note: null, actor_name: "Synthetic designer" };
    }
    history.unshift(record);
    return ok(record, 201);
  });
  const workspace = page.getByRole("region", { name: "Customer requirements", exact: true });
  const panel = workspace.getByRole("region", { name: "Design and development", exact: true });
  const units = workspace.getByLabel("Organizational unit");
  const openDesigns = async () => {
    await units.selectOption(unit);
    await workspace.getByRole("button", { name: /Incoming inspection.*Approved/ }).click();
    await workspace.getByRole("button", { name: "Design and development", exact: true }).click();
  };
  await page.goto("/#customer-requirements-heading");
  await openDesigns();
  await panel.getByRole("button", { name: "New design", exact: true }).click();
  await expect(units).toBeDisabled();
  if (variant.width <= 920) await expect(page.getByRole("button", { name: /^Module / })).toBeDisabled();
  await expect(workspace.getByRole("button", { name: "Communications", exact: true })).toBeDisabled();
  const draft = panel.getByRole("form", { name: "Design draft" });
  await draft.getByLabel("Design reference").fill("DC-41");
  await draft.getByLabel("Design title").fill("Inspection service design");
  for (const group of ["Planning", "Design inputs", "Design outputs"]) {
    const section = draft.locator("details").filter({ has: page.locator("summary", { hasText: new RegExp(`^${group}$`) }) });
    await section.getByText(group, { exact: true }).click();
    for (const entry of await section.locator("textarea").all()) await entry.fill("Recorded with the synthetic design team.");
  }
  await draft.getByText("Review, verification and validation", { exact: true }).click();
  for (const kind of ["Design review", "Verification", "Validation"]) {
    const control = draft.getByRole("group", { name: kind, exact: true });
    await control.getByLabel("Result").selectOption("passed");
    await control.getByLabel("Evidence reference").fill(`${kind} record`);
  }
  await draft.getByRole("button", { name: "Save design draft" }).click();
  await expect(panel.getByText("3 of 3 passed", { exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Review design draft" })).toHaveCount(0);
  role = "reviewer";
  await page.reload();
  await openDesigns();
  await panel.getByRole("button", { name: "Review design draft" }).click();
  const review = panel.getByRole("form", { name: "Design decision" });
  await review.getByLabel("Decision note").fill("Confirmed that the three controls use distinct evidence.");
  await review.getByRole("button", { name: "Record design decision" }).click();
  await expect(panel.getByText(/Approved · Synthetic design approver/)).toBeVisible();
  role = "designer";
  await page.reload();
  await openDesigns();
  await panel.getByRole("button", { name: "Propose design change" }).click();
  await expect(draft.getByText(/before recording fresh review/)).toBeVisible();
  await draft.getByLabel("Change and reason").fill("Update the report handoff");
  await draft.getByLabel("Impact on conformity and affected outputs").fill("Review the revised transfer");
  await draft.getByLabel("Actions to prevent adverse impacts").fill("Run the updated pilot before approval");
  await draft.getByRole("button", { name: "Save design draft" }).click();
  await expect(panel.getByText(/Version 2 remains the last approved design/)).toBeVisible();
  await expect(panel.getByText("0 of 3 passed", { exact: true })).toBeVisible();
  const controlResults = panel.getByRole("list", { name: "Current control results" });
  await expect(controlResults.getByRole("listitem")).toHaveCount(3);
  await expect(controlResults.getByText("Pending", { exact: true })).toHaveCount(3);
  await panel.getByRole("button", { name: "Design history" }).click();
  await expect(panel.getByText(/Version 2 · Approved · Synthetic design approver/)).toBeVisible();
  const a11y = await new AxeBuilder({ page }).include('[aria-labelledby="design-development-heading"]')
    .withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
  expect(a11y.violations).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  await expect(page.locator("html")).toHaveAttribute("data-theme", variant.theme);
  await page.locator(".qms-app-topbar, .skip-link").evaluateAll(nodes => nodes.forEach(node => node.remove()));
  await panel.screenshot({ path: info.outputPath(`iso-design-development-${variant.name}.png`) });
  role = "customer-reader";
  const prevRequests = designRequests;
  await page.reload();
  await units.selectOption(unit);
  await workspace.getByRole("button", { name: /Incoming inspection.*Approved/ }).click();
  await expect(workspace.getByRole("button", { name: "Communications", exact: true })).toBeVisible();
  await expect(workspace.getByRole("button", { name: "Design and development", exact: true })).toHaveCount(0);
  expect(designRequests).toBe(prevRequests);
});
