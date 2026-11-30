import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

test.use({ locale: "en-US", timezoneId: "UTC" });

const company = "10000000-0000-4000-8000-000000000001";
const owner = "20000000-0000-4000-8000-000000000001";
const unitA = "30000000-0000-4000-8000-000000000001";
const unitB = "30000000-0000-4000-8000-000000000002";
const process = "40000000-0000-4000-8000-000000000001";

function record(index: number, unit: string) {
  const opportunity = index === 2;
  const overdue = index === 1;
  return {
    id: `50000000-0000-4000-8000-00000000000${index}`, unit_id: unit, process_id: process,
    code: `RISK-0${index}`, name: ["", "Supplier delivery disruption", "Reduce receiving inspection time", "Assembly calibration drift"][index],
    risk_type: opportunity ? "opportunity" : "risk", category: "operational", source: "Process review",
    description: "A synthetic assessment for the QMS register.", cause: "Schedule change", potential_effect: "Delayed production",
    benefit: opportunity ? "Earlier material release" : "", opportunity_action: "", mitigation_plan: "Verify the backup supplier each week.",
    owner_user_id: overdue ? owner : null, likelihood: opportunity ? 3 : 4, impact: opportunity ? 4 : 5,
    residual_likelihood: 2, residual_impact: opportunity ? 3 : 4, response_strategy: opportunity ? "enhance" : "mitigate",
    target_date: "2026-11-27", review_date: "2026-12-08", state: "monitoring", row_version: 3, closure_notes: "",
    initial_score: opportunity ? 12 : 20, initial_level: opportunity ? "high" : "critical",
    residual_score: opportunity ? 6 : 8, residual_level: "moderate", scoring_model: "5x5",
    is_overdue: overdue, days_overdue: overdue ? 3 : 0,
    assessed_at: "2026-11-12T10:00:00Z", reviewed_at: "2026-11-22T10:00:00Z", closed_at: null,
  };
}

async function useSyntheticRiskRegister(page: Page) {
  const state = { wrongRows: false, wrongAccess: false, writes: [] as string[], reads: [] as string[] };
  const editorCaps = ["risks.read", "risks.manage", "processes.read", "documents.read", "capa.read"];
  const unitRecords = [record(1, unitA), record(2, unitA)];
  const assemblyRisk = record(3, unitB);
  const processReference = { id: process, code: "OP-07", name: "Receiving inspection", status: "active" };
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
    state.reads.push(`${path}${url.search}`);
    if (path === "/auth/me") return reply({ id: owner, current_tenant_id: company, display_name: "Synthetic member" });
    if (path === "/auth/tenants") return reply([{ id: company, name: "Synthetic operations company", slug: "synthetic", role: "member" }]);
    if (path === "/qms-access/active-capabilities") return reply({ capabilities: editorCaps });
    if (path === "/qms-access/effective") return reply({
      unit_id: state.wrongAccess ? unitB : unit, capabilities: unit === unitA ? editorCaps : ["risks.read"],
    });
    if (path === "/organization/units") return reply([
      { id: unitA, code: "DEMO-IN", name: "Receiving", status: "active" },
      { id: unitB, code: "DEMO-AS", name: "Assembly", status: "active" },
    ]);
    if (path === "/organization/members") return reply([{ id: owner, display_name: "Lucia Navarro" }]);
    if (path === `/processes/${process}`) return reply(processReference);
    if (path === "/capas" || /^\/risks\/[^/]+\/document-links$/.test(path)) return reply([]);
    if (path === "/risks") {
      const records = unit === unitB || state.wrongRows ? [assemblyRisk] : unitRecords;
      const query = (url.searchParams.get("q") ?? "").toLowerCase();
      const status = url.searchParams.get("state");
      const type = url.searchParams.get("risk_type");
      return reply(records.filter(row => (!status || row.state === status) && (!type || row.risk_type === type)
        && `${row.code} ${row.name}`.toLowerCase().includes(query)));
    }
    return route.fulfill({ status: 404, json: { detail: "Outside synthetic risk fixture" } });
  });
  await page.goto("/#risks-heading");
  const panel = page.getByRole("region", { name: "Risks & opportunities", exact: true });
  const register = panel.getByRole("complementary", { name: "Risk register" });
  return { panel, register, state, unitRecords };
}

