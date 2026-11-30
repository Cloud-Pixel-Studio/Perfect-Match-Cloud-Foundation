import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Locator, type Page } from "@playwright/test";

test.use({ locale: "en-US", timezoneId: "UTC" });

const company = "10000000-0000-4000-8000-000000000001";
const actor = "20000000-0000-4000-8000-000000000001";
const definition = {
  id: "30000000-0000-4000-8000-000000000001", code: "WF-06", name: "Receiving review",
  description: "Review incoming evidence before releasing material.", status: "active",
};
const version = { id: "40000000-0000-4000-8000-000000000001", definition_id: definition.id, version_number: 2, status: "draft" };
const published = { ...version, id: "40000000-0000-4000-8000-000000000002", version_number: 1, status: "published" };
const first = {
  id: "50000000-0000-4000-8000-000000000001", workflow_version_id: published.id, title: "Review shipment 29",
  reference: "REC-029", status: "active", current_step_id: "60000000-0000-4000-8000-000000000001", row_version: 4,
};
const second = { ...first, id: "50000000-0000-4000-8000-000000000002", title: "Review shipment 31", reference: "REC-031" };
const action = { id: "70000000-0000-4000-8000-000000000001", transition_key: "reviewed", label: "Record review", to_step_id: first.current_step_id };

function history(instance: typeof first) {
  return [{
    id: "80000000-0000-4000-8000-000000000001", instance_id: instance.id, workflow_version_id: instance.workflow_version_id,
    event_type: "review_started", occurred_at: "2026-11-30T10:00:00Z", actor_user_id: actor,
    reason: `Receipt linked to ${instance.reference}.`,
  }];
}

const auditEvent = {
  id: "90000000-0000-4000-8000-000000000001", occurred_at: "2026-11-30T10:10:00Z",
  actor_display_name: "Lucia Navarro", actor_role: "owner", action: "document.release",
  resource_type: "document", resource_id: definition.id, request_id: "a0000000-0000-4000-8000-000000000001",
  schema_version: 2, changed_fields: ["status"], old_values: { status: "approved" }, new_values: { status: "released" },
};

async function fixture(page: Page, hash: string, role = "member", query = "") {
  const state = { wrongHistory: false, olderDenied: false, reads: [] as string[], writes: [] as string[] };
  await page.route("**/api/identity/**", route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace("/api/identity", "");
    const reply = (json: unknown) => route.fulfill({ json, headers: { "X-Tenant-ID": company } });
    if (request.method() !== "GET") {
      state.writes.push(`${request.method()} ${path}`);
      return route.abort("blockedbyclient");
    }
    state.reads.push(path);
    if (path === "/auth/me") return reply({ id: actor, current_tenant_id: company, display_name: "Synthetic member" });
    if (path === "/auth/tenants") return reply([{ id: company, name: "Synthetic quality company", slug: "synthetic", role }]);
    if (path === "/qms-access/active-capabilities") return reply({ capabilities: [] });
    if (path === "/workflows") return reply([definition]);
    if (path === "/workflow-instances") return reply([first, second]);
    if (path === "/organization/members") return reply([{ id: actor, display_name: "Lucia Navarro", role }]);
    if (path === `/workflows/${definition.id}/versions`) return reply([version, published]);
    if (path === `/workflows/versions/${version.id}/steps`) return reply([{
      id: first.current_step_id, workflow_version_id: version.id, step_key: "review", name: "Review receipt", step_type: "approval", position: 0, is_start: true,
    }]);
    if (path === `/workflows/versions/${version.id}/transitions` || path === `/workflows/versions/${version.id}/assignments`) return reply([]);
    for (const instance of [first, second]) {
      if (path === `/workflow-instances/${instance.id}/history`) return reply(history(state.wrongHistory ? first : instance));
      if (path === `/workflow-instances/${instance.id}/actions`) return reply(instance.id === first.id ? [action] : []);
    }
    if (path === "/audit/events") {
      if (url.searchParams.has("cursor") && state.olderDenied) return route.fulfill({ status: 403 });
      return reply({ items: [auditEvent], next_cursor: "synthetic-older" });
    }
    return route.fulfill({ status: 404, json: { detail: "Outside governance fixtures" } });
  });
  await page.goto(`/${query}#${hash}`);
  return state;
}

async function accessibility(page: Page, selector: string) {
  const result = await new AxeBuilder({ page }).include(selector).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
  expect(result.violations).toEqual([]);
}

async function width(panel: Locator) {
  expect(await panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  expect(await panel.page().evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
}

test("mobile workflow opens an assigned instance and never shows another instance history", async ({ page, browserName }, info) => {
  await page.setViewportSize({ width: 375, height: 850 });
  await page.emulateMedia({ colorScheme: "light" });
  const state = await fixture(page, "workflow-heading");
  const panel = page.getByRole("region", { name: "Workflows", exact: true });
  const register = panel.getByRole("complementary", { name: "Workflow instance register" });
  const row = register.getByRole("button", { name: /REC-029/ });
  await expect(row).toBeVisible();
  expect(state.reads.some(path => path.endsWith("/actions"))).toBe(false);
  await row.press("Enter");
  await expect(panel.getByRole("heading", { name: first.title, exact: true })).toBeFocused();
  await expect(register).toBeHidden();
  await expect(panel.getByRole("button", { name: "Record review", exact: true })).toBeVisible();
  await expect(panel.getByText("Receipt linked to REC-029.", { exact: true })).toBeVisible();
  await expect(panel.getByText("Cancel instance", { exact: true })).toHaveCount(0);
  await accessibility(page, ".workflow-workspace");
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ fullPage: true, path: info.outputPath("workflow-instance-mobile.png") });
  if (browserName === "chromium") await expect(page).toHaveScreenshot("workflow-instance-mobile.png", { fullPage: true });

  await page.setViewportSize({ width: 320, height: 750 });
  await width(panel);
  await panel.getByRole("button", { name: "Back to workflow instances" }).press("Enter");
  await expect(row).toBeFocused();
  state.wrongHistory = true;
  await register.getByRole("button", { name: /REC-031/ }).click();
  await expect(panel.getByRole("alert")).toContainText("could not be verified");
  await expect(panel.getByText("Receipt linked to REC-029.", { exact: true })).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "Record review" })).toHaveCount(0);
  expect(state.writes).toEqual([]);
});

