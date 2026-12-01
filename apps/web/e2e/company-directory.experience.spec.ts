import { readFile } from "node:fs/promises";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Locator, type Page } from "@playwright/test";

test.use({ locale: "en-US", timezoneId: "UTC" });

const tenant = "10000000-0000-4000-8000-000000000001";
const anotherTenant = "10000000-0000-4000-8000-000000000002";
const owner = "20000000-0000-4000-8000-000000000001";
const member = "20000000-0000-4000-8000-000000000002";
const site = {
  id: "30000000-0000-4000-8000-000000000001", tenant_id: tenant, parent_id: null, unit_type: "site",
  code: "RECV", name: "Receiving site", status: "active", description: "Receiving and inventory operations.",
};
const department = {
  ...site, id: "30000000-0000-4000-8000-000000000002", parent_id: site.id, unit_type: "department",
  code: "QC", name: "Quality inspection", description: "Incoming inspection and release.",
};
const team = {
  ...department, id: "30000000-0000-4000-8000-000000000003", parent_id: department.id, unit_type: "team",
  code: "MEAS", name: "Measurement team", description: "Review measurement evidence before material release.",
};
const employee = {
  id: "40000000-0000-4000-8000-000000000001", tenant_id: tenant, unit_id: team.id,
  full_name: "Elena Cruz", job_title: "Quality specialist", status: "active", row_version: 2, has_portrait: true,
};
const otherEmployee = {
  ...employee, id: "40000000-0000-4000-8000-000000000002", unit_id: site.id,
  full_name: "Leo Alvarez", job_title: "Receiving technician", has_portrait: false,
};
const assignment = {
  id: "50000000-0000-4000-8000-000000000001", tenant_id: tenant, unit_id: team.id,
  user_id: member, user_display_name: "Elena Cruz", assignment_role: "lead", status: "active", is_primary: true,
};

async function fixture(page: Page, hash: string) {
  const state = {
    wrongUnits: false, wrongAssignments: false, reads: [] as string[], writes: [] as string[],
    units: [site, department, team], assignments: [assignment],
  };
  const portrait = await readFile(new URL("../public/brand/control-centers/portraits/elena-cruz.jpg", import.meta.url));
  await page.route("**/api/identity/**", route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace("/api/identity", "");
    const reply = (json: unknown, company = tenant) => route.fulfill({ json, headers: { "X-Tenant-ID": company } });
    if (request.method() !== "GET") {
      state.writes.push(`${request.method()} ${path}`);
      return route.abort("blockedbyclient");
    }
    state.reads.push(path + url.search);
    if (path === "/auth/me") return reply({ id: owner, current_tenant_id: tenant, display_name: "Lucia Navarro" });
    if (path === "/auth/tenants") return reply([{ id: tenant, name: "Synthetic quality company", slug: "synthetic", role: "owner" }]);
    if (path === "/qms-access/active-capabilities") return reply({ capabilities: [] });
    if (path === "/organization/units") return reply(state.units, state.wrongUnits ? anotherTenant : tenant);
    if (path === "/organization/members") return reply([
      { id: member, display_name: "Elena Cruz", role: "member" }, { id: owner, display_name: "Lucia Navarro", role: "owner" },
    ]);
    if (path === "/organization/assignments") {
      if (url.searchParams.get("unit_id") === team.id) {
        return reply(state.wrongAssignments ? [{ ...assignment, unit_id: site.id, user_display_name: "Wrong-unit synthetic member" }] : state.assignments);
      }
      return reply([]);
    }
    if (path === `/employees/${tenant}`) return reply({ items: [employee, otherEmployee], has_more: false });
    if (path === `/employees/${tenant}/${employee.id}/photo`) {
      return route.fulfill({ contentType: "image/jpeg", headers: { "Cache-Control": "private, no-store" }, body: portrait });
    }
    return route.fulfill({ status: 404, json: { detail: "Outside directory fixture" } });
  });
  await page.goto(`/#${hash}`);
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

