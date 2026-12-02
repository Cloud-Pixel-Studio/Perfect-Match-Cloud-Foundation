import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

test.use({ locale: "en-US", timezoneId: "UTC" });

const tenant = "10000000-0000-4000-8000-000000000001";
const actor = "20000000-0000-4000-8000-000000000001";
const unit = "30000000-0000-4000-8000-000000000001";
const alternateUnit = "30000000-0000-4000-8000-000000000002";
const inspectionId = "40000000-0000-4000-8000-000000000001";
const deliveryId = "40000000-0000-4000-8000-000000000002";
const inspection = {
  tenant_id: tenant, unit_id: unit, requirement_id: inspectionId, row_version: 5, cycle: 2,
  status: "approved", title: "Incoming inspection and release", customer_name: "Northstar Components",
  offering: "Precision inspection service", source_type: "written", source_reference: "Order Q-248",
  requirements: { customer: "Confirm each lot against the retained acceptance report." },
  feasibility: "The current inspection fixtures and trained staff cover the revised lot size.",
  change_reason: "Customer increased the weekly lot size.", document_updates: "Inspection plan QP-18 revision 3.",
  review_note: "Revision 3 and the updated dispatch schedule were reviewed.", actor_name: "Maya Chen",
  created_at: "2026-11-29T10:00:00Z", approved_version: 5, approved_cycle: 2,
  distribution_recorded: false, can_decide: false, approval_ready: false,
};
const delivery = {
  ...inspection, requirement_id: deliveryId, title: "Delivery checklist update", customer_name: "Harbor Supply",
  status: "draft", row_version: 3, approved_version: 2, approved_cycle: 1, approval_ready: true,
};

async function fixture(page: Page, readOnly: boolean) {
  const state = { reads: [] as string[], writes: [] as string[], rejectScope: false, rejectHistory: false };
  const capabilities = ["customer_requirements.read", ...(readOnly ? [] : ["customer_requirements.manage", "design_development.read", "product_releases.read"])];
  await page.route("**/api/identity/**", route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace("/api/identity", "");
    const ok = (json: unknown, status = 200) => route.fulfill({ json, status, headers: { "X-Tenant-ID": tenant } });
    if (request.method() !== "GET") {
      state.writes.push(path);
      return ok({}, 405);
    }
    if (path === "/auth/me") return ok({ id: actor, display_name: "Sample quality specialist", current_tenant_id: tenant });
    if (path === "/auth/tenants") return ok([{ id: tenant, name: "Synthetic Quality Company", slug: "quality-demo", role: "member" }]);
    if (path === "/qms-access/active-capabilities") return ok({ capabilities });
    if (path === "/organization/units") return ok([
      { id: unit, tenant_id: tenant, code: "QA", name: "Inspection", unit_type: "site", status: "active" },
      { id: alternateUnit, tenant_id: tenant, code: "DIST", name: "Distribution", unit_type: "site", status: "active" },
    ]);
    if (!path.startsWith("/customer-requirements")) return ok({}, 404);
    const scope = url.searchParams.get("unit_id");
    state.reads.push(`${path}:${scope}`);
    if (scope === alternateUnit && state.rejectScope) return ok({}, 403);
    if (path === "/customer-requirements") return ok({
      items: scope === alternateUnit ? [inspection] : [inspection, delivery], has_more: false,
      can_manage: !readOnly, can_read_designs: !readOnly, can_read_releases: !readOnly,
    });
    if (path.endsWith("/versions")) return state.rejectHistory ? ok({}, 503) : ok({ items: [inspection], has_more: false });
    if (path.endsWith("/communications")) return ok({ items: [], has_more: false });
    if (path.endsWith("/designs") || path.endsWith("/releases")) {
      return ok({ items: [], has_more: false, can_manage: false, approved_version: 5, approved_source_communicated: false });
    }
    return ok({}, 404);
  });
  await page.goto("/#customer-requirements-heading");
  return state;
}

