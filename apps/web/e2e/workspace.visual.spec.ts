import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

import { authenticateWithKeycloak } from "./support/auth";

const password = process.env.KEYCLOAK_USER_A_PASSWORD;
const companyA = "10000000-0000-4000-8000-000000000001";
const companyB = "10000000-0000-4000-8000-000000000002";
const actor = "20000000-0000-4000-8000-000000000001";

test.use({ locale: "en-US", timezoneId: "UTC" });

const visualActions = {
  scope: "mine",
  generated_at: "2026-11-10T12:00:00Z",
  summary: { total: 2, overdue: 1, due_soon: 0, unassigned: 0, by_source: { capa: 2 } },
  items: [
    {
      id: "10000000-0000-4000-8000-000000000011",
      source: "capa",
      source_id: "10000000-0000-4000-8000-000000000021",
      unit_id: "10000000-0000-4000-8000-000000000031",
      title: "Assign receiving inspection owner",
      context: "DEMO-CAPA-002 · Receiving control follow-up",
      state: "open",
      urgency: "overdue",
      due_date: "2026-11-06",
      overdue: true,
      assigned_to_user_id: "10000000-0000-4000-8000-000000000041",
      assignee_name: "Quality specialist",
      target_workspace: "capa",
      target_record_id: "10000000-0000-4000-8000-000000000021",
      target_subrecord_id: null,
      target_process_id: "10000000-0000-4000-8000-000000000051",
      updated_at: "2026-11-10T12:00:00Z",
    },
    {
      id: "10000000-0000-4000-8000-000000000012",
      source: "capa",
      source_id: "10000000-0000-4000-8000-000000000022",
      unit_id: "10000000-0000-4000-8000-000000000031",
      title: "Update receiving inspection checklist",
      context: "DEMO-CAPA-001 · Supplier documentation validation",
      state: "open",
      urgency: "normal",
      due_date: "2026-11-22",
      overdue: false,
      assigned_to_user_id: "10000000-0000-4000-8000-000000000041",
      assignee_name: "Quality specialist",
      target_workspace: "capa",
      target_record_id: "10000000-0000-4000-8000-000000000022",
      target_subrecord_id: null,
      target_process_id: "10000000-0000-4000-8000-000000000051",
      updated_at: "2026-11-10T12:00:00Z",
    },
  ],
};

async function mockOverview(page: Page, startingCompany = companyA) {
  let company = startingCompany;
  await page.route("**/api/identity/**", async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace("/api/identity", "");
    if (path === "/auth/me") return route.fulfill({ json: {
      id: actor, display_name: "Taylor Rivera", email: null, current_tenant_id: company,
    } });
    if (path === "/auth/tenants") return route.fulfill({ json: [
      { id: companyA, name: "Perfect Match Industries · DEMO", slug: "demo-industries", role: "member" },
      { id: companyB, name: "Cloud Pixel Manufacturing · DEMO", slug: "demo-manufacturing", role: "owner" },
    ] });
    if (path === "/auth/tenant" && request.method() === "POST") {
      company = request.postDataJSON().tenant_id;
      return route.fulfill({ json: {} });
    }
    if (path === "/qms-access/active-capabilities") return route.fulfill({ json: {
      capabilities: company === companyA
        ? ["documents.read", "capa.read", "customer_requirements.read"]
        : ["controls.read", "projects.read", "audits.read", "capa.read"],
    } });
    if (path === "/action-center") return route.fulfill({ json: company === companyA ? visualActions : {
      ...visualActions,
      summary: { total: 1, overdue: 0, due_soon: 1, unassigned: 0, by_source: { capa: 1 } },
      items: [{ ...visualActions.items[1], title: "Review supplier qualification", context: "DEMO · Supplier review", urgency: "due_soon", due_date: "2026-11-15" }],
    } });
    if (path === "/organization/units") return route.fulfill({ json: [] });
    return route.fulfill({ status: 404, json: {} });
  });
}

