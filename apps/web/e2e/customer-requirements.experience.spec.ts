import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

const tenant = "10000000-0000-4000-8000-000000000001";
const author = "20000000-0000-4000-8000-000000000001";
const reviewer = "20000000-0000-4000-8000-000000000002";
const unit = "30000000-0000-4000-8000-000000000001";
const otherUnit = "30000000-0000-4000-8000-000000000002";
const csrf = "synthetic-test-csrf-token";
const hash = "/#customer-requirements-heading";

test("an approved customer request keeps its confirmation and independent review at mobile width", async ({ page }, info) => {
  let state: "manager" | "reviewer" | "denied" = "manager";
  const isReviewer = () => state === "reviewer";
  const isManager = () => state === "manager";
  const history: Array<{ requirement_id: string; row_version: number; status: string } & Record<string, unknown>> = [];
  const contacts: Array<Record<string, unknown>> = [];
  const capabilities = () => state === "denied" ? ["context.read"] : [
    "customer_requirements.read",
    isManager() ? "customer_requirements.manage" : "customer_requirements.review",
  ];
  await page.setViewportSize({ width: 375, height: 812 });
  await page.context().addCookies([{ name: "pm_csrf", value: csrf, domain: "127.0.0.1", path: "/" }]);
  await page.route("**/api/identity/**", async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace("/api/identity", "");
    const ok = (json: unknown, status = 200) => route.fulfill({ json, status, headers: { "X-Tenant-ID": tenant } });
    if (path === "/auth/me") return ok({ id: isReviewer() ? reviewer : author, display_name: "Synthetic coordinator", current_tenant_id: tenant, email: null });
    if (path === "/auth/tenants") return ok([{ id: tenant, name: "Synthetic Company", slug: "synthetic", role: "member" }]);
    if (path === "/qms-access/active-capabilities") return ok({ capabilities: capabilities() });
    if (path === "/organization/units") return ok([unit, otherUnit].map((id, index) => ({
      id, tenant_id: tenant, code: `SITE-${index + 1}`, name: "Synthetic facility", status: "active", unit_type: "site",
    })));
    if (!path.startsWith("/customer-requirements")) return ok({}, 404);
    if (state === "denied" || url.searchParams.get("unit_id") !== unit) return ok({}, 403);
    const current = history[0];
    if (request.method() === "GET") {
      if (path.endsWith("/versions")) return ok({ items: history, has_more: false });
      if (path.endsWith("/communications")) return ok({ items: contacts, has_more: false });
      const items = current ? [{
        ...current, approved_version: current.status === "approved" ? current.row_version : null,
        approved_cycle: current.status === "approved" ? 1 : null, distribution_recorded: false,
        approval_ready: current.status === "draft" && contacts.length > 0,
        can_decide: isReviewer() && current.status === "draft",
      }] : [];
      return ok({ items, has_more: false, can_manage: isManager() });
    }
    expect(request.headers()["x-csrf-token"]).toBe(csrf);
    const payload = request.postDataJSON();
    const scope = { tenant_id: tenant, unit_id: unit, created_at: "2026-11-29T06:00:00Z" };
    if (path.endsWith("/communications")) {
      expect(isManager()).toBe(true);
      expect(payload).toMatchObject({ kind: "requirements_confirmation", version: 1 });
      const contact = { ...payload, ...scope, requirement_id: current.requirement_id, actor_name: "Synthetic coordinator" };
      contacts.unshift(contact);
      return ok(contact, 201);
    }
    if (path.endsWith("/decision")) {
      expect(isReviewer()).toBe(true);
      expect(payload).toMatchObject({ expected_version: 1, decision: "approved" });
      const result = { ...current, ...scope, row_version: 2, status: "approved", review_note: payload.review_note, actor_name: "Synthetic reviewer" };
      history.unshift(result);
      return ok(result, 201);
    }
    expect(payload.source_type).toBe("verbal");
    expect(Object.keys(payload.requirements)).toHaveLength(5);
    const draft = { ...payload, ...scope, status: "draft", row_version: 1, cycle: 1, actor_name: "Synthetic coordinator" };
    history.unshift(draft);
    return ok(draft, 201);
  });
  await page.goto(hash);
  const workspace = page.getByRole("region", { name: "Customer requirements", exact: true });
  const units = workspace.getByLabel("Organizational unit");
  await units.selectOption(otherUnit);
  await expect(workspace.getByText("Customer requirements are unavailable for this unit.", { exact: false })).toBeVisible();
  await units.selectOption(unit);
  await workspace.getByRole("button", { name: "New requirement" }).click();
  await expect(units).toBeDisabled();
  await expect(page.getByRole("combobox", { name: "Current organization" })).toBeDisabled();
  await page.evaluate(() => { window.location.hash = "my-profile-heading"; });
  await expect(page).toHaveURL(/#customer-requirements-heading$/);
  const form = workspace.getByRole("form", { name: "Requirement draft" });
  await form.getByLabel("Request title").fill("Receiving inspection");
  await form.getByLabel("Customer name").fill("Synthetic Components");
  await form.getByLabel("Product or service").fill("Inspection service");
  await form.getByLabel("Source type").selectOption("verbal");
  await form.getByText("Requirement topics", { exact: true }).click();
  for (const topic of await form.locator("details textarea").all()) await topic.fill("The organization reviewed this topic.");
  await form.getByLabel("Ability to deliver").fill("Capacity and instruments were verified.");
  await form.getByRole("button", { name: "Save draft" }).click();
  await expect(workspace.getByText("Requirement draft saved.")).toBeVisible();
  await workspace.getByRole("button", { name: "Record communication" }).click();
  const communication = workspace.getByRole("form", { name: "Customer communication" });
  await communication.getByLabel("Communication type").selectOption("requirements_confirmation");
  await communication.getByLabel("Channel").fill("Email");
  await communication.getByLabel("Customer contact or recipient").fill("Synthetic buyer");
  await communication.getByLabel("Evidence reference").fill("Synthetic email 103");
  await communication.getByLabel("Communication summary").fill("The customer confirmed the quantity and delivery window.");
  await communication.getByRole("button", { name: "Save communication" }).click();
  await expect(workspace.getByText("Customer confirmation of this draft", { exact: true })).toBeVisible();
  await expect(workspace.getByRole("button", { name: "Review draft" })).toHaveCount(0);
  state = "reviewer";
  await page.reload();
  await units.selectOption(unit);
  await workspace.getByRole("button", { name: "Review draft" }).click();
  const decision = workspace.getByRole("form", { name: "Requirement decision" });
  await decision.getByLabel("Decision rationale").fill("Confirmed commitments and checked the customer reference.");
  await decision.getByRole("button", { name: "Record decision" }).click();
  await expect(workspace.getByText("Approved · Version 2 · Synthetic reviewer", { exact: true })).toBeVisible();
  await workspace.getByRole("button", { name: "Version history" }).click();
  await expect(workspace.getByText(/Version 1 · Draft · Synthetic coordinator/)).toBeVisible();
  const a11y = await new AxeBuilder({ page }).include('[aria-labelledby="customer-requirements-heading"]')
    .withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
  expect(a11y.violations).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  await workspace.screenshot({
    path: info.outputPath("iso-customer-requirements-mobile.png"),
    style: ".qms-app-topbar, .skip-link { visibility: hidden !important; }",
  });
  state = "denied";
  await page.reload();
  await expect(workspace).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Customer requirements", exact: true })).toHaveCount(0);
});
