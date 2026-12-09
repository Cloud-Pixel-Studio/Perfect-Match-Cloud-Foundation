import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

test.use({ locale: "en-US", timezoneId: "UTC" });

const tenant = "11111111-1111-4111-8111-111111111111";
const unit = "22222222-2222-4222-8222-222222222222";
const audit = "33333333-3333-4333-8333-333333333333";
const reviewer = "44444444-4444-4444-8444-444444444444";
const lead = "55555555-5555-4555-8555-555555555555";
const timestamp = "2026-12-08T10:00:00Z";
const versions = { source_audit_version: 7, independence_version: 2, competence_version: 3 };
const scheduled = {
  id: audit, tenant_id: tenant, unit_id: unit, code: "IA-007", name: "Receiving process audit",
  state: "planned", row_version: 7, program_id: null, created_by_user_id: lead, created_at: timestamp,
  updated_at: timestamp, objective: "Verify incoming inspection and record retention.",
  scope_summary: "Receiving and material inspection.", audit_type: "process", conclusion: "",
  lead_auditor_user_id: lead, planned_start: "2027-01-12", planned_end: "2027-01-14",
  actual_start: null, actual_end: null, independence_status: "pending", independence_notes: "",
  independence_reviewed_by_user_id: null, independence_reviewed_at: null, cancellation_reason: "",
  cancelled_at: null, cancelled_by_user_id: null, completed_by_user_id: null, completed_at: null,
};
const assessment = {
  id: "66666666-6666-4666-8666-666666666666", audit_id: audit, unit_id: unit, review_version: 2,
  source_audit_version: 7, decision: "confirmed", notes: "Process ownership and conflicts reviewed.",
  independence_attested: true, reviewer_user_id: reviewer, reviewer_name_snapshot: "Maya Chen",
  lead_auditor_user_id: lead, created_at: timestamp,
};
const receipt = {
  ...versions, id: "77777777-7777-4777-8777-777777777777", audit_id: audit, unit_id: unit,
  reviewer_user_id: reviewer, reviewer_name_snapshot: "Maya Chen", recorded_at: timestamp,
};

async function fixture(page: Page, mode: "reviewer" | "read-only" | "conflict") {
  const caps = ["audits.read", ...(mode === "read-only" ? [] : ["audits.review", "documents.read"])];
  const state = { writes: [] as unknown[], confirmed: false, attemptRejected: false };
  await page.route("**/api/identity/**", async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace("/api/identity", "");
    const ok = (json: unknown, status = 200) => route.fulfill({
      json, status, headers: { "X-Tenant-ID": tenant },
    });
    if (path.endsWith("/readiness")) {
      if (request.method() === "POST") {
        state.writes.push(request.postDataJSON());
        if (mode === "conflict") {
          state.attemptRejected = true;
          return ok({}, 409);
        }
        state.confirmed = true;
        return ok(receipt, 201);
      }
      const current = mode !== "read-only" && !state.attemptRejected;
      return ok({
        audit_id: audit, unit_id: unit, audit_version: 7, actor_user_id: reviewer,
        latest_receipt: state.confirmed ? receipt : null,
        current_assessments: current ? versions : null,
        blockers: !current ? [mode === "read-only" ? "review_access" : "competence"] :
          state.confirmed ? ["already_recorded"] : [],
        can_record: current && !state.confirmed,
      });
    }
    if (request.method() !== "GET") return ok({}, 405);
    switch (path) {
      case "/auth/me": return ok({ id: reviewer, display_name: "Maya Chen", current_tenant_id: tenant });
      case "/auth/tenants": return ok([{ id: tenant, name: "Synthetic Quality Company", slug: "quality-demo", role: "member" }]);
      case "/qms-access/active-capabilities":
      case "/qms-access/effective": return ok({ unit_id: unit, capabilities: caps });
      case "/organization/units": return ok([{ id: unit, code: "QA", name: "Inspection", status: "active" }]);
      case "/organization/members": return ok([{ id: lead, display_name: "Riley Park", status: "active" }]);
      case "/internal-audits/programs": return ok([]);
      case "/internal-audits/audits": return ok([scheduled]);
      case `/internal-audits/audits/${audit}`: return ok(scheduled);
      case `/internal-audits/audits/${audit}/independence/reviews`: return ok([assessment]);
      case `/internal-audits/audits/${audit}/independence`: {
        const access = mode === "read-only" ? "unverified" : "passed";
        return ok({
          audit_id: audit, unit_id: unit, audit_version: 7, actor_user_id: reviewer,
          review_version: 2, latest_review: assessment, review_current: true,
          can_review: false, can_withdraw: false, review_blockers: [], ready_for_execution: false,
          execution_authority: {
            status: access, planned_auditors: access === "passed" ? 1 : null,
            authorized_auditors: access === "passed" ? 1 : null,
          },
          checks: ["scheduled", "scope", "criteria", "agenda", "lead", "program", "independence",
            "execution_authority", "competence", "execution_workflow"].map(code => ({
            code, label: code, detail: "Synthetic planning check.",
            status: code === "execution_authority" ? access : code === "execution_workflow" ? "blocked" : "passed",
          })),
        });
      }
      case `/internal-audits/audits/${audit}/competence`:
        return ok({
          audit_id: audit, unit_id: unit, audit_version: 7, actor_user_id: reviewer,
          review_version: 0, can_review: false, review_blockers: [],
          planned_auditors: 0, current_assessments: 0, auditors: [],
        });
      default: return ok(path.startsWith("/internal-audits/audits/") ? [] : {}, path.startsWith("/internal-audits/audits/") ? 200 : 404);
    }
  });

  await page.goto("/#internal-audits-heading");
  const workspace = page.getByRole("region", { name: "Internal audits", exact: true });
  await workspace.getByRole("combobox", { name: "Organization scope" }).selectOption(unit);
  await workspace.getByRole("tab", { name: "Scheduled audits" }).click();
  await workspace.getByRole("button", { name: /IA-007/ }).click();
  await workspace.getByRole("tab", { name: "Readiness", exact: true }).press("Enter");
  return { state, workspace, confirmation: workspace.getByRole("region", { name: "Readiness confirmation" }) };
}

