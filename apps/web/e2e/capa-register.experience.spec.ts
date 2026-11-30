import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

test.use({ locale: "en-US", timezoneId: "UTC" });

const company = "10000000-0000-4000-8000-000000000001";
const reviewer = "20000000-0000-4000-8000-000000000001";
const unitA = "30000000-0000-4000-8000-000000000001";
const unitB = "30000000-0000-4000-8000-000000000002";
const process = "40000000-0000-4000-8000-000000000001";
const origin = "50000000-0000-4000-8000-000000000001";
const reviewCase = "60000000-0000-4000-8000-000000000002";
const directAction = "70000000-0000-4000-8000-000000000002";

function record(index: number, unit: string) {
  const underReview = index === 2;
  return {
    id: `60000000-0000-4000-8000-00000000000${index}`, unit_id: unit, process_id: process,
    code: `CAPA-0${index}`, name: underReview ? "Correct receiving inspection checks" : index === 1 ? "Review packing records" : "Confirm assembly controls",
    source_type: underReview ? "ncr" : "other", source_ncr_id: underReview ? origin : null, source_risk_id: null,
    source_code: underReview ? "NCR-021" : "", source_reference: "", source_state: underReview ? "open" : "",
    problem_statement: "The synthetic case records a deviation observed during inspection.", owner_user_id: null,
    target_date: "2026-12-08", root_cause_method: "5why", state: underReview ? "effectiveness_review" : "draft",
    row_version: 3, analysis_data: {}, analysis_summary: "Earlier review found gaps in the receiving checklist.",
    verified_root_cause: "The checklist did not require a second measurement.",
    plan_summary: "Require a second measurement and verify its results on samples.", planned_at: "2026-11-26T10:00:00Z",
    closed_at: null, closure_notes: "", cancelled_at: null, cancellation_reason: "",
  };
}

function action(id: string, title: string) {
  return { id, capa_id: reviewCase, title, description: "Synthetic evidence for the action plan.", owner_user_id: reviewer,
    due_date: "2026-12-01", state: "verified", row_version: 2, verified_at: "2026-11-28T10:00:00Z", verification_notes: "Checklist sample verified." };
}

async function useSyntheticCAPA(page: Page, deep = false) {
  const state = { wrongRows: false, wrongAccess: false, writes: [] as string[], reads: [] as string[] };
  const authorCaps = ["capa.read", "capa.review", "ncr.read"];
  const selected = record(2, unitA);
  const firstAction = action("70000000-0000-4000-8000-000000000001", "Update the receiving checklist");
  const secondAction = action(directAction, "Verify the second measurement");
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
    if (path === "/auth/me") return reply({ id: reviewer, current_tenant_id: company, display_name: "Synthetic reviewer" });
    if (path === "/auth/tenants") return reply([{ id: company, name: "Synthetic operations company", slug: "synthetic", role: "member" }]);
    if (path === "/qms-access/active-capabilities") return reply({ capabilities: authorCaps });
    if (path === "/qms-access/effective") return reply({ unit_id: state.wrongAccess ? unitB : unit, capabilities: unit === unitA ? authorCaps : ["capa.read"] });
    if (path === "/organization/units") return reply([
      { id: unitA, code: "DEMO-IN", name: "Receiving", status: "active" },
      { id: unitB, code: "DEMO-AS", name: "Assembly", status: "active" },
    ]);
    if (path === "/capas") {
      const list = unit === unitB || state.wrongRows ? [record(3, unitB)] : [record(1, unitA), ...(deep ? [] : [selected])];
      const query = (url.searchParams.get("q") ?? "").toLowerCase();
      return reply(list.filter(row => `${row.code} ${row.name}`.toLowerCase().includes(query)));
    }
    if (path === `/capas/${reviewCase}`) return reply(selected);
    if (path === `/capas/${reviewCase}/actions`) return reply([firstAction]);
    if (path === `/capas/${reviewCase}/actions/${directAction}`) return reply(secondAction);
    if (path === `/capas/${reviewCase}/effectiveness-reviews`) return reply([{
      id: "80000000-0000-4000-8000-000000000001", capa_id: reviewCase, cycle_number: 1, decision: "ineffective",
      notes: "The initial sample still missed the second measurement.", reviewer_user_id: reviewer, reviewed_at: "2026-11-27T10:00:00Z",
      active_action_count: 1, verified_action_count: 1, cancelled_action_count: 0,
    }]);
    if (/^\/capas\/[^/]+\/(actions|effectiveness-reviews)$/.test(path)) return reply([]);
    if (path.startsWith(`/nonconformities/${origin}/`)) return reply([]);
    return route.fulfill({ status: 404, json: { detail: "Outside synthetic CAPA fixture" } });
  });
  const query = deep ? `?pm_source=capa&pm_record=${reviewCase}&pm_unit=${unitA}&pm_subrecord=${directAction}` : "";
  await page.goto(`/${query}#capa-heading`);
  const panel = page.getByRole("region", { name: "Corrective actions", exact: true });
  const register = panel.getByRole("complementary", { name: "Corrective action register" });
  const details = panel.getByRole("heading", { name: "Correct receiving inspection checks", exact: true });
  return { panel, register, details, state };
}