test("mobile employee directory opens a private portrait and preserves the edit while returning to the list", async ({ page, browserName }, info) => {
  await page.setViewportSize({ width: 375, height: 850 });
  await page.emulateMedia({ colorScheme: "light" });
  const state = await fixture(page, "employees-heading");
  const panel = page.getByRole("region", { name: "Employee directory", exact: true });
  const register = panel.getByRole("complementary", { name: "Browse employees" });
  const row = register.getByRole("button", { name: /Elena Cruz/ });
  const heading = panel.getByRole("heading", { name: "Elena Cruz", exact: true });
  await expect(row).toBeVisible();
  await expect(heading).toBeHidden();
  await row.press("Enter");
  await expect(heading).toBeFocused();
  await expect(register).toBeHidden();
  const portrait = panel.getByRole("img", { name: "Portrait of Elena Cruz" });
  await expect(portrait).toBeVisible();
  await expect.poll(() => portrait.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await expect(panel.getByRole("region", { name: "Elena Cruz", exact: true }).getByText("Measurement team", { exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "View training" })).toBeVisible();
  await accessibility(page, ".employee-register");
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ fullPage: true, path: info.outputPath("employee-record-mobile.png") });
  if (browserName === "chromium") await expect(page).toHaveScreenshot("employee-record-mobile.png", { fullPage: true });

  await page.setViewportSize({ width: 320, height: 750 });
  await panel.getByRole("button", { name: "Edit profile" }).click();
  const draft = panel.getByRole("textbox", { name: "Job title" });
  await draft.fill("Draft training coordinator");
  await width(panel);
  await panel.getByRole("button", { name: "Back to employee directory" }).press("Enter");
  await expect(row).toBeFocused();
  await expect(register.getByRole("button", { name: /Leo Alvarez/ })).toBeDisabled();
  await row.press("Enter");
  await expect(draft).toHaveValue("Draft training coordinator");
  await panel.getByRole("form", { name: "Edit employee" }).getByRole("button", { name: "Cancel" }).click();
  await expect(heading).toBeFocused();
  expect(state.writes).toEqual([]);
});

test("organization shares a keyboard-expandable tree and a scoped details panel", async ({ page, browserName }, info) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ colorScheme: "dark" });
  const state = await fixture(page, "organization-workspace-heading");
  const panel = page.getByRole("region", { name: "Organization", exact: true });
  const register = panel.getByRole("complementary", { name: "Organization units" });
  const expand = register.getByRole("button", { name: "Expand Receiving site" });
  const row = register.getByRole("button", { name: /MEAS.*Measurement team/ });
  await expect(row).toBeHidden();
  await expand.press("Enter");
  await register.getByRole("button", { name: "Expand Quality inspection" }).press("Space");
  await row.click();
  const details = panel.getByRole("region", { name: "Measurement team", exact: true });
  await expect(register).toBeVisible();
  await expect(details.getByText("Receiving site / Quality inspection")).toBeVisible();
  await expect(details.getByText("Elena Cruz", { exact: true })).toBeVisible();
  expect(state.reads.filter(path => path.startsWith("/organization/assignments")).every(path => path.includes("unit_id="))).toBe(true);
  await accessibility(page, ".organization-workspace");
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ fullPage: true, path: info.outputPath("organization-structure-desktop-dark.png") });
  if (browserName === "chromium") await expect(page).toHaveScreenshot("organization-structure-desktop-dark.png", { fullPage: true });

  await page.setViewportSize({ width: 768, height: 950 });
  await expect(register).toBeHidden();
  await width(panel);
  await panel.getByRole("button", { name: "Back to organization units" }).press("Enter");
  await expect(row).toBeFocused();
  await register.getByRole("button", { name: "Collapse Receiving site" }).click();
  await panel.getByLabel("Find a unit").fill("measurement");
  await panel.getByRole("button", { name: "Search", exact: true }).click();
  await expect(row).toBeVisible();
  await row.press("Enter");
  await expect(details.getByRole("heading", { name: "Measurement team", exact: true })).toBeFocused();

  state.wrongAssignments = true;
  await panel.getByRole("button", { name: "Refresh organization" }).click();
  await expect(details.getByRole("alert")).toContainText("could not be verified for this unit");
  await expect(details.getByText("Wrong-unit synthetic member")).toHaveCount(0);
  await expect(details.getByText("Assign a member", { exact: true })).toHaveCount(0);
  state.wrongUnits = true;
  await panel.getByRole("button", { name: "Refresh organization" }).click();
  await expect(panel.getByRole("alert")).toContainText("Organization data could not be verified");
  await expect(details).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "Add site" })).toHaveCount(0);
  expect(state.writes).toEqual([]);
});