async function authenticate(page: Page) {
  await authenticateWithKeycloak(page, {
    username: "pmc-user-a",
    password: String(password),
  });
  const organization = page.getByRole("combobox", { name: "Current organization" });
  if (await organization.isVisible()) {
    const values = await organization.locator("option:not([disabled])").evaluateAll((options) =>
      options.map((option) => (option as HTMLOptionElement).value).filter(Boolean),
    );
    if (values[0]) {
      await organization.selectOption(values[0]);
      await page.waitForLoadState("networkidle");
    }
  }
  await expect(page.getByRole("heading", { name: "Quality overview" })).toBeVisible();
}

for (const viewport of [
  { name: "mobile", width: 375, height: 812, theme: "light", company: companyA },
  { name: "desktop", width: 1280, height: 900, theme: "dark", company: companyB },
] as const) {
  test(`authenticated workspace ${viewport.name}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ colorScheme: viewport.theme });
    await mockOverview(page, viewport.company);
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Quality overview" })).toBeVisible();
    await expect(page.getByRole("region", { name: "My priorities" }).getByLabel("Action summary")).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-theme", viewport.theme);
    await page.evaluate(() => document.fonts.ready);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(1);
    const accessibility = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
      .analyze();
    expect(accessibility.violations).toEqual([]);
    await expect(page).toHaveScreenshot(`workspace-${viewport.name}.png`, {
      fullPage: true,
    });
  });
}

test("the module directory filters available work and resets on company change", async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 1024 });
  await mockOverview(page);
  await page.goto("/");
  const directory = page.getByRole("region", { name: "Module directory" });
  const search = directory.getByRole("searchbox", { name: "Search available modules" });
  await expect(directory.getByRole("region", { name: "My work" }).getByRole("link", { name: /My QMS permissions/ })).toBeVisible();
  await expect(directory.getByRole("region", { name: "Administration" })).toHaveCount(0);

  await page.getByRole("button", { name: "Find a module" }).click();
  await expect(search).toBeFocused();
  await search.fill("employee");
  await expect(directory.getByRole("status")).toHaveText("0 modules found");
  await expect(directory.getByText("No modules match your search.")).toBeVisible();
  await directory.getByRole("button", { name: "Clear search" }).click();
  await expect(search).toHaveValue("");
  await expect(search).toBeFocused();

  await search.fill("customer communications");
  await expect(directory.getByRole("status")).toHaveText("1 module found");
  await directory.getByRole("link", { name: /Customer requirements/ }).press("Enter");
  await expect(page).toHaveURL(/#customer-requirements-heading$/);

  await page.goto("/#overview-heading");
  await directory.getByRole("searchbox").fill("documents");
  await page.getByRole("combobox", { name: "Current organization" }).selectOption(companyB);
  await expect(search).toHaveValue("");
  await expect(page.getByText("Review supplier qualification", { exact: true })).toBeVisible();
  await expect(page.getByText("Assign receiving inspection owner", { exact: true })).toHaveCount(0);
  const administration = directory.getByRole("region", { name: "Administration" });
  await expect(administration.getByRole("link", { name: /Employee directory/ })).toBeVisible();
  await expect(directory.getByRole("link", { name: /Customer requirements/ })).toHaveCount(0);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
  const accessibility = await new AxeBuilder({ page }).include('[aria-labelledby="overview-heading"]')
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(accessibility.violations).toEqual([]);
});

test("action center opens the exact authorized record", async ({ page }) => {
  test.skip(!password, "Local development credential was not provided");
  await page.setViewportSize({ width: 1280, height: 900 });
  await authenticate(page);
  const action = page.locator(".action-item").first();
  await expect(action).toBeVisible();
  await action.getByRole("button", { name: /^Open / }).click();
  await expect(page).toHaveURL(/pm_record=[0-9a-f-]+/i);
  await expect(page.locator(".action-target-record").first()).toBeVisible();
  const accessibility = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(accessibility.violations).toEqual([]);
});

test("an unavailable deep link returns to the authorized overview", async ({ page }) => {
  test.skip(!password, "Local development credential was not provided");
  await authenticate(page);
  await page.goto("/?pm_record=10000000-0000-4000-8000-000000000001&pm_source=capa#audit-heading", { waitUntil: "networkidle" });
  await expect(page).toHaveURL(/\/#overview-heading$/);
  await expect(page.getByRole("heading", { name: "Quality overview" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Audit trail" })).toHaveCount(0);
});
