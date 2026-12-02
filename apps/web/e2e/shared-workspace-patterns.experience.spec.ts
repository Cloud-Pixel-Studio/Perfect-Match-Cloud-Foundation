import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Locator, type Page } from "@playwright/test";

test.use({ locale: "en-US", timezoneId: "UTC" });

const company = "10000000-0000-4000-8000-000000000001";
const user = "20000000-0000-4000-8000-000000000001";
const unitA = "30000000-0000-4000-8000-000000000001";
const unitB = "30000000-0000-4000-8000-000000000002";
const units = [
  { id: unitA, code: "UNIT-A", name: "Receiving", status: "active", unit_type: "site" },
  { id: unitB, code: "UNIT-B", name: "Assembly", status: "active", unit_type: "site" },
];

const process = {
  id: "40000000-0000-4000-8000-000000000001", unit_id: unitA, site_ids: [unitA, unitB],
  code: "PROC-01", name: "Receiving inspection", process_type: "core", department: "Incoming material",
  description: "Verify incoming materials against the approved specifications.", inputs: "Supplier inspection records",
  outputs: "Released stock", status: "active", row_version: 2, sequence: 10, parent_id: null, owner_user_id: user,
};
const otherProcess = { ...process, id: "40000000-0000-4000-8000-000000000002", unit_id: unitB, code: "PROC-02", name: "Assembly verification" };

const planningRecord = {
  id: "50000000-0000-4000-8000-000000000001", unit_id: unitA, tenant_id: company, code: "PLAN-01",
  name: "Annual quality program", state: "draft", row_version: 3, objective: "Verify planned assurance against operating risks.",
  created_at: "2026-11-10T12:00:00Z", updated_at: "2026-11-11T12:00:00Z", completed_at: null,
  cancelled_at: null, cancellation_reason: "",
};
const program = {
  ...planningRecord, description: "Annual risk-based audit schedule.", date_start: "2027-01-01", date_end: "2027-12-31", owner_user_id: user, approved_at: null,
};
const anotherProgram = { ...program, id: "50000000-0000-4000-8000-000000000002", unit_id: unitB, code: "PLAN-02", name: "Assembly assurance program" };
const audit = {
  ...planningRecord, id: "60000000-0000-4000-8000-000000000001", program_id: program.id, code: "AUD-01",
  name: "Supplier record audit", audit_type: "process", planned_start: "2027-05-10", planned_end: "2027-05-11",
  scope_summary: "Review receiving records.", conclusion: "", lead_auditor_user_id: user,
  independence_status: "pending", independence_notes: "", independence_reviewed_at: null,
};

async function fixture(page: Page, hash: string, role = "member") {
  const state = { wrongProcessUnit: false, wrongAuditAccess: false, writes: [] as string[], reads: [] as string[] };
  const caps = ["processes.read", "processes.manage", "audits.read", "audits.manage", "controls.read"];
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
    if (path === "/auth/me") return reply({ id: user, current_tenant_id: company, display_name: "Synthetic member" });
    if (path === `/training/${company}/courses` || path === `/training/${company}/sessions`) return reply({ items: [], has_more: false });
    if (path === "/auth/tenants") return reply([{ id: company, name: "Synthetic quality company", slug: "synthetic", role }]);
    if (path === "/qms-access/active-capabilities") return reply({ capabilities: caps });
    if (path === "/qms-access/effective") return reply({
      unit_id: state.wrongAuditAccess ? unitB : unit, capabilities: unit === unitA ? caps : ["processes.read", "audits.read"],
    });
    if (path === "/organization/units") return reply(units);
    if (path === "/organization/members") return reply([{ id: user, display_name: "Lucia Navarro" }]);
    if (path === "/processes/scopes") return reply(units.map(unit => ({ ...unit, can_manage: unit.id === unitA })));
    if (path === "/processes") {
      const rows = unit === unitB || state.wrongProcessUnit ? [otherProcess] : [process];
      const search = (url.searchParams.get("search") ?? "").toLowerCase();
      return reply(rows.filter(row => `${row.code} ${row.name}`.toLowerCase().includes(search)));
    }
    if (path === "/internal-audits/programs") {
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      const rows = unit === unitB ? [anotherProgram] : [program];
      return reply(rows.filter(row => `${row.code} ${row.name}`.toLowerCase().includes(q)));
    }
    if (path === `/internal-audits/programs/${program.id}`) return reply(program);
    if (path === "/internal-audits/audits") return reply(unit === unitA ? [audit] : []);
    if (/^\/internal-audits\/audits\/[^/]+\/(scopes|criteria|team-members|agenda|independence\/reviews)$/.test(path)) return reply([]);
    if (path === `/internal-audits/audits/${audit.id}/independence`) {
      const checks = ["scheduled", "scope", "criteria", "agenda", "lead", "program", "independence", "execution_authority", "competence", "execution_workflow"];
      return reply({
        audit_id: audit.id, unit_id: unitA, audit_version: audit.row_version, actor_user_id: user,
        review_version: 0, latest_review: null, review_current: false, can_review: false, can_withdraw: false,
        review_blockers: ["Complete the plan."], ready_for_execution: false,
        execution_authority: { status: "unverified", planned_auditors: null, authorized_auditors: null },
        checks: checks.map(code => ({ code, label: code, detail: "Synthetic audit plan", status: "unverified" })),
      });
    }
    if (path.startsWith("/training/")) return reply({ items: [], limit: 20, offset: 0 });
    if (["/controls", "/control-instances"].includes(path)) return reply([]);
    return route.fulfill({ status: 404, json: { detail: "Outside workspace fixture" } });
  });
  await page.goto(`/#${hash}`);
  return state;
}