test("mobile risk focuses the case, prioritizes exposure and preserves the assessment draft", async ({ page, browserName }, info) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.emulateMedia({ colorScheme: "light" });
  const { panel, register, state } = await useSyntheticRiskRegister(page);
  const row = register.getByRole("button", { name: /RISK-01/ });
  const details = panel.getByRole("heading", { name: "Supplier delivery disruption", exact: true });
  await expect(row).toContainText("Residual 8/25 · moderate");
  await expect(details).toBeHidden();
  const filters = panel.locator(".ncr-register-filters");
  await filters.locator("summary").click();
  await filters.getByLabel("Type").selectOption("risk");
  await panel.getByRole("button", { name: "Search risks" }).click();
  await expect(filters).toContainText("1 applied");
  await expect(register.getByRole("button", { name: /RISK-02/ })).toHaveCount(0);
  await row.press("Enter");
  await expect(details).toBeFocused();
  await expect(register).toBeHidden();
  const scores = panel.getByRole("group", { name: "Assessment scores" });
  await expect(scores).toContainText(/Initial exposure20\/25critical/);
  await expect(scores).toContainText(/Residual exposure8\/25moderate/);
  await expect(panel.getByText("Lucia Navarro", { exact: true })).toBeVisible();
  await expect(panel.getByText("3 days overdue", { exact: true }).filter({ visible: true })).toBeVisible();
  await expect(panel.getByText("Dec 8, 2026", { exact: true })).toBeVisible();
  await expect(panel.getByRole("region", { name: "Related document revisions" })).toContainText("No active links");
  await expect(panel.getByRole("region", { name: "Related control implementations" })).toHaveCount(0);
  await expect(panel.getByRole("heading", { name: "Review and workflow" })).toHaveCount(0);
  const accessibility = await new AxeBuilder({ page }).include(".risk-workspace").withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
  expect(accessibility.violations).toEqual([]);
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ fullPage: true, path: info.outputPath("risk-detail-mobile.png") });
  if (browserName === "chromium") await expect(page).toHaveScreenshot("risk-detail-mobile.png", { fullPage: true });

  await page.setViewportSize({ width: 320, height: 700 });
  await panel.getByRole("button", { name: "Edit assessment" }).click();
  const draftName = panel.getByRole("textbox", { name: "Name", exact: true });
  await draftName.fill("Keep this draft for the same risk");
  await expect(panel.getByRole("button", { name: "Save assessment" })).toBeEnabled();
  await expect.poll(() => panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  await panel.getByRole("button", { name: "Back to risk register" }).press("Enter");
  await expect(row).toBeFocused();
  await row.press("Enter");
  await expect(draftName).toHaveValue("Keep this draft for the same risk");

  const prior = state.reads.length;
  await panel.getByLabel("Organization scope").selectOption(unitB);
  const readOnly = register.getByRole("button", { name: /RISK-03/ });
  await expect(readOnly).toBeVisible();
  await expect(row).toHaveCount(0);
  await readOnly.click();
  await expect(panel.getByRole("heading", { name: "Assembly calibration drift" })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Edit assessment" })).toHaveCount(0);
  await expect(panel.getByRole("region", { name: "Related document revisions" })).toHaveCount(0);
  await expect(panel.getByRole("region", { name: "Related control implementations" })).toHaveCount(0);
  expect(state.reads.slice(prior).some(path => path.includes("document-links") || path.includes("/capas?"))).toBe(false);
  expect(state.reads.some(path => path.includes("control-links"))).toBe(false);
  expect(state.writes).toEqual([]);
});

test("wide risk and opportunity register rejects responses outside the selected unit", async ({ page, browserName }, info) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ colorScheme: "dark" });
  const { panel, register, state, unitRecords } = await useSyntheticRiskRegister(page);
  await register.getByRole("button", { name: /RISK-02/ }).click();
  await expect(panel.getByRole("heading", { name: unitRecords[1].name })).toBeVisible();
  await expect(register).toBeVisible();
  await expect(panel.getByRole("button", { name: "Back to risk register" })).toHaveCount(0);
  await expect(panel.getByRole("group", { name: "Assessment scores" })).toContainText(/Residual score6\/25moderate/);
  await expect(panel.getByRole("region", { name: "Related document revisions" })).toContainText("No active links");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  const accessibility = await new AxeBuilder({ page }).include(".risk-workspace").withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
  expect(accessibility.violations).toEqual([]);
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ fullPage: true, path: info.outputPath("risk-desktop-dark.png") });
  if (browserName === "chromium") await expect(page).toHaveScreenshot("risk-desktop-dark.png", { fullPage: true });

  await page.setViewportSize({ width: 768, height: 1024 });
  await expect(panel.getByRole("button", { name: "Back to risk register" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  state.wrongRows = true;
  const refresh = panel.getByRole("button", { name: "Refresh risks", exact: true });
  await refresh.click();
  await expect(panel.getByRole("alert")).toContainText("did not match the selected unit");
  await expect(panel.getByText("Assembly calibration drift")).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "Edit assessment" })).toHaveCount(0);
  state.wrongRows = false;
  state.wrongAccess = true;
  const prior = state.reads.length;
  await refresh.click();
  await expect(panel.getByRole("alert")).toContainText("did not match the selected unit");
  await expect(register).toHaveCount(0);
  expect(state.reads.slice(prior).some(path => path.startsWith("/risks?"))).toBe(false);
  await panel.getByLabel("Organization scope").selectOption("");
  await expect(panel.getByText("Select an active organization unit.")).toBeVisible();
  await expect(panel).toHaveAttribute("aria-busy", "false");
  expect(state.writes).toEqual([]);
});

test("risk assessment keeps its draft when the save acknowledgment names a different unit", async ({ page }) => {
  const { panel, register, unitRecords } = await useSyntheticRiskRegister(page);
  const risk = unitRecords[0];
  const edits: unknown[] = [];
  await page.route(`**/api/identity/risks/${risk.id}`, route => {
    if (route.request().method() !== "PATCH") return route.fallback();
    edits.push(route.request().postDataJSON());
    return route.fulfill({ json: { ...record(3, unitB), id: risk.id } });
  });
  await register.getByRole("button", { name: /RISK-01/ }).click();
  await panel.getByRole("button", { name: "Edit assessment" }).click();
  const name = panel.getByRole("textbox", { name: "Name", exact: true });
  await name.fill("Investigate backup supplier readiness");
  await panel.getByRole("button", { name: "Save assessment" }).click();
  await expect(panel.getByRole("alert")).toContainText("could not be confirmed for this unit");
  await expect(panel.getByText("Saved. The change is recorded in the audit trail.")).toHaveCount(0);
  await expect(panel.getByText("Assembly calibration drift")).toHaveCount(0);
  await expect(name).toHaveValue("Investigate backup supplier readiness");
  expect(edits).toEqual([expect.objectContaining({ name: "Investigate backup supplier readiness", expected_version: risk.row_version })]);
});
