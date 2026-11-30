import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

test.use({ locale: "en-US", timezoneId: "UTC" });

const company = "10000000-0000-4000-8000-000000000001";
const person = "20000000-0000-4000-8000-000000000001";
const unitA = "30000000-0000-4000-8000-000000000001";
const unitB = "30000000-0000-4000-8000-000000000002";
const process = "40000000-0000-4000-8000-000000000001";

function record(unitId: string, index: number) {
  const urgent = index === 1;
  return {
    id: `50000000-0000-4000-8000-${String(index).padStart(12, "0")}`, unit_id: unitId, process_id: process,
    code: `DEMO-NC-0${index}`, name: urgent ? "Incoming inspection discrepancy" : index === 2 ? "Incomplete packing record" : "Assembly line observation",
    source_type: urgent ? "supplier" : "internal", severity: urgent ? "critical" : "minor",
    description: "The synthetic inspection record needs controlled follow-up.",
    detected_date: "2026-11-21", detected_by_user_id: person, owner_user_id: person, target_date: "2026-11-26",
    containment_required: urgent, containment_action: urgent ? "Affected material is segregated for verification." : "",
    containment_owner_user_id: urgent ? person : null, containment_completed: false, containment_date: null,
    disposition: null, disposition_notes: "", root_cause_summary: urgent ? "Investigation remains open." : "", closure_notes: "", cancellation_reason: "",
    state: urgent ? "containment" : "open", row_version: 1, is_overdue: urgent, days_overdue: urgent ? 4 : 0,
    opened_by_user_id: person, opened_at: "2026-11-21T08:00:00Z", reviewed_by_user_id: null, reviewed_at: null,
    closed_by_user_id: null, closed_at: null, cancelled_by_user_id: null, cancelled_at: null,
  };
}

async function useSyntheticRegister(page: Page) {
  const state = {
    wrongUnit: false, wrongAccess: false, writes: [] as string[],
    queries: [] as { unit: string; query: string; severity: string }[],
  };
  const authorCaps = ["ncr.read", "ncr.manage", "ncr.review", "processes.read", "capa.read", "documents.read"];
  const siteA = [record(unitA, 1), record(unitA, 2)];
  const siteB = [record(unitB, 3)];
  await page.route("**/api/identity/**", route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace("/api/identity", "");
    const unit = url.searchParams.get("unit_id") ?? unitA;
    const reply = (json: unknown) => route.fulfill({ json, headers: { "X-Tenant-ID": company } });
    if (request.method() !== "GET") {
      state.writes.push(`${request.method()} ${path}`);
      return route.abort("blockedbyclient");
    }
    if (path === "/auth/me") return reply({ id: person, current_tenant_id: company, display_name: "Synthetic case owner" });
    if (path === "/auth/tenants") return reply([{ id: company, name: "Synthetic quality company", slug: "synthetic", role: "member" }]);
    if (path === "/qms-access/active-capabilities") return reply({ capabilities: authorCaps });
    if (path === "/organization/units") return reply([
      { id: unitA, code: "DEMO-IN", name: "Receiving", status: "active" },
      { id: unitB, code: "DEMO-ASSY", name: "Assembly", status: "active" },
    ]);
    if (path === "/qms-access/effective") return reply({
      unit_id: state.wrongAccess ? unitB : unit, capabilities: unit === unitA ? authorCaps : ["ncr.read"],
    });
    if (path === "/organization/members") return reply([{ id: person, display_name: "Synthetic case owner" }]);
    if (path === `/processes/${process}`) return reply({ id: process, code: "QC-01", name: "Incoming inspection", status: "active" });
    if (path === "/capas") return reply([]);
    if (/^\/nonconformities\/[^/]+\/document-links$/.test(path)) return reply([]);
    if (path === "/nonconformities") {
      const query = url.searchParams.get("q") ?? "";
      const severity = url.searchParams.get("severity") ?? "";
      state.queries.push({ unit, query, severity });
      const records = state.wrongUnit || unit === unitB ? siteB : siteA;
      return reply(records.filter(item => (!severity || item.severity === severity) &&
        `${item.code} ${item.name}`.toLowerCase().includes(query.toLowerCase())));
    }
    return route.fulfill({ status: 404, json: { detail: "Outside synthetic case fixture" } });
  });
  await page.goto("/#ncr-heading");
  const panel = page.getByRole("region", { name: "Nonconformities", exact: true });
  const register = panel.getByRole("complementary", { name: "Nonconformity register" });
  await expect(register.getByRole("button", { name: /DEMO-NC-01/ })).toBeVisible();
  return { panel, register, state };
}

