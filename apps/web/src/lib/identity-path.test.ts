import { expect, test } from "vitest";

import { isAllowedIdentityPath } from "./identity-path";

test("resource UUIDs are accepted for organization and workflow routes", () => {
  const id = "60000000-0000-4000-8000-000000000001";
  expect(isAllowedIdentityPath(["action-center"])).toBe(true);
  expect(isAllowedIdentityPath(["customer-requirements"])).toBe(true);
  expect(isAllowedIdentityPath(["customer-requirements", id, "versions"])).toBe(true);
  expect(isAllowedIdentityPath(["customer-requirements", id, "decision"])).toBe(true);
  expect(isAllowedIdentityPath(["customer-requirements", id, "communications"])).toBe(true);
  expect(isAllowedIdentityPath(["customer-requirements", id, "releases"])).toBe(true);
  expect(isAllowedIdentityPath(["customer-requirements", id, "releases", id, "versions"])).toBe(true);
  expect(isAllowedIdentityPath(["customer-requirements", id, "releases", id, "decision"])).toBe(true);
  expect(isAllowedIdentityPath(["customer-requirements", id, "releases", "invalid", "decision"])).toBe(false);
  expect(isAllowedIdentityPath(["customer-requirements", id, "designs"])).toBe(true);
  expect(isAllowedIdentityPath(["customer-requirements", id, "designs", id, "versions"])).toBe(true);
  expect(isAllowedIdentityPath(["customer-requirements", id, "designs", id, "decision"])).toBe(true);
  expect(isAllowedIdentityPath(["customer-requirements", id, "designs", id, "delete"])).toBe(false);
  expect(isAllowedIdentityPath(["customer-requirements", "other", "versions"])).toBe(false);
  expect(isAllowedIdentityPath(["customer-requirements", id, "export"])).toBe(false);
  expect(isAllowedIdentityPath(["context", "interested-parties", id, "history"])).toBe(true);
  expect(isAllowedIdentityPath(["organization", "units", id])).toBe(true);
  expect(isAllowedIdentityPath(["company-storage", id])).toBe(true);
  expect(isAllowedIdentityPath(["company-storage", id, "files"])).toBe(false);
  expect(isAllowedIdentityPath(["company-storage", "invalid"])).toBe(false);
  expect(isAllowedIdentityPath(["employees", id])).toBe(true);
  expect(isAllowedIdentityPath(["employees", id, id, "archive"])).toBe(true);
  expect(isAllowedIdentityPath(["employees", id, id, "restore"])).toBe(true);
  expect(isAllowedIdentityPath(["employees", id, id, "photo"])).toBe(true);
  expect(isAllowedIdentityPath(["employees", id, id, "photo", "file"])).toBe(false);
  expect(isAllowedIdentityPath(["employees", "organization", id])).toBe(false);
  expect(isAllowedIdentityPath(["training", id, "courses"])).toBe(true);
  expect(isAllowedIdentityPath(["training", id, "assignments", id, "complete"])).toBe(true);
  expect(isAllowedIdentityPath(["training", id, "assignments", id, "assessments", "evidence"])).toBe(true);
  expect(isAllowedIdentityPath(["training", id, "assignments", id, "assessments", "download"])).toBe(false);
  expect(isAllowedIdentityPath(["training", id, "follow-up"])).toBe(true);
  expect(isAllowedIdentityPath(["training", id, "assignments", id, "acknowledgment", "evidence"])).toBe(true);
  expect(isAllowedIdentityPath(["training", id, "follow-up", id])).toBe(false);
  expect(isAllowedIdentityPath(["training", id, "assignments", id, "archive"])).toBe(false);
  expect(isAllowedIdentityPath(["training", "invalid", "assignments"])).toBe(false);
  expect(isAllowedIdentityPath(["training", id, "sessions", id, "attendance", id])).toBe(true);
  expect(isAllowedIdentityPath(["training", id, "sessions", id, "close", id])).toBe(false);
  expect(isAllowedIdentityPath(["workflows", id, "versions"])).toBe(true);
  expect(isAllowedIdentityPath(["workflow-instances", id, "transitions"])).toBe(true);
  expect(isAllowedIdentityPath(["documents", id, "revisions", id, "file"])).toBe(true);
  expect(isAllowedIdentityPath(["controls", id, "activate"])).toBe(true);
  expect(isAllowedIdentityPath(["controls", id, "activities"])).toBe(true);
  expect(isAllowedIdentityPath(["controls", id, "evidence-requirements"])).toBe(true);
  expect(isAllowedIdentityPath(["control-activities", id])).toBe(true);
  expect(isAllowedIdentityPath(["control-evidence-requirements", id])).toBe(true);
  expect(isAllowedIdentityPath(["control-instances", id, "transition"])).toBe(true);
  expect(isAllowedIdentityPath(["risks", id, "transition"])).toBe(true);
  expect(isAllowedIdentityPath(["nonconformities", id, "transition"])).toBe(true);
  expect(isAllowedIdentityPath(["capas", id])).toBe(true);
  expect(isAllowedIdentityPath(["internal-audits", "programs", id, "transition"])).toBe(true);
  expect(isAllowedIdentityPath(["internal-audits", "audits", id])).toBe(true);
  expect(isAllowedIdentityPath(["internal-audits", "..", id])).toBe(false);
});

test("proxy refuses unknown roots, path traversal, embedded URLs and invalid IDs", () => {
  for (const path of [[], ["admin"], ["auth", ".."], ["auth", "%2e%2e"],
    ["auth", "https://example.test"], ["auth", "a/b"], ["organization", "units", "1234"],
    ["auth", ...Array<string>(16).fill("me")]]) {
    expect(isAllowedIdentityPath(path)).toBe(false);
  }
});