for (const viewport of [
  { name: "mobile-light", width: 375, height: 920, theme: "light" },
  { name: "desktop-dark", width: 1280, height: 940, theme: "dark" },
] as const) {
  test(`customer requests keep review and record actions scoped on ${viewport.name}`, async ({ page, browserName }, info) => {
    const mobile = viewport.width === 375;
    await page.setViewportSize(viewport);
    await page.emulateMedia({ colorScheme: viewport.theme });
    const state = await fixture(page, !mobile);
    const workspace = page.getByRole("region", { name: "Customer requirements", exact: true });
    const units = workspace.getByRole("combobox", { name: "Organizational unit" });
    const register = workspace.getByRole("complementary", { name: "Browse customer requirements" });
    const row = register.getByRole("button", { name: /Incoming inspection and release/ });
    const record = workspace.getByRole("region", { name: "Incoming inspection and release", exact: true });
    const title = record.getByRole("heading", { name: "Incoming inspection and release", exact: true });
    await units.selectOption(unit);
    await expect(row).toBeVisible();
    if (mobile) await expect(record).toBeHidden();
    await row.press("Enter");
    await expect(title).toBeFocused();
    await expect(record.getByText("Communication pending", { exact: true })).toBeVisible();
    await expect(record.getByText("Communication of approved version 5 is pending.")).toBeVisible();
    await expect(record.getByText("Version 5 · Maya Chen", { exact: true })).toBeVisible();
    const a11y = await new AxeBuilder({ page }).include(".customer-requirements-workspace")
      .withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
    expect(a11y.violations).toEqual([]);
    await page.evaluate(() => document.fonts.ready);
    const chrome = page.locator(".qms-app-topbar, .skip-link");
    const originalStyles = await chrome.evaluateAll(nodes => nodes.map(node => {
      const style = node.getAttribute("style");
      (node as HTMLElement).style.position = "static";
      if (node.classList.contains("skip-link")) (node as HTMLElement).style.display = "none";
      return style;
    }));
    const visual = await workspace.locator(".requirement-grid").screenshot({ animations: "disabled" }).finally(async () => {
      await chrome.evaluateAll((nodes, styles) => nodes.forEach((node, index) => {
        if (styles[index] === null) node.removeAttribute("style");
        else node.setAttribute("style", styles[index]);
      }), originalStyles);
    });
    await info.attach(`customer-request-${viewport.name}`, { body: visual, contentType: "image/png" });
    if (browserName === "chromium" && process.platform === "darwin") {
      expect(visual).toMatchSnapshot(`customer-request-${viewport.name}.png`, { maxDiffPixelRatio: 0.02 });
    }

    if (mobile) {
      await page.setViewportSize({ width: 320, height: 760 });
      state.rejectHistory = true;
      await record.getByRole("button", { name: "Version history", exact: true }).click();
      const history = workspace.getByRole("region", { name: "Requirement version history", exact: true });
      await expect(history.getByRole("alert")).toBeVisible();
      await record.getByRole("button", { name: "Propose change" }).click();
      const draft = record.getByRole("form", { name: "Requirement draft" });
      await draft.getByLabel("Request title").fill("Keep the original draft on return");
      state.rejectHistory = false;
      await history.getByRole("button", { name: "Retry history" }).click();
      await expect(history.getByText(/Version 5 · Approved · Maya Chen/)).toBeVisible();
      await expect(draft.getByLabel("Request title")).toHaveValue("Keep the original draft on return");
      await record.getByRole("button", { name: "Back to customer requests" }).press("Enter");
      await expect(row).toBeFocused();
      await expect(register.getByRole("button", { name: /Delivery checklist update/ })).toBeDisabled();
      await expect(register.getByRole("textbox", { name: "Filter this page" })).toBeDisabled();
      await expect(units).toBeDisabled();
      await row.press("Enter");
      await expect(draft.getByLabel("Request title")).toHaveValue("Keep the original draft on return");
      await draft.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(record.getByRole("button", { name: "Propose change" })).toBeFocused();
      await record.getByRole("button", { name: "Design and development", exact: true }).press("Enter");
      await expect(workspace.getByRole("heading", { name: "Design and development", exact: true })).toBeFocused();
      await expect.poll(() => state.reads).toContain(`/customer-requirements/${inspectionId}/designs:${unit}`);
      await record.getByRole("button", { name: "Delivery releases", exact: true }).press("Enter");
      await expect(workspace.getByRole("heading", { name: "Delivery releases", exact: true })).toBeFocused();
      await expect.poll(() => state.reads).toContain(`/customer-requirements/${inspectionId}/releases:${unit}`);
      await expect(record.getByRole("button", { name: "Review draft" })).toHaveCount(0);
    } else {
      await expect(register).toBeVisible();
      await expect(record.getByRole("button", { name: "Design and development", exact: true })).toHaveCount(0);
      await expect(record.getByRole("button", { name: "Delivery releases", exact: true })).toHaveCount(0);
      await expect(workspace.getByRole("button", { name: "New requirement" })).toHaveCount(0);
      await expect(record.getByRole("button", { name: "Propose change" })).toHaveCount(0);
      await page.setViewportSize({ width: 768, height: 940 });
      await expect(register).toBeHidden();
      await record.getByRole("button", { name: "Back to customer requests" }).press("Enter");
      await register.getByRole("textbox", { name: "Filter this page" }).fill("harbor");
      await register.getByRole("button", { name: "Search", exact: true }).click();
      await expect(register.getByText("1 of 2 requests on this page")).toBeVisible();
      await expect(row).toHaveCount(0);
      await register.getByRole("button", { name: /Delivery checklist update/ }).press("Enter");
      await expect(workspace.getByText("Version 2 remains the last approved decision.")).toBeVisible();
      expect(state.reads.some(path => /\/(designs|releases):/.test(path))).toBe(false);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    await units.selectOption(alternateUnit);
    await expect(workspace.getByText("Requests could not be verified", { exact: true })).toBeVisible();
    await expect(workspace.getByText("Northstar Components", { exact: true })).toHaveCount(0);
    await expect(workspace.getByRole("button", { name: "New requirement" })).toHaveCount(0);
    state.rejectScope = true;
    await workspace.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(workspace.getByText("Access required", { exact: true })).toBeVisible();
    expect(state.writes).toEqual([]);
  });
}