test("mobile nonconformity register shows urgency, preserves the edit, and switches unit", async ({ page, browserName }, info) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.emulateMedia({ colorScheme: "light" });
  const { panel, register, state } = await useSyntheticRegister(page);
  const urgent = register.getByRole("button", { name: /DEMO-NC-01/ });
  const title = panel.getByRole("heading", { name: "Incoming inspection discrepancy", exact: true });
  const filters = panel.getByText("Filters", { exact: true });
  await expect(title).toHaveCount(0);
  await expect(panel.getByRole("combobox", { name: "Severity" })).toHaveCount(0);
  await filters.click();
  await panel.getByRole("combobox", { name: "Severity" }).selectOption("critical");
  await panel.getByRole("button", { name: "Search records" }).click();
  await expect(panel.locator(".ncr-register-filters summary")).toContainText("1 applied");
  await expect(register.getByRole("button")).toHaveCount(1);
  await expect(urgent).toContainText("4 days overdue");
  expect(state.queries.at(-1)).toEqual({ unit: unitA, query: "", severity: "critical" });
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ fullPage: true, path: info.outputPath("ncr-register-mobile.png") });

  await urgent.press("Enter");
  await expect(title).toBeFocused();
  await expect(register).toBeHidden();
  await expect(panel.getByText("Required · pending", { exact: true })).toBeVisible();
  await expect(panel.getByRole("article").getByText("4 days overdue", { exact: true })).toBeVisible();
  await expect(panel.getByRole("region", { name: "Corrective actions from this record" })).toContainText("No corrective actions are linked");
  const links = panel.getByRole("region", { name: "Related records", exact: true });
  await expect(links.getByRole("heading", { name: "Controlled document revisions", exact: true })).toBeVisible();
  await expect(links.getByText("No active links on this page.")).toBeVisible();
  await expect(links.getByRole("heading", { name: "Risks and opportunities" })).toHaveCount(0);
  const a11y = await new AxeBuilder({ page }).include(".case-workspace").withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
  expect(a11y.violations).toEqual([]);
  await page.evaluate(() => window.scrollTo(0, 0));
  if (browserName === "chromium") await expect(page).toHaveScreenshot("ncr-detail-mobile.png", { fullPage: true });

  await page.setViewportSize({ width: 320, height: 700 });
  await panel.getByRole("button", { name: "Edit record" }).click();
  await panel.getByRole("textbox", { name: "Title", exact: true }).fill("Unsaved inspection detail");
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  expect(await panel.locator(".ncr-editor").evaluate(editor => editor.scrollWidth - editor.clientWidth)).toBeLessThanOrEqual(1);
  await panel.getByRole("button", { name: "Back to case register" }).press("Enter");
  await expect(urgent).toBeFocused();
  await urgent.press("Enter");
  await expect(panel.getByRole("textbox", { name: "Title", exact: true })).toHaveValue("Unsaved inspection detail");

  await panel.getByRole("combobox", { name: "Organization scope" }).selectOption(unitB);
  const assembly = register.getByRole("button", { name: /DEMO-NC-03/ });
  await expect(assembly).toBeVisible();
  await expect(urgent).toHaveCount(0);
  await assembly.click();
  await expect(panel.getByRole("heading", { name: "Assembly line observation" })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Edit record" })).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "Record decision" })).toHaveCount(0);
  await expect(links).toHaveCount(0);
  expect(state.writes).toEqual([]);
});

test("wide nonconformity register keeps both panes and rejects mismatched scopes", async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ colorScheme: "dark" });
  const { panel, register, state } = await useSyntheticRegister(page);
  const refresh = panel.getByRole("button", { name: "Refresh nonconformities" });
  await expect(panel.getByRole("heading", { name: "Incoming inspection discrepancy" })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Back to case register" })).toHaveCount(0);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  const a11y = await new AxeBuilder({ page }).include(".case-workspace").withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
  expect(a11y.violations).toEqual([]);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ fullPage: true, path: info.outputPath("ncr-wide-dark.png") });

  await page.setViewportSize({ width: 768, height: 1024 });
  await expect(register).toBeVisible();
  await expect(panel.getByRole("heading", { name: "Incoming inspection discrepancy" })).toHaveCount(0);
  await register.getByRole("button", { name: /DEMO-NC-01/ }).click();
  await expect(panel.getByRole("heading", { name: "Incoming inspection discrepancy" })).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);

  state.wrongUnit = true;
  await refresh.click();
  await expect(panel.getByRole("alert")).toContainText("did not match the selected unit");
  await expect(panel.getByText("Assembly line observation")).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "Edit record" })).toHaveCount(0);
  state.wrongUnit = false;
  state.wrongAccess = true;
  const reads = state.queries.length;
  await refresh.click();
  await expect(panel.getByRole("alert")).toContainText("did not match the selected unit");
  await expect(register).toHaveCount(0);
  expect(state.queries).toHaveLength(reads);
  expect(state.writes).toEqual([]);
});
