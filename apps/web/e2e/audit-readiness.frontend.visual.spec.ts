import { readFile } from "node:fs/promises";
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

const activity = "88888888-8888-4888-8888-888888888888";
const evidence = "99999999-9999-4999-8999-999999999999";
const findingResult = "99999999-9999-4999-8999-999999999998";
const findingCriterion = "99999999-9999-4999-8999-999999999997";
const findingId = "99999999-9999-4999-8999-999999999996";
const processId = "99999999-9999-4999-8999-999999999995";
const reportId = "99999999-9999-4999-8999-999999999993";
const ncrId = "99999999-9999-4999-8999-999999999994";
const process = { id: processId, code: "REC", name: "Receiving inspection" };
type MockResult = Record<string, unknown> & { id: string };
async function fixture(page: Page, mode: "reviewer" | "read-only" | "conflict" | "lead" | "lead-recover" | "execution" | "execution-retry" | "execution-reader" | "findings" | "findings-reader" | "findings-ncr" | "report-lead" | "report-reviewer") {
  const caps = ["audits.read", ...(mode === "read-only" ? [] : ["audits.review", "documents.read"])];
  const showingFindings = mode.startsWith("findings");
  const ncrIntake = mode === "findings-ncr";
  if (ncrIntake) caps.push("ncr.read", "ncr.manage", "processes.read");
  const reporting = mode.startsWith("report-");
  const executing = mode.startsWith("execution") || showingFindings || reporting;
  const isLead = mode === "lead" || mode === "lead-recover" || mode === "execution" || mode === "execution-retry" || mode === "findings" || mode === "report-lead";
  const actor = isLead ? lead : reviewer;
  const state = {
    writes: [] as unknown[], results: [] as MockResult[], findings: [] as MockResult[], confirmed: isLead || executing,
    attemptRejected: false, started: executing, ncr: null as MockResult | null,
  };
  if (showingFindings) state.results.push({
    id: findingResult, agenda_item_id: activity, audit_id: audit, unit_id: unit, source_audit_version: 8,
    result_version: 1, outcome: "completed", notes: "Sample inspected.", actor_user_id: lead,
    actor_name_snapshot: "Riley Park", recorded_at: timestamp, document_revision_id: evidence,
    document_code_snapshot: "RCV-22", document_revision_snapshot: "3",
  });
  if (ncrIntake) state.findings.push({
    id: findingId, audit_id: audit, unit_id: unit, agenda_item_id: activity,
    title: "Incomplete receiving records", classification: "nonconformity",
    source_result_id: findingResult, source_result_version: 1,
    criterion_id: findingCriterion, criterion_title: "Record receiving decisions", criterion_reference: "RCV-01",
    observations: "Audit-only sampling observations.", author_id: lead, author_name: "Riley Park",
    recorded_at: timestamp, withdrawn_at: null, withdrawal_reason: null, linked_ncr: null,
  });
  const snapshot = {
    activities: [{ id: activity, sequence: 10, title: "Sample receiving reports", result_id: findingResult,
      outcome: "completed", result_version: 1, document_code_snapshot: "RCV-22", document_revision_snapshot: "3",
      file_sha256: "a".repeat(64) }],
    findings: [{ id: findingId, title: "Incomplete receiving records", classification: "nonconformity",
      criterion_reference: "RCV-01", source_result_version: 1, withdrawn: false }],
  };
  const receiptFields = {
    id: reportId, report_version: 1, source_audit_version: 8, author_name: "Riley Park", recorded_at: timestamp,
    snapshot_digest: "b".repeat(64), snapshot,
    conclusion: "Receiving control was sampled. Two records lacked the disposition marker <Pending>.",
    follow_up: "Quality will track the issue in NCR-RCV-01.",
    review: null as null | { decision: string; reason: string; reviewer_name: string; recorded_at: string },
  };
  let savedReport: typeof receiptFields | null = mode === "report-reviewer" ? receiptFields : null;
  let reportingState = mode === "report-reviewer" ? "reporting" : "in_progress";
  let reportingVersion = mode === "report-reviewer" ? 9 : 8;
  const auditRecord = () => state.started ? {
    ...scheduled, state: reportingState, row_version: reportingVersion,
    start_readiness_id: receipt.id, actual_start: timestamp.slice(0, 10),
    actual_end: reportingState === "in_progress" ? null : timestamp.slice(0, 10),
  } : scheduled;
  await page.route("**/api/identity/**", async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace("/api/identity", "");
    const ok = (json: unknown, status = 200) => route.fulfill({
      json, status, headers: { "X-Tenant-ID": tenant },
    });
    if (ncrIntake && path.endsWith(`/findings/${findingId}/ncr-processes`)) return ok({ fixed: true, items: [process] });
    if (ncrIntake && path.endsWith(`/findings/${findingId}/ncr`)) {
      const body = request.postDataJSON() as Record<string, unknown>;
      state.writes.push(body);
      const receipt = { id: ncrId, code: body.code, state: "draft" };
      if (state.ncr) return ok(receipt, 201);
      state.ncr = {
        ...receipt, unit_id: unit, process_id: processId, name: body.title, source_type: "audit",
        severity: body.severity, description: body.description, detected_date: "2026-12-08",
        row_version: 1, is_overdue: false, target_date: null,
      };
      state.findings[0].linked_ncr = receipt;
      return route.abort("failed");
    }
    if (reporting && path.endsWith("/report")) {
      if (request.method() === "GET") return ok({
        audit_id: audit, unit_id: unit, audit_version: reportingVersion,
        preview_digest: reportingState === "in_progress" ? "b".repeat(64) : null,
        preview: reportingState === "in_progress" ? snapshot : null,
        report: savedReport, history: savedReport ? [{...savedReport, decision: savedReport.review?.decision ?? null}] : [],
        more_history: false, can_submit: isLead && reportingState === "in_progress",
        can_review: !isLead && reportingState === "reporting",
      });
      const body = request.postDataJSON() as { id: string; conclusion: string; follow_up: string };
      state.writes.push(body);
      if (savedReport) return ok({ audit: auditRecord(), report: savedReport }, 201);
      savedReport = { ...receiptFields, id: body.id, conclusion: body.conclusion, follow_up: body.follow_up };
      reportingState = "reporting";
      reportingVersion++;
      return route.abort("failed");
    }
    if (reporting && path.endsWith(`/report/versions/${reportId}/review`) && savedReport) {
      const body = request.postDataJSON() as { decision: string; reason: string };
      state.writes.push(body);
      savedReport = { ...savedReport, review: { ...body, reviewer_name: "Maya Chen", recorded_at: timestamp } };
      reportingState = body.decision === "approve" ? "completed" : "in_progress";
      reportingVersion++;
      return ok({ audit: auditRecord(), report: savedReport });
    }
    if (reporting && path.endsWith(`/report/versions/${reportId}`)) return ok(savedReport);
    if (path.endsWith("/findings/criteria")) return ok([
      { id: findingCriterion, title: "Record receiving decisions", reference: "RCV-01" },
    ]);
    if (path.endsWith("/findings")) {
      if (request.method() === "GET") return ok({
        audit_id: audit, unit_id: unit, agenda_item_id: activity, actor_id: actor,
        latest_result_id: findingResult, can_record: isLead, can_withdraw: isLead, can_create_ncr: ncrIntake,
        items: state.findings, has_more: false,
      });
      const body = request.postDataJSON() as MockResult;
      state.writes.push(body);
      const previous = state.findings.find(row => row.id === body.id);
      if (previous) return ok(previous, 201);
      const row = { ...body, audit_id: audit, unit_id: unit, agenda_item_id: activity,
        source_result_version: 1, criterion_title: "Record receiving decisions", criterion_reference: "RCV-01",
        author_id: lead, author_name: "Riley Park", recorded_at: timestamp, withdrawn_at: null, withdrawal_reason: null, linked_ncr: null };
      state.findings.unshift(row);
      return ok(row, 201);
    }
    if (path.includes("/findings/") && path.endsWith("/withdraw")) {
      const id = path.split("/").at(-2);
      const row = state.findings.find(finding => finding.id === id);
      if (!row) return ok({}, 404);
      const body = request.postDataJSON() as { reason: string };
      state.writes.push(body);
      row.withdrawn_at = timestamp;
      row.withdrawal_reason = body.reason;
      return ok(row);
    }
    if (path.endsWith("/execution")) return ok({
      audit_id: audit, unit_id: unit, audit_version: 8, actor_user_id: actor, has_more: false,
      items: [{ id: activity, sequence: 10, title: "Sample receiving reports", auditor_name: "Riley Park",
        can_record: isLead, latest: state.results[0] ?? null }],
    });
    if (path.endsWith("/execution/" + activity + "/results")) {
      if (request.method() === "GET") return ok(state.results);
      const body = request.postDataJSON() as Record<string, unknown>;
      state.writes.push(body);
      const previous = state.results.find(row => row.id === body.operation_id);
      if (previous) return ok(previous, 201);
      const result = {
        id: String(body.operation_id), agenda_item_id: activity, audit_id: audit, unit_id: unit,
        source_audit_version: 8, result_version: state.results.length + 1, outcome: body.outcome,
        notes: body.notes, actor_user_id: lead, actor_name_snapshot: "Riley Park", recorded_at: timestamp,
        document_revision_id: body.document_revision_id,
        document_code_snapshot: body.document_revision_id ? "RCV-22" : null,
        document_revision_snapshot: body.document_revision_id ? "3" : null,
      };
      state.results.unshift(result);
      return mode === "execution-retry" ? route.abort("failed") : ok(result, 201);
    }
    if (path.endsWith("/competence/documents")) return ok([
      { document_revision_id: evidence, code: "RCV-22", title: "Receiving inspection report", revision: "3" },
    ]);
    if (path.endsWith("/start") && request.method() === "POST") {
      state.writes.push(request.postDataJSON());
      if (!isLead) return ok({}, 403);
      state.started = true;
      if (mode === "lead-recover") return route.abort("failed");
      return ok(auditRecord());
    }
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
      const current = !isLead && mode !== "read-only" && !state.attemptRejected;
      return ok({
        audit_id: audit, unit_id: unit, audit_version: auditRecord().row_version, actor_user_id: actor,
        latest_receipt: state.confirmed ? receipt : null,
        current_assessments: current ? versions : null,
        blockers: !current ? [mode === "read-only" ? "review_access" : "competence"] :
          state.confirmed ? ["already_recorded"] : [],
        can_record: current && !state.confirmed,
        start: isLead && !state.started ? { receipt_id: receipt.id, blockers: [] } : null,
      });
    }
    if (request.method() !== "GET") return ok({}, 405);
    switch (path) {
      case "/auth/me": return ok({ id: actor, display_name: isLead ? "Riley Park" : "Maya Chen", current_tenant_id: tenant });
      case "/auth/tenants": return ok([{ id: tenant, name: "Synthetic Quality Company", slug: "quality-demo", role: "member" }]);
      case "/qms-access/active-capabilities":
      case "/qms-access/effective": return ok({ unit_id: unit, capabilities: caps });
      case "/nonconformities": return ok([]);
      case `/nonconformities/${ncrId}`: return ok(state.ncr);
      case `/nonconformities/${ncrId}/audit-origin`: return ok({
        audit_id: audit, agenda_item_id: activity, finding_id: findingId, title: "Incomplete receiving records",
        criterion_reference: "RCV-01", source_result_version: 1, withdrawn_at: null,
      });
      case `/processes/${processId}`: return ok(process);
      case "/organization/units": return ok([{ id: unit, code: "QA", name: "Inspection", status: "active" }]);
      case "/organization/members": return ok([{ id: lead, display_name: "Riley Park", status: "active" }]);
      case "/internal-audits/programs": return ok([]);
      case "/internal-audits/audits": return ok([auditRecord()]);
      case `/internal-audits/audits/${audit}`: return ok(auditRecord());
      case `/internal-audits/audits/${audit}/independence/reviews`: return ok([assessment]);
      case `/internal-audits/audits/${audit}/independence`: {
        const access = mode === "read-only" ? "unverified" : "passed";
        return ok({
          audit_id: audit, unit_id: unit, audit_version: auditRecord().row_version, actor_user_id: actor,
          review_version: 2, latest_review: assessment, review_current: !state.started,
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
          audit_id: audit, unit_id: unit, audit_version: auditRecord().row_version, actor_user_id: actor,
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

for (const screen of [
  { width: 320, height: 850, colorScheme: "dark", name: "mobile-dark" },
  { width: 1280, height: 900, colorScheme: "light", name: "desktop-light" },
] as const) {
  test(`audit lead starts and locks the confirmed plan in ${screen.name}`, async ({ page }, info) => {
    await page.setViewportSize({ width: screen.width, height: screen.height });
    await page.emulateMedia({ colorScheme: screen.colorScheme });
    const { confirmation, workspace, state } = await fixture(page, "lead");
    const start = confirmation.getByRole("button", { name: "Start audit", exact: true });
    await expect(start).toBeDisabled();
    await expect(confirmation.getByRole("button", { name: "Confirm plan readiness" })).toHaveCount(0);
    await confirmation.getByRole("checkbox").press("Space");
    await expect(start).toBeEnabled();
    expect(await confirmation.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    const a11y = await new AxeBuilder({ page }).include(".ia-detail-sections")
      .withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
    expect(a11y.violations).toEqual([]);
    const before = info.outputPath(`audit-start-before-${screen.name}.png`);
    await confirmation.screenshot({ path: before, animations: "disabled" });
    await info.attach("before start", { path: before, contentType: "image/png" });
    await start.press("Enter");
    await expect(workspace.getByRole("status").filter({ hasText: "Audit started." })).toBeVisible();
    await expect(workspace.getByRole("heading", { name: "Receiving process audit" })).toBeFocused();
    await expect(workspace.getByText("Actual start", { exact: true })).toBeVisible();
    await expect(confirmation.getByText("Used at start", { exact: true })).toBeVisible();
    await expect(start).toHaveCount(0);
    expect(state.writes).toEqual([{ expected_version: 7, readiness_receipt_id: receipt.id }]);
    const after = info.outputPath(`audit-start-after-${screen.name}.png`);
    await confirmation.screenshot({ path: after, animations: "disabled" });
    await info.attach("after start", { path: after, contentType: "image/png" });
  });
}

test("a lost start response is reconciled by reading the saved audit", async ({ page }) => {
  const { confirmation, workspace, state } = await fixture(page, "lead-recover");
  await confirmation.getByRole("checkbox").check();
  await confirmation.getByRole("button", { name: "Start audit", exact: true }).click();
  await expect(confirmation.getByRole("alert")).toContainText("The start could not be verified");
  await expect(confirmation.getByRole("button", { name: "Start audit", exact: true })).toHaveCount(0);
  await confirmation.getByRole("button", { name: "Refresh audit", exact: true }).click();
  await expect(workspace.getByText("Actual start", { exact: true })).toBeVisible();
  await expect(confirmation.getByText("Used at start", { exact: true })).toBeVisible();
  expect(state.writes).toHaveLength(1);
});

for (const screen of [
  { width: 320, height: 850, scheme: "dark", label: "mobile-dark" },
  { width: 1280, height: 900, scheme: "light", label: "desktop-light" },
] as const) {
  test(`the assigned auditor records agenda evidence on ${screen.label}`, async ({ page }, info) => {
    await page.setViewportSize({ width: screen.width, height: screen.height });
    await page.emulateMedia({ colorScheme: screen.scheme });
    const { workspace, state } = await fixture(page, "execution");
    await workspace.getByRole("tab", { name: "Execution", exact: true }).press("Enter");
    const results = workspace.getByRole("region", { name: "Activity results" });
    await results.getByRole("button", { name: "Record result", exact: true }).press("Enter");
    await results.getByLabel("Observations or reason").fill("Verified the retained sample against the inspection report.");
    await workspace.getByRole("tab", { name: "People & schedule", exact: true }).press("Enter");
    await workspace.getByRole("tab", { name: "Execution", exact: true }).press("Enter");
    await expect(results.getByLabel("Observations or reason")).toHaveValue("Verified the retained sample against the inspection report.");
    await results.getByLabel("Find released evidence").fill("Receiving");
    await results.getByRole("button", { name: "Search documents", exact: true }).click();
    await results.getByLabel("Evidence revision").selectOption(evidence);
    expect(await results.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    const a11y = await new AxeBuilder({ page }).include(".ia-detail-sections").withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
    expect(a11y.violations).toEqual([]);
    await results.getByRole("button", { name: "Save result", exact: true }).press("Enter");
    await expect(results.getByRole("status")).toContainText("Activity result recorded");
    await expect(results.getByRole("heading", { name: "Activity results" })).toBeFocused();
    await expect(results.getByText("Evidence · RCV-22 · Revision 3")).toBeVisible();
    expect(state.writes[0]).toMatchObject({ document_revision_id: evidence, expected_result_version: 0 });
    const screenshot = info.outputPath(`audit-execution-${screen.label}.png`);
    await results.screenshot({ path: screenshot, animations: "disabled" });
    await info.attach("executed activity and evidence", { path: screenshot, contentType: "image/png" });
    await results.getByRole("button", { name: "View result history" }).click();
    await expect(results.getByRole("region", { name: "Result history for Sample receiving reports" })).toContainText("Result 1");
  });
}

test("an ambiguous execution save retries the same operation ID and read-only access hides writes", async ({ page }) => {
  const { workspace, state } = await fixture(page, "execution-retry");
  await workspace.getByRole("tab", { name: "Execution", exact: true }).press("Enter");
  const results = workspace.getByRole("region", { name: "Activity results" });
  await results.getByRole("button", { name: "Record result", exact: true }).click();
  await results.getByLabel("Observations or reason").fill("Recorded the result before the connection closed.");
  await results.getByRole("button", { name: "Save result", exact: true }).click();
  await expect(results.getByRole("alert")).toContainText("save could not be verified");
  await results.getByRole("button", { name: "Retry same result", exact: true }).click();
  await expect(results.getByRole("status")).toContainText("Activity result recorded");
  expect(state.writes).toHaveLength(2);
  expect(state.writes[0]).toEqual(state.writes[1]);
  expect(state.results).toHaveLength(1);
});

test("an audit reader with document access cannot record another auditor's activity", async ({ page }) => {
  const { workspace, state } = await fixture(page, "execution-reader");
  await workspace.getByRole("tab", { name: "Execution", exact: true }).press("Enter");
  const results = workspace.getByRole("region", { name: "Activity results" });
  await expect(results.getByText("Sample receiving reports", { exact: false })).toBeVisible();
  await expect(results.getByRole("button", { name: "Record result", exact: true })).toHaveCount(0);
  expect(state.writes).toEqual([]);
});

for (const screen of [
  { width: 320, height: 850, scheme: "dark", label: "mobile-dark" },
  { width: 1280, height: 900, scheme: "light", label: "desktop-light" },
] as const) {
  test(`audit findings preserve their criterion and execution source on ${screen.label}`, async ({ page }, info) => {
    await page.setViewportSize({ width: screen.width, height: screen.height });
    await page.emulateMedia({ colorScheme: screen.scheme });
    const { workspace, state } = await fixture(page, "findings");
    await workspace.getByRole("tab", { name: "Execution", exact: true }).press("Enter");
    const results = workspace.getByRole("region", { name: "Activity results" });
    await results.getByText("Findings", { exact: true }).click();
    await results.getByRole("button", { name: "Record finding", exact: true }).press("Enter");
    const form = results.getByRole("form", { name: "Finding draft" });
    await form.getByRole("combobox", { name: "Criterion", exact: true }).selectOption(findingCriterion);
    await form.getByRole("combobox", { name: "Classification", exact: true }).selectOption("nonconformity");
    await form.getByLabel("Finding title").fill("Incomplete receiving records");
    await form.getByLabel("Observations", { exact: true }).fill("Two samples omitted the required inspection disposition.");
    expect(await form.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await form.getByRole("button", { name: "Save finding" }).press("Enter");
    await expect(results.getByText("Finding recorded.", { exact: true })).toBeVisible();
    await expect(results.getByText("Criterion · RCV-01 · Record receiving decisions")).toBeVisible();
    await expect(results.getByText("Result 1", { exact: true })).toBeVisible();
    expect(state.writes[0]).toMatchObject({ source_result_id: findingResult, criterion_id: findingCriterion, classification: "nonconformity" });
    const axe = await new AxeBuilder({ page }).include(".ia-detail-sections")
      .withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
    expect(axe.violations).toEqual([]);
    const screenshot = info.outputPath(`audit-finding-${screen.label}.png`);
    const capture = screen.width === 320 ? results.getByText("Findings", { exact: true }).locator("..") : results;
    await capture.screenshot({ path: screenshot, animations: "disabled" });
    await info.attach("finding with criterion and source", { path: screenshot, contentType: "image/png" });
    await results.getByRole("button", { name: "Withdraw finding", exact: true }).click();
    await results.getByLabel("Withdrawal reason").fill("The reviewer reconciled the sample identifiers.");
    await results.getByRole("button", { name: "Confirm withdrawal" }).click();
    await expect(results.getByText("Nonconformity · Withdrawn")).toBeVisible();
    await expect(results.getByText(/Withdrawal · The reviewer reconciled/)).toBeVisible();
    await expect(results.getByText("Incomplete receiving records", { exact: true })).toBeVisible();
  });
}

test("an audit reader can open findings and has no recording command", async ({ page }) => {
  const { workspace, state } = await fixture(page, "findings-reader");
  await workspace.getByRole("tab", { name: "Execution", exact: true }).press("Enter");
  const results = workspace.getByRole("region", { name: "Activity results" });
  await results.getByText("Findings", { exact: true }).click();
  await expect(results.getByText("No findings recorded for this activity.")).toBeVisible();
  await expect(results.getByRole("button", { name: "Record finding", exact: true })).toHaveCount(0);
  expect(state.writes).toEqual([]);
});


for (const screen of [
  { width: 320, height: 850, scheme: "dark", label: "mobile-dark" },
  { width: 1280, height: 900, scheme: "light", label: "desktop-light" },
] as const) {
  test(`audit finding creates one scoped NCR and opens the exact case on ${screen.label}`, async ({ page }, info) => {
    await page.setViewportSize({ width: screen.width, height: screen.height });
    await page.emulateMedia({ colorScheme: screen.scheme });
    const { workspace, state } = await fixture(page, "findings-ncr");
    await workspace.getByRole("tab", { name: "Execution", exact: true }).press("Enter");
    const results = workspace.getByRole("region", { name: "Activity results" });
    await results.getByText("Findings", { exact: true }).click();
    await expect(results.getByRole("button", { name: "Withdraw finding" })).toHaveCount(0);
    await results.getByRole("button", { name: "Create NCR draft", exact: true }).press("Enter");
    const form = results.getByRole("form", { name: "Nonconformity draft" });
    await expect(form.getByText("Process · REC · Receiving inspection")).toBeVisible();
    await form.getByLabel("NCR code").fill("NCR-RCV-01");
    await form.getByRole("combobox", { name: "Severity" }).selectOption("major");
    await form.getByLabel("Case title").fill("Missing receiving disposition");
    await expect(form.getByLabel("Case summary")).toHaveValue("");
    await form.getByLabel("Case summary").fill("Review the receiving records and document disposition.");
    expect(await form.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    const screenshot = info.outputPath(`finding-ncr-draft-${screen.label}.png`);
    await form.evaluate(element => element.scrollIntoView({ block: "center" }));
    await form.screenshot({ path: screenshot, animations: "disabled" });
    await info.attach("NCR draft from an audit finding", { path: screenshot, contentType: "image/png" });
    const axeFindings = await new AxeBuilder({ page }).include(".ia-detail-sections")
      .withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
    expect(axeFindings.violations).toEqual([]);
    await form.getByRole("button", { name: "Save NCR draft" }).press("Enter");
    await form.getByRole("button", { name: "Retry same decision" }).press("Enter");
    await expect(results.getByText("Nonconformity draft created.", { exact: false })).toBeVisible();
    expect(state.writes[0]).toEqual(state.writes[1]);
    expect(state.writes[0]).toMatchObject({ code: "NCR-RCV-01", process_id: processId });
    await results.getByRole("link", { name: "Open NCR NCR-RCV-01" }).click();
    await expect(page).toHaveURL(/#ncr-heading$/);
    const detail = page.getByRole("article", { name: "Missing receiving disposition" });
    await expect(detail.getByRole("heading", { name: "Audit origin", exact: true })).toBeVisible();
    await expect(detail.getByText("Incomplete receiving records", { exact: true })).toBeVisible();
    await expect(detail.getByText("RCV-01", { exact: true })).toBeVisible();
    await expect(detail.getByText("Version 1", { exact: true })).toBeVisible();
    await expect(detail.getByText("Audit-only sampling observations.", { exact: true })).toHaveCount(0);
    expect(await detail.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    const axeNCR = await new AxeBuilder({ page }).include(".ncr-case-detail")
      .withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
    expect(axeNCR.violations).toEqual([]);
    const origin = info.outputPath(`finding-ncr-origin-${screen.label}.png`);
    const originSection = detail.getByRole("heading", { name: "Audit origin", exact: true }).locator("..");
    await originSection.screenshot({ path: origin, animations: "disabled" });
    await info.attach("NCR audit origin", { path: origin, contentType: "image/png" });
  });
}


test("the audit lead submits the evidence reviewed on mobile and recovers a lost response", async ({ page }, info) => {
  await page.setViewportSize({ width: 320, height: 850 });
  await page.emulateMedia({ colorScheme: "dark" });
  const { workspace, state } = await fixture(page, "report-lead");
  await workspace.getByRole("tab", { name: "Report", exact: true }).press("Enter");
  const report = workspace.getByRole("region", { name: "Audit report", exact: true });
  const form = report.getByRole("form", { name: "Submit audit report" });
  await form.getByLabel("Conclusion").fill("Receiving controls were sampled.");
  await form.getByLabel("Follow-up required").fill("Quality will track NCR-RCV-01.");
  expect(await form.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  const shot = info.outputPath("report-submission-mobile-dark.png");
  await form.evaluate(el => el.scrollIntoView({ block: "center" }));
  await form.screenshot({ path: shot, animations: "disabled" });
  await form.getByRole("button", { name: "Submit for review" }).press("Enter");
  await report.getByRole("button", { name: "Retry same command" }).press("Enter");
  await expect(report.getByText("Report v1 · Under review")).toBeVisible();
  expect(state.writes[0]).toEqual(state.writes[1]);
  await expect(report.getByRole("form", { name: "Review audit report" })).toHaveCount(0);
  const results = await new AxeBuilder({ page }).include(".ia-detail-sections")
    .withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
  expect(results.violations).toEqual([]);
});

test("independent approval closes the audit and downloads escaped print HTML", async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 1080 });
  await page.emulateMedia({ colorScheme: "light" });
  const { workspace, state } = await fixture(page, "report-reviewer");
  await workspace.getByRole("tab", { name: "Report", exact: true }).press("Enter");
  const report = workspace.getByRole("region", { name: "Audit report", exact: true });
  await expect(report.getByRole("button", { name: "Download printable report" })).toHaveCount(0);
  await report.getByText("Activities and evidence", { exact: true }).click();
  await expect(report.getByText("RCV-22 · Revision 3")).toBeVisible();
  const form = report.getByRole("form", { name: "Review audit report" });
  await form.getByLabel("Review reason").fill("Reviewed the evidence and verified the follow-up assignment.");
  await form.getByRole("button", { name: "Record review decision" }).press("Enter");
  await expect(report.getByText("Report v1 · Approved")).toBeVisible();
  expect(state.writes[0]).toMatchObject({ decision: "approve", expected_audit_version: 9 });
  const results = await new AxeBuilder({ page }).include(".ia-detail-sections")
    .withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
  expect(results.violations).toEqual([]);
  const exportButton = report.getByRole("button", { name: "Download printable report" });
  const download = page.waitForEvent("download");
  await exportButton.click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("IA-007-audit-report-v1.html");
  const downloadedPath = await file.path();
  const html = await readFile(downloadedPath, "utf-8");
  expect(html).toContain("Approved internal audit report");
  expect(html).toContain("&lt;Pending&gt;");
  expect(html).not.toContain("<Pending>");
  expect(html).toContain("Maya Chen");
  const shot = info.outputPath("report-approved-desktop-light.png");
  await report.evaluate(el => el.scrollIntoView({ block: "center" }));
  await report.screenshot({ path: shot, animations: "disabled" });
});

test("a reviewer can return the report and read the preserved decision", async ({ page }) => {
  const { workspace } = await fixture(page, "report-reviewer");
  await workspace.getByRole("tab", { name: "Report", exact: true }).click();
  const report = workspace.getByRole("region", { name: "Audit report", exact: true });
  const form = report.getByRole("form", { name: "Review audit report" });
  await form.getByLabel("Decision").selectOption("return");
  await form.getByLabel("Review reason").fill("Resolve the unmatched receiving record.");
  await form.getByRole("button", { name: "Record review decision" }).click();
  await expect(report.getByText("Report v1 · Returned")).toBeVisible();
  await report.getByText("Report history", { exact: true }).click();
  await report.getByRole("button", { name: "v1 · Returned" }).click();
  await expect(report.getByText("Maya Chen", { exact: false })).toBeVisible();
  await expect(report.getByText("Resolve the unmatched receiving record.", { exact: false })).toBeVisible();
  await expect(report.getByRole("button", { name: "Download printable report" })).toHaveCount(0);
});