test("a new site is written only after submitting its name and code", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 850 });
  const state = await fixture(page, "organization-workspace-heading");
  const requests: unknown[] = [];
  const newSite = { ...site, id: "30000000-0000-4000-8000-000000000004", code: "WEST", name: "West receiving site" };
  await page.route("**/api/identity/organization/units", route => {
    if (route.request().method() !== "POST") return route.fallback();
    requests.push(route.request().postDataJSON());
    state.units.push(newSite);
    return route.fulfill({ json: newSite, status: 201 });
  });
  const panel = page.getByRole("region", { name: "Organization", exact: true });
  await panel.getByRole("button", { name: "Add site" }).click();
  await expect(panel.getByRole("heading", { name: "New site", exact: true })).toBeFocused();
  expect(requests).toEqual([]);
  const form = panel.getByRole("form", { name: "New site", exact: true });
  await form.getByLabel("Name").fill(newSite.name);
  await form.getByLabel("Code").fill(newSite.code);
  await form.getByRole("button", { name: "Create site" }).click();
  await expect(panel.getByRole("heading", { name: newSite.name, exact: true })).toBeVisible();
  await expect(panel.getByRole("status").filter({ hasText: "Site added." })).toBeVisible();
  expect(requests).toEqual([{ name: newSite.name, code: newSite.code, unit_type: "site" }]);

  let archived = false;
  await page.route(`**/api/identity/organization/units/${newSite.id}/archive`, route => {
    if (route.request().method() !== "POST") return route.fallback();
    const row = { ...newSite, status: "archived" };
    state.units = state.units.map(unit => unit.id === newSite.id ? row : unit);
    archived = true;
    return route.fulfill({ json: row });
  });
  await panel.getByText("Move or archive unit", { exact: true }).click();
  await panel.getByRole("button", { name: "Archive unit", exact: true }).click();
  const updated = panel.getByRole("region", { name: newSite.name, exact: true });
  await expect(updated.getByText("archived", { exact: true })).toBeVisible();
  await expect(updated.getByRole("button", { name: "Edit unit" })).toHaveCount(0);
  expect(archived).toBe(true);
  expect(state.writes).toEqual([]);
});

test("organization keeps edit, move and assignment actions on the selected unit", async ({ page }) => {
  const state = await fixture(page, "organization-workspace-heading");
  const requests: unknown[] = [];
  const nextName = "Measurement technicians";
  await page.route("**/api/identity/organization/**", route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === "GET") return route.fallback();
    if (request.method() === "PATCH" && path.endsWith(`/units/${team.id}`)) {
      requests.push(request.postDataJSON());
      const updated = { ...team, name: nextName };
      state.units = state.units.map(row => row.id === team.id ? updated : row);
      return route.fulfill({ json: updated });
    }
    if (request.method() === "POST" && path.endsWith("/assignments")) {
      requests.push(request.postDataJSON());
      const assigned = {
        ...assignment, id: "50000000-0000-4000-8000-000000000002", user_id: owner,
        user_display_name: "Lucia Navarro", assignment_role: "member", is_primary: false,
      };
      state.assignments.push(assigned);
      return route.fulfill({ json: assigned, status: 201 });
    }
    if (request.method() === "POST" && path.endsWith(`/units/${team.id}/move`)) {
      requests.push(request.postDataJSON());
      const updated = { ...team, name: nextName, parent_id: site.id };
      state.units = state.units.map(row => row.id === team.id ? updated : row);
      return route.fulfill({ json: updated });
    }
    return route.fallback();
  });
  const panel = page.getByRole("region", { name: "Organization", exact: true });
  await panel.getByLabel("Find a unit").fill("MEAS");
  await panel.getByRole("button", { name: "Search", exact: true }).click();
  await panel.getByRole("button", { name: /MEAS.*Measurement team/ }).click();
  await panel.getByRole("button", { name: "Edit unit" }).click();
  const edit = panel.getByRole("form", { name: "Edit unit", exact: true });
  await edit.getByLabel("Name").fill(nextName);
  await edit.getByRole("button", { name: "Save unit" }).click();
  const details = panel.getByRole("region", { name: nextName, exact: true });
  await expect(details).toBeVisible();
  await details.getByText("Assign a member", { exact: true }).click();
  const assign = details.getByRole("form", { name: "Assign a member", exact: true });
  await assign.getByRole("combobox", { name: /^Member\b/ }).selectOption(owner);
  await assign.getByRole("button", { name: "Assign member" }).click();
  await expect(details.getByText("Lucia Navarro", { exact: true })).toBeVisible();
  await details.getByText("Move or archive unit", { exact: true }).click();
  await expect(details.getByRole("button", { name: "Archive unit", exact: true })).toBeDisabled();
  const move = details.getByRole("form", { name: "Move unit", exact: true });
  await move.getByLabel("Parent unit").selectOption(site.id);
  await move.getByRole("button", { name: "Move unit" }).click();
  await expect(details.getByText("Receiving site", { exact: true })).toBeVisible();
  expect(requests).toEqual([
    { name: nextName, code: team.code },
    { user_id: owner, unit_id: team.id, assignment_role: "member", is_primary: false },
    { parent_id: site.id },
  ]);
  expect(state.writes).toEqual([]);
});
