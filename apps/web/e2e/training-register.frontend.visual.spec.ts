import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type TestInfo } from "@playwright/test";

test.use({ locale: "en-US", timezoneId: "UTC" });

const tenant = "10000000-0000-4000-8000-000000000001";
const actor = "20000000-0000-4000-8000-000000000001";
const person = "30000000-0000-4000-8000-000000000001";
const course = { id: "40000000-0000-4000-8000-000000000001", tenant_id: tenant, code: "QA-07",
  title: "Incoming inspection", description: "Assess samples and retain the evidence for each accepted lot.", status: "active", row_version: 2 };
const otherCourse = { ...course, id: "40000000-0000-4000-8000-000000000002", code: "QA-12", title: "Release documentation" };
const session = { id: "50000000-0000-4000-8000-000000000001", tenant_id: tenant, course_id: course.id, course_code: course.code,
  course_title: course.title, starts_at: "2030-01-15T14:00:00Z", ends_at: "2030-01-15T15:30:00Z", location: "North laboratory",
  status: "scheduled", row_version: 1 };
const otherSession = { ...session, id: "50000000-0000-4000-8000-000000000002", course_id: otherCourse.id,
  course_code: otherCourse.code, course_title: otherCourse.title };
const assignment = { id: "60000000-0000-4000-8000-000000000001", tenant_id: tenant, employee_id: person,
  employee_name: "Jordan Rivera", course_code: course.code, course_title: course.title, status: "assigned",
  assigned_on: "2026-11-02", due_on: "2026-11-30", completed_on: null, row_version: 1 };
const otherAssignment = { ...assignment, id: "60000000-0000-4000-8000-000000000002",
  course_title: otherCourse.title, course_code: otherCourse.code, employee_name: "Sam Lee", due_on: null };

async function fixture(page: Page) {
  const state = { reads: [] as string[], writes: [] as string[], wrongAssignment: false, deniedCourses: false };
  await page.route("**/api/identity/**", route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace("/api/identity", "");
    const ok = (json: unknown, status = 200) => route.fulfill({ json, status, headers: { "X-Tenant-ID": tenant } });
    const rows = (items: unknown[]) => ok({ items, has_more: false });
    if (request.method() !== "GET") { state.writes.push(path); return ok({}, 405); }
    if (path === "/auth/me") return ok({ id: actor, display_name: "Synthetic learning administrator", current_tenant_id: tenant });
    if (path === "/auth/tenants") return ok([{ id: tenant, name: "Synthetic Quality Company", slug: "quality-demo", role: "owner" }]);
    if (path === "/qms-access/active-capabilities") return ok({ capabilities: [] });
    if (!path.startsWith(`/training/${tenant}`)) return ok({}, 404);
    state.reads.push(path + url.search);
    if (path.endsWith("/courses")) return state.deniedCourses ? ok({}, 403) : rows([course, otherCourse]);
    if (path.endsWith("/sessions")) return rows([session, otherSession]);
    if (path.endsWith("/attendance")) return ok({ items: [{ id: "70000000-0000-4000-8000-000000000001",
      tenant_id: tenant, employee_name: "Jordan Rivera", status: "pending", row_version: 1 }], has_more: false, pending_count: 1, total: 1 });
    if (path.endsWith("/assignments")) return rows(url.searchParams.has("assignment_id")
      ? [state.wrongAssignment ? otherAssignment : assignment] : [assignment, otherAssignment]);
    if (path.endsWith("/follow-up")) return rows([{ ...assignment, assignment_id: assignment.id, target_date: assignment.due_on, status: "overdue" }]);
    return rows([]);
  });
  await page.goto("/#training-heading");
  return state;
}

async function capture(page: Page, name: string, browser: string, info: TestInfo) {
  const axe = await new AxeBuilder({ page }).include(".training-workspace").withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
  expect(axe.violations).toEqual([]);
  await page.evaluate(() => document.fonts.ready);
  await page.mouse.move(0, 0);
  const chrome = page.locator(".qms-app-topbar, .skip-link");
  const saved = await chrome.evaluateAll(nodes => nodes.map(node => {
    const style = node.getAttribute("style");
    (node as HTMLElement).style.position = "static";
    if (node.classList.contains("skip-link")) (node as HTMLElement).style.display = "none";
    return style;
  }));
  const buffer = await page.locator(".training-grid").screenshot({ animations: "disabled" }).finally(async () => {
    await chrome.evaluateAll((nodes, values) => nodes.forEach((node, index) => {
      if (values[index] === null) node.removeAttribute("style");
      else node.setAttribute("style", values[index]);
    }), saved);
  });
  await info.attach(name, { body: buffer, contentType: "image/png" });
  if (browser === "chromium" && process.platform === "darwin") expect(buffer).toMatchSnapshot(`${name}.png`, { maxDiffPixelRatio: 0.02 });
}