for (const screen of [
  { width: 320, height: 850, colorScheme: "dark", name: "mobile-dark" },
  { width: 1280, height: 900, colorScheme: "light", name: "desktop-light" },
] as const) {
  test(`readiness confirmation works by keyboard in ${screen.name}`, async ({ page }, info) => {
    await page.setViewportSize({ width: screen.width, height: screen.height });
    await page.emulateMedia({ colorScheme: screen.colorScheme });
    const { confirmation, workspace, state } = await fixture(page, "reviewer");
    const confirm = confirmation.getByRole("button", { name: "Confirm plan readiness" });
    await expect(confirm).toBeDisabled();
    const check = confirmation.getByRole("checkbox");
    await check.press("Space");
    await expect(check).toBeChecked();
    await expect(confirm).toBeEnabled();
    expect(await confirmation.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    const analysis = await new AxeBuilder({ page }).include(".ia-detail-sections")
      .withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
    expect(analysis.violations).toEqual([]);
    await info.attach(`readiness-before-${screen.name}`, {
      body: await confirmation.screenshot({ animations: "disabled", path: info.outputPath(`readiness-before-${screen.name}.png`) }),
      contentType: "image/png",
    });

    await confirm.press("Enter");
    await expect(confirmation.getByText("Readiness confirmation recorded.", { exact: true })).toBeVisible();
    await expect(confirmation.getByRole("heading", { name: "Readiness confirmation" })).toBeFocused();
    await expect(confirmation.getByText("Maya Chen", { exact: true })).toBeVisible();
    await expect(workspace.getByRole("button", { name: "Start audit" })).toHaveCount(0);
    expect(state.writes).toEqual([versions]);
    await info.attach(`readiness-after-${screen.name}`, {
      body: await confirmation.screenshot({ animations: "disabled", path: info.outputPath(`readiness-after-${screen.name}.png`) }),
      contentType: "image/png",
    });
  });
}

test("readiness hides the decision from read-only users", async ({ page }) => {
  const { confirmation, state } = await fixture(page, "read-only");
  await confirmation.getByText("What needs attention").click();
  await expect(confirmation.getByText("Review and document access are required to verify preparation.")).toBeVisible();
  await expect(confirmation.getByRole("button", { name: "Confirm plan readiness" })).toHaveCount(0);
  expect(state.writes).toEqual([]);
});

test("conflict requires a fresh check before a second submission", async ({ page }) => {
  const { confirmation, state } = await fixture(page, "conflict");
  await confirmation.getByRole("checkbox").check();
  await confirmation.getByRole("button", { name: "Confirm plan readiness" }).click();
  await expect(confirmation.getByRole("alert")).toContainText("The plan or its evidence changed");
  await expect(confirmation.getByRole("button", { name: "Confirm plan readiness" })).toHaveCount(0);
  await confirmation.getByRole("button", { name: "Refresh readiness" }).click();
  await confirmation.getByText("What needs attention").click();
  await expect(confirmation.getByText("Confirm each auditor’s competence with current, released evidence.")).toBeVisible();
  expect(state.writes).toEqual([versions]);
});