async function verifyAccessibility(page: Page, selector: string) {
  const result = await new AxeBuilder({ page }).include(selector).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
  expect(result.violations).toEqual([]);
}

async function verifyWidth(panel: Locator) {
  expect(await panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  expect(await panel.page().evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
}

test("mobile process register focuses the detail and preserves editing within its unit", async ({ page, browserName }, info) => {
  await page.setViewportSize({ width: 375, height: 850 });
  await page.emulateMedia({ colorScheme: "light" });
  const state = await fixture(page, "process-title");
  const panel = page.getByRole("region", { name: "Process register", exact: true });
  const scope = panel.getByLabel("Organization scope");
  const register = panel.getByRole("complementary", { name: "Process register" });
  const row = register.getByRole("button", { name: /PROC-01/ });
  const heading = panel.getByRole("heading", { name: process.name, exact: true });
  await scope.selectOption(unitA);
  await expect(row).toBeVisible();
  await expect(heading).toBeHidden();
  await row.press("Enter");
  await expect(heading).toBeFocused();
  await expect(register).toBeHidden();
  await expect(panel.getByText("Lucia Navarro", { exact: true })).toBeVisible();
  await expect(panel.getByText("Receiving, Assembly", { exact: true })).toBeVisible();
  await expect(panel.getByText("Released stock", { exact: true })).toBeVisible();
  await verifyAccessibility(page, ".process-workspace");
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ fullPage: true, path: info.outputPath("process-record-mobile.png") });
  if (browserName === "chromium") await expect(page).toHaveScreenshot("process-record-mobile.png", { fullPage: true });

  await page.setViewportSize({ width: 320, height: 750 });
  await panel.getByRole("button", { name: "Edit process", exact: true }).click();
  const name = panel.getByRole("textbox", { name: "Name", exact: true });
  await name.fill("Unsaved receiving procedure");
  await verifyWidth(panel);
  await panel.getByRole("button", { name: "Back to process register" }).press("Enter");
  await expect(row).toBeFocused();
  await row.press("Enter");
  await expect(name).toHaveValue("Unsaved receiving procedure");
  await scope.selectOption(unitB);
  await expect(row).toHaveCount(0);
  await register.getByRole("button", { name: /PROC-02/ }).click();
  await expect(panel.getByRole("heading", { name: otherProcess.name, exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Edit process", exact: true })).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "Archive process", exact: true })).toHaveCount(0);
  expect(state.writes).toEqual([]);
});

test("process create remains explicit and rejects records returned from another unit", async ({ page }) => {
  const state = await fixture(page, "process-title");
  const panel = page.getByRole("region", { name: "Process register", exact: true });
  await panel.getByLabel("Organization scope").selectOption(unitA);
  const create = panel.getByRole("button", { name: "New process" });
  await expect(create).toBeVisible();
  await expect(panel.getByRole("form", { name: "Create process" })).toHaveCount(0);
  await create.click();
  const editor = panel.getByRole("form", { name: "Create process" });
  await expect(editor).toBeVisible();
  await editor.getByRole("button", { name: "Cancel editing" }).click();
  await expect(create).toBeFocused();
  state.wrongProcessUnit = true;
  await panel.getByRole("button", { name: "Refresh processes" }).click();
  await expect(panel.getByRole("alert")).toContainText("did not match the selected unit");
  await expect(panel.getByText(otherProcess.name)).toHaveCount(0);
  expect(state.writes).toEqual([]);
});

test("audit planning shares the two-pane layout and rejects mismatched unit permissions", async ({ page, browserName }, info) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ colorScheme: "dark" });
  const state = await fixture(page, "internal-audits-heading");
  const panel = page.getByRole("region", { name: "Internal audits", exact: true });
  const register = panel.getByRole("complementary", { name: "Programs register" });
  const row = register.getByRole("button", { name: /PLAN-01/ });
  const heading = panel.getByRole("heading", { name: program.name, exact: true });
  await row.click();
  await expect(register).toBeVisible();
  await expect(heading).toBeVisible();
  await expect(panel.getByText("Lucia Navarro", { exact: true })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await verifyAccessibility(page, ".ia-workspace");
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ fullPage: true, path: info.outputPath("audit-program-desktop-dark.png") });
  if (browserName === "chromium") await expect(page).toHaveScreenshot("audit-program-desktop-dark.png", { fullPage: true });

  await page.setViewportSize({ width: 768, height: 980 });
  await expect(register).toBeHidden();
  await verifyWidth(panel);
  await panel.getByRole("button", { name: "Back to audit register" }).press("Enter");
  await expect(row).toBeFocused();
  state.wrongAuditAccess = true;
  const prior = state.reads.length;
  await panel.getByRole("button", { name: "Refresh planning workspace" }).click();
  await expect(panel.getByRole("alert")).toContainText("could not be verified for this unit");
  await expect(register).toHaveCount(0);
  expect(state.reads.slice(prior).some(path => path.startsWith("/internal-audits/programs?"))).toBe(false);
  expect(state.writes).toEqual([]);
});