test("training on mobile preserves the course draft and opens the exact overdue assignment", async ({ page, browserName }, info) => {
  await page.setViewportSize({ width: 375, height: 830 });
  await page.emulateMedia({ colorScheme: "light" });
  const state = await fixture(page);
  const training = page.getByRole("region", { name: "Employee training", exact: true });
  const catalog = training.getByRole("complementary", { name: "Browse courses" });
  const row = catalog.getByRole("button", { name: /Incoming inspection/ });
  const detail = training.getByRole("region", { name: "Incoming inspection", exact: true });
  await expect(detail).toBeHidden();
  await row.press("Enter");
  await expect(detail.getByRole("heading", { name: course.title })).toBeFocused();
  await detail.getByRole("button", { name: "Edit course" }).click();
  const draft = detail.getByRole("form", { name: "Edit course" });
  await draft.getByLabel("Course title").fill("Draft title held for review");
  await detail.getByRole("button", { name: "Back to courses" }).press("Enter");
  await expect(row).toBeFocused();
  await expect(catalog.getByRole("button", { name: /Release documentation/ })).toBeDisabled();
  await expect(training.getByRole("button", { name: "Sessions", exact: true })).toBeDisabled();
  await expect(page.getByRole("combobox", { name: "Current organization" })).toBeDisabled();
  await page.evaluate(() => { window.location.hash = "my-profile-heading"; });
  await expect(page).toHaveURL(/#training-heading$/);
  await row.press("Enter");
  await expect(draft.getByLabel("Course title")).toHaveValue("Draft title held for review");
  await draft.getByRole("button", { name: "Cancel", exact: true }).click();

  await training.getByRole("button", { name: "Follow-up", exact: true }).click();
  const followUp = training.getByRole("region", { name: "Training follow-up" });
  await expect(followUp.getByText("Overdue", { exact: true })).toBeVisible();
  state.wrongAssignment = true;
  await followUp.getByRole("button", { name: /Open assignment for Jordan Rivera/ }).click();
  await expect(training.getByText("Assignments could not be verified", { exact: true })).toBeVisible();
  await expect(training.getByText("Sam Lee", { exact: true })).toHaveCount(0);
  state.wrongAssignment = false;
  await training.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(detail.getByText("Overdue", { exact: true })).toBeVisible();
  await expect(detail.getByRole("heading", { name: course.title })).toBeFocused();
  expect(state.reads.some(path => path.includes(`assignment_id=${assignment.id}`))).toBe(true);
  await capture(page, "training-assignment-mobile-light", browserName, info);
  await page.setViewportSize({ width: 320, height: 760 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  state.deniedCourses = true;
  await training.getByRole("button", { name: "Course catalog", exact: true }).click();
  await expect(training.getByText("Access required", { exact: true })).toBeVisible();
  await expect(training.getByRole("button", { name: "Add course" })).toHaveCount(0);
  expect(state.writes).toEqual([]);
});

test("session details reflow and retain a reschedule draft when returning from the register", async ({ page, browserName }, info) => {
  await page.setViewportSize({ width: 1280, height: 940 });
  await page.emulateMedia({ colorScheme: "dark" });
  const state = await fixture(page);
  const training = page.getByRole("region", { name: "Employee training", exact: true });
  await training.getByRole("button", { name: "Sessions", exact: true }).click();
  const register = training.getByRole("complementary", { name: "Browse sessions" });
  const row = register.getByRole("button", { name: /Incoming inspection/ });
  await row.click();
  const detail = training.getByRole("region", { name: "Incoming inspection", exact: true });
  await expect(register).toBeVisible();
  await expect(detail.getByText("North laboratory", { exact: true })).toBeVisible();
  await expect(detail.getByText("1 enrolled · 1 pending", { exact: true })).toBeVisible();
  await capture(page, "training-session-desktop-dark", browserName, info);
  await page.setViewportSize({ width: 768, height: 920 });
  await expect(register).toBeHidden();
  await detail.getByRole("button", { name: "Reschedule" }).click();
  const draft = detail.getByRole("form", { name: "Reschedule session" });
  await draft.getByLabel("Location").fill("Draft location");
  await detail.getByRole("button", { name: "Back to sessions" }).press("Enter");
  await expect(row).toBeFocused();
  await expect(register.getByRole("button", { name: /Release documentation/ })).toBeDisabled();
  await expect(training.getByRole("button", { name: "Assignments", exact: true })).toBeDisabled();
  await row.press("Enter");
  await expect(draft.getByLabel("Location")).toHaveValue("Draft location");
  await detail.getByRole("button", { name: "Close schedule form" }).click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  expect(state.writes).toEqual([]);
});