test("owner can review workflow definition drafts and open the editors when needed", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const state = await fixture(page, "workflow-heading", "owner");
  const panel = page.getByRole("region", { name: "Workflows", exact: true });
  await panel.getByRole("button", { name: "Definitions", exact: true }).click();
  const register = panel.getByRole("complementary", { name: "Workflow definition register" });
  await register.getByRole("button", { name: /WF-06/ }).click();
  await expect(register).toBeVisible();
  await expect(panel.getByRole("heading", { name: definition.name, exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Publish", exact: true })).toBeVisible();
  await expect(panel.getByRole("region", { name: "Workflow steps" }).getByText("Review receipt")).toBeVisible();
  const stepsForm = panel.getByRole("form", { name: "Add step" });
  await expect(stepsForm).toBeHidden();
  await panel.getByText("Add step", { exact: true }).filter({ visible: true }).click();
  await expect(stepsForm).toBeVisible();
  await stepsForm.getByRole("textbox", { name: "Name" }).fill("Unsaved step");
  await panel.getByRole("button", { name: "Instances", exact: true }).click();
  await panel.getByRole("button", { name: "Definitions", exact: true }).click();
  await panel.getByText("Add step", { exact: true }).filter({ visible: true }).click();
  await expect(stepsForm.getByRole("textbox", { name: "Name" })).toHaveValue("Unsaved step");
  expect(state.writes).toEqual([]);
});

test("workflow deep link opens a single authorized instance on mobile", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 850 });
  const state = await fixture(page, "workflow-heading", "auditor", `?pm_source=workflow&pm_record=${first.id}`);
  const panel = page.getByRole("region", { name: "Workflows", exact: true });
  await expect(panel.getByRole("heading", { name: first.title, exact: true })).toBeVisible();
  await expect(panel.getByRole("complementary", { name: "Workflow instance register" })).toBeHidden();
  await expect(panel.getByText("Receipt linked to REC-029.", { exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Record review" })).toHaveCount(0);
  expect(state.reads.some(path => path.endsWith("/actions"))).toBe(false);
  await panel.getByRole("button", { name: "Definitions", exact: true }).click();
  await panel.getByRole("button", { name: /WF-06/ }).click();
  await expect(panel.getByRole("heading", { name: "Version 2", exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Publish", exact: true })).toHaveCount(0);
  await expect(panel.getByText("New definition", { exact: true })).toHaveCount(0);
  expect(state.writes).toEqual([]);
});

test("a workflow action sends the displayed instance version and reloads that instance", async ({ page }) => {
  const { writes } = await fixture(page, "workflow-heading");
  const commands: unknown[] = [];
  const accepted = { ...first, status: "completed", row_version: 5 };
  await page.route("**/api/identity/workflow-instances**", route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === "POST" && path.endsWith(`/${first.id}/transition`)) {
      commands.push(request.postDataJSON());
      return route.fulfill({ json: accepted });
    }
    if (request.method() === "GET" && commands.length && path.endsWith("/workflow-instances")) {
      return route.fulfill({ json: [accepted, second] });
    }
    return route.fallback();
  });
  const panel = page.getByRole("region", { name: "Workflows", exact: true });
  await panel.getByRole("button", { name: /REC-029/ }).click();
  await panel.getByRole("button", { name: "Record review" }).click();
  await expect(panel.getByRole("status").filter({ hasText: "Review shipment 29 transitioned." })).toBeVisible();
  await expect(panel.getByRole("article", { name: first.title })).toContainText("completed");
  await expect(panel.getByRole("button", { name: "Record review" })).toHaveCount(0);
  expect(commands).toEqual([{ transition_id: action.id, expected_version: first.row_version }]);
  expect(writes).toEqual([]);
});

test("audit trail shows the change first and clears recorded values when access is denied", async ({ page, browserName }, info) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ colorScheme: "dark" });
  const state = await fixture(page, "audit-heading", "owner");
  const panel = page.getByRole("region", { name: "Audit trail" });
  const event = panel.locator(".audit-event").first();
  await event.locator(":scope > summary").click();
  const differences = event.getByRole("table", { name: /Field changes/ });
  await expect(differences.getByRole("cell", { name: "approved", exact: true })).toBeVisible();
  await expect(event.getByText(auditEvent.request_id, { exact: true })).toBeHidden();
  await accessibility(page, ".audit-panel");
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ fullPage: true, path: info.outputPath("audit-trail-desktop-dark.png") });
  if (browserName === "chromium") await expect(page).toHaveScreenshot("audit-trail-desktop-dark.png", { fullPage: true });

  await page.setViewportSize({ width: 320, height: 760 });
  await width(panel);
  await event.getByText("Event identifiers", { exact: true }).click();
  await expect(event.getByText(auditEvent.request_id, { exact: true })).toBeVisible();
  state.olderDenied = true;
  await panel.getByRole("button", { name: "Load older events", exact: true }).click();
  await expect(panel.getByRole("alert")).toContainText("restricted to authorized roles");
  await expect(panel.locator(".audit-event")).toHaveCount(0);
  await expect(panel.getByText("Events loaded", { exact: true })).toHaveCount(0);
  expect(state.writes).toEqual([]);
});
