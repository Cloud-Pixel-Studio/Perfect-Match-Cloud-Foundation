import { describe, expect, it } from "vitest";
import { parseSourceManifest, reconcileDocumentBatch, sourceManifestTemplate } from "./document-migration-reconciliation";
import type { ImportFile, ImportReceipt } from "./guided-journey-data";

const digest = "ab".repeat(32);
const sourceLine = `Synthetic legacy,S1,B,RECEIVE,D1,"Receipt, control",${digest.toUpperCase()},90`;
const receipt: ImportReceipt = { batch_id: "b1", entries: [
  { ordinal: 1, source_system: "Synthetic legacy", source_id: "S1", source_revision: "B", source_process: "RECEIVE", document_id: "d1", revision_id: "r1" },
] };
const file: ImportFile = { revision_id: "r1", code: "D1", title: "Receipt, control", file_state: "clean", can_attach: false, sha256: digest, size: 90 };
const context = { tenantId: "tenant", unitId: "unit", userId: "author" };
const compare = (csv: string, files = [file]) => {
  const manifest = parseSourceManifest(sourceManifestTemplate + csv);
  if ("error" in manifest) throw new Error(manifest.error);
  return reconcileDocumentBatch(context, receipt, files, { ...manifest, sha256: digest }, "2026-12-03T00:00:00Z");
};

describe("document migration reconciliation", () => {
  it("checks metadata and PDF bytes without treating a match as an approval", () => {
    const result = compare(sourceLine);
    expect(result).toMatchObject({ tenant_id: "tenant", unit_id: "unit", compared_by_user_id: "author", batch_id: "b1", source_manifest_sha256: digest,
      summary: { source: 1, imported: 1, matched: 1, needs_review: 0 },
      rows: [{ expected: { pdf: { sha256: digest, size: 90 } }, destination: { document_id: "d1", revision_id: "r1" }, findings: [] }] });
    expect(compare(sourceLine.replace(",B,", ",A,").replace("90", "91")).rows[0].findings)
      .toEqual(["source_revision_differs", "pdf_contents_differ"]);
  });

  it("lists missing records in both directions", () => {
    const result = compare("Legacy,other,A,PACK,OTHER,Another document,,");
    expect(result.rows.map(({ source_id, findings }) => [source_id, findings])).toEqual([
      ["other", ["missing_from_batch"]], ["S1", ["not_listed_in_manifest"]],
    ]);
    expect(result.summary.needs_review).toBe(2);
  });

  it("distinguishes a missing, unexpected or unaccepted file", () => {
    const missing: ImportFile = { ...file, file_state: "missing", sha256: null, size: null, can_attach: true };
    expect(compare(sourceLine, [missing]).rows[0].findings).toEqual(["missing_pdf"]);
    expect(compare(sourceLine, [{ ...file, file_state: "quarantined" }]).rows[0].findings).toEqual(["unaccepted_pdf"]);
    const noPdf = sourceLine.replace(`${digest.toUpperCase()},90`, ",");
    expect(compare(noPdf).rows[0].findings).toEqual(["unexpected_pdf"]);
    expect(compare(noPdf, [missing]).summary.matched).toBe(1);
  });

  it("rejects partial PDF metadata, duplicate identities, unsafe sizes and oversized input", () => {
    expect(parseSourceManifest(sourceManifestTemplate + sourceLine.slice(0, -2))).toHaveProperty("error");
    expect(parseSourceManifest(sourceManifestTemplate + sourceLine + "\n" + sourceLine)).toHaveProperty("error", "Source ID repeats in record 3.");
    expect(parseSourceManifest(sourceManifestTemplate + sourceLine.slice(0, -2) + "9007199254740992")).toHaveProperty("error");
    expect(parseSourceManifest(sourceManifestTemplate + "x".repeat(256 * 1024))).toHaveProperty("error");
    expect(parseSourceManifest(sourceManifestTemplate + Array(51).fill(sourceLine).join("\n"))).toHaveProperty("error", "Use up to 50 document rows per file.");
  });

  it("rejects a destination snapshot that cannot be matched to the receipt", () => {
    expect(() => compare(sourceLine, [{ ...file, revision_id: "different" }])).toThrow("File status does not cover the selected batch.");
  });
});