test("mobile audit planning preserves an edit and opens the schedule independently", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 850 });
  const state = await fixture(page, "internal-audits-heading");
  const panel = page.getByRole("region", { name: "Internal audits", exact: true });
  const register = panel.getByRole("complementary", { name: "Programs register" });
  const row = register.getByRole("button", { name: /PLAN-01/ });
  const heading = panel.getByRole("heading", { name: program.name, exact: true });
  await expect(heading).toBeHidden();
  await row.press("Enter");
  await expect(heading).toBeFocused();
  await panel.getByRole("button", { name: "Edit planning details" }).click();
  const form = panel.getByRole("form", { name: "Edit audit program" });
  const title = form.getByRole("textbox", { name: "Title" });
  await title.fill("Draft schedule update");
  await panel.getByRole("button", { name: "Back to audit register" }).press("Enter");
  await expect(row).toBeFocused();
  await row.press("Enter");
  await expect(title).toHaveValue("Draft schedule update");
  await form.getByRole("button", { name: "Cancel editing" }).click();
  await panel.getByRole("button", { name: "Back to audit register" }).click();
  await panel.getByRole("tab", { name: "Scheduled audits" }).click();
  await panel.getByRole("complementary", { name: "Scheduled audits register" }).getByRole("button", { name: /AUD-01/ }).click();
  await expect(panel.getByRole("heading", { name: audit.name, exact: true })).toBeFocused();
  await expect(panel.getByRole("tab", { name: "Scope & criteria" })).toBeVisible();
  await panel.getByLabel("Organization scope").selectOption(unitB);
  await expect(panel.getByRole("button", { name: /PLAN-02/ })).toBeVisible();
  await expect(panel.getByRole("button", { name: "New program" })).toHaveCount(0);
  expect(state.writes).toEqual([]);
});

test("shared headings keep the controls workspace readable and follow the active scope", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 850 });
  const state = await fixture(page, "controls-heading");
  const panel = page.getByRole("region", { name: "Controls & implementation", exact: true });
  const scope = panel.getByLabel("Organization scope");
  const processes = panel.getByRole("combobox", { name: "Process", exact: true });
  await scope.selectOption(unitA);
  await expect(processes.getByRole("option", { name: /Receiving inspection/ })).toHaveCount(1);
  await processes.selectOption(process.id);
  await expect(panel.getByText("No controls are assigned to Receiving inspection yet.")).toBeVisible();
  await expect(panel.getByRole("button", { name: "Save draft" })).toHaveCount(0);
  await verifyAccessibility(page, ".controls-panel");
  await verifyWidth(panel);
  await scope.selectOption(unitB);
  await expect(panel.getByText("Control access not assigned")).toBeVisible();
  await expect(panel.getByText("No controls are assigned to Receiving inspection yet.")).toHaveCount(0);
  expect(state.writes).toEqual([]);
});