test("mobile corrective action prioritizes its stage and preserves assessment notes", async ({ page, browserName }, info) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.emulateMedia({ colorScheme: "light" });
  const { panel, register, details, state } = await useSyntheticCAPA(page);
  const row = register.getByRole("button", { name: /CAPA-02/ });
  const plan = panel.getByRole("region", { name: "Action plan register" });
  const review = panel.getByRole("region", { name: "Effectiveness review" });
  await expect(row).toBeVisible();
  await expect(details).toHaveCount(0);
  await row.press("Enter");
  await expect(details).toBeFocused();
  await expect(register).toBeHidden();
  await expect(panel.getByText("Actions are locked while effectiveness is assessed.")).toBeVisible();
  await panel.getByRole("button", { name: "Action plan", exact: true }).click();
  await expect(plan).toBeFocused();
  await expect(plan.getByText("Update the receiving checklist")).toBeVisible();
  await panel.getByRole("button", { name: "Effectiveness", exact: true }).click();
  await expect(review).toBeFocused();
  await expect(review.getByText("Cycle 1", { exact: true })).toBeVisible();
  await expect(review.getByRole("combobox", { name: "Decision" })).toHaveValue("");
  await expect(panel.getByRole("region", { name: "CAPA source traceability" })).toContainText("The source has no active");
  const accessibility = await new AxeBuilder({ page }).include(".capa-workspace").withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
  expect(accessibility.violations).toEqual([]);
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ fullPage: true, path: info.outputPath("capa-detail-mobile.png") });
  if (browserName === "chromium") await expect(page).toHaveScreenshot("capa-detail-mobile.png", { fullPage: true });

  await page.setViewportSize({ width: 320, height: 700 });
  await review.getByRole("combobox", { name: "Decision" }).selectOption("ineffective");
  await review.getByRole("textbox", { name: "Assessment notes" }).fill("Keep the assessment draft for this case.");
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  await panel.getByRole("button", { name: "Back to corrective action register" }).press("Enter");
  await expect(row).toBeFocused();
  await row.press("Enter");
  await expect(review.getByRole("textbox", { name: "Assessment notes" })).toHaveValue("Keep the assessment draft for this case.");
  await expect(review.getByRole("combobox", { name: "Decision" })).toHaveValue("ineffective");
  await panel.getByRole("combobox", { name: "Organization scope" }).selectOption(unitB);
  await expect(register.getByRole("button", { name: /CAPA-03/ })).toBeVisible();
  await expect(row).toHaveCount(0);
  await expect(review.getByRole("button", { name: "Record effectiveness" })).toHaveCount(0);
  expect(state.writes).toEqual([]);
});

test("mobile deep link opens the exact action and never reuses it in a different unit", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const { panel, register, state } = await useSyntheticCAPA(page, true);
  const selectedAction = panel.locator(`#capa-action-${directAction}`);
  await expect(selectedAction).toBeFocused();
  await expect(selectedAction).toContainText("Verify the second measurement");
  expect(state.reads).toContain(`/capas/${reviewCase}`);
  expect(state.reads).toContain(`/capas/${reviewCase}/actions/${directAction}`);
  await panel.getByRole("button", { name: "Back to corrective action register" }).click();
  await expect(register.getByRole("button", { name: /CAPA-02/ })).toBeFocused();
  const prior = state.reads.length;
  await panel.getByRole("combobox", { name: "Organization scope" }).selectOption(unitB);
  await expect(register.getByRole("button", { name: /CAPA-03/ })).toBeVisible();
  expect(state.reads.slice(prior).some(path => path.includes(reviewCase))).toBe(false);
  await expect(selectedAction).toHaveCount(0);
  expect(state.writes).toEqual([]);
});

test("wide corrective action shows both panes and fails closed on a mismatched unit", async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ colorScheme: "dark" });
  const { panel, register, details, state } = await useSyntheticCAPA(page);
  await register.getByRole("button", { name: /CAPA-02/ }).click();
  await expect(details).toBeVisible();
  await expect(register).toBeVisible();
  await expect(panel.getByRole("button", { name: "Back to corrective action register" })).toHaveCount(0);
  await expect(panel.getByText("Cycle 1", { exact: true })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  const accessibility = await new AxeBuilder({ page }).include(".capa-workspace").withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
  expect(accessibility.violations).toEqual([]);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ fullPage: true, path: info.outputPath("capa-desktop-dark.png") });

  await page.setViewportSize({ width: 768, height: 1024 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  state.wrongRows = true;
  const refresh = panel.getByRole("button", { name: "Refresh", exact: true });
  await refresh.click();
  await expect(panel.getByRole("alert")).toContainText("did not match the selected record or unit");
  await expect(panel.getByText("Confirm assembly controls")).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "Record effectiveness" })).toHaveCount(0);
  state.wrongRows = false;
  state.wrongAccess = true;
  const prior = state.reads.length;
  await refresh.click();
  await expect(panel.getByRole("alert")).toContainText("did not match the selected record or unit");
  await expect(register).toHaveCount(0);
  expect(state.reads.slice(prior).some(path => path.startsWith("/capas?"))).toBe(false);
});