test("company control and training share headings while course creation stays distinct from navigation", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 850 });
  await page.emulateMedia({ colorScheme: "dark" });
  const state = await fixture(page, "company-control-heading", "owner");
  const companyPanel = page.getByRole("region", { name: "Company control", exact: true });
  await expect(companyPanel.getByText("Company owner", { exact: true })).toBeVisible();
  await verifyAccessibility(page, '[aria-labelledby="company-control-heading"]');
  await companyPanel.getByRole("button", { name: /Employee training/ }).click();
  const training = page.getByRole("region", { name: "Employee training", exact: true });
  const navigation = training.getByRole("navigation", { name: "Training views" });
  const addCourse = training.getByRole("button", { name: "Add course", exact: true });
  await expect(addCourse).toBeVisible();
  await expect(navigation.getByRole("button", { name: "Add course" })).toHaveCount(0);
  await expect(navigation.getByRole("button", { name: "Course catalog" })).toHaveAttribute("aria-pressed", "true");
  await navigation.getByRole("button", { name: "Sessions" }).click();
  await expect(navigation.getByRole("button", { name: "Sessions" })).toHaveAttribute("aria-pressed", "true");
  await expect(addCourse).toHaveCount(0);
  await verifyAccessibility(page, '[aria-labelledby="training-heading"]');
  await verifyWidth(training);
  expect(state.writes).toEqual([]);
});

test("process editing saves the same scoped record and expected version", async ({ page }) => {
  const { writes } = await fixture(page, "process-title");
  const updated = { ...process, name: "Receiving inspection revised", row_version: 3 };
  const commands: unknown[] = [];
  await page.route("**/api/identity/processes**", route => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === "PATCH" && url.pathname.endsWith(`/processes/${process.id}`)) {
      commands.push(request.postDataJSON());
      return route.fulfill({ json: updated });
    }
    if (commands.length && url.pathname.endsWith("/processes") && url.searchParams.get("unit_id") === unitA) {
      return route.fulfill({ json: [updated] });
    }
    return route.fallback();
  });
  const panel = page.getByRole("region", { name: "Process register" });
  await panel.getByLabel("Organization scope").selectOption(unitA);
  await panel.getByRole("button", { name: /PROC-01/ }).click();
  await panel.getByRole("button", { name: "Edit process", exact: true }).click();
  await panel.getByRole("textbox", { name: "Name", exact: true }).fill(updated.name);
  await panel.getByRole("button", { name: "Save process" }).click();
  await expect(panel.getByRole("status")).toContainText("Process saved.");
  await expect(panel.getByRole("button", { name: /Receiving inspection revised/ })).toBeVisible();
  expect(commands).toEqual([{
    code: process.code, name: updated.name, process_type: process.process_type, department: process.department,
    description: process.description, inputs: process.inputs, outputs: process.outputs, owner_user_id: user,
    parent_id: null, sequence: process.sequence, site_ids: process.site_ids, expected_version: process.row_version,
  }]);
  expect(writes).toEqual([]);
});

test("the shared audit register keeps independent planning actions and confirms a versioned edit", async ({ page }) => {
  const { writes } = await fixture(page, "internal-audits-heading");
  const updated = { ...program, name: "Annual quality program revised", row_version: 4 };
  const commands: unknown[] = [];
  await page.route("**/api/identity/internal-audits/programs**", route => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === "PATCH" && url.pathname.endsWith(`/programs/${program.id}`)) {
      commands.push(request.postDataJSON());
      return route.fulfill({ json: updated });
    }
    if (commands.length && url.pathname.endsWith("/programs") && url.searchParams.get("unit_id") === unitA) {
      return route.fulfill({ json: [updated] });
    }
    return route.fallback();
  });
  const panel = page.getByRole("region", { name: "Internal audits", exact: true });
  await panel.getByRole("button", { name: "Edit planning details" }).click();
  const form = panel.getByRole("form", { name: "Edit audit program" });
  await form.getByRole("textbox", { name: "Title" }).fill(updated.name);
  await form.getByRole("button", { name: "Save planning details" }).click();
  await expect(panel.getByRole("heading", { name: updated.name, exact: true })).toBeVisible();
  await expect(panel.getByRole("status").filter({ hasText: "Saved PLAN-01." })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Approve program" })).toHaveCount(0);
  expect(commands).toEqual([{
    name: updated.name, objective: program.objective, date_start: program.date_start, date_end: program.date_end,
    description: program.description, owner_user_id: user, expected_version: program.row_version,
  }]);
  expect(writes).toEqual([]);
});
