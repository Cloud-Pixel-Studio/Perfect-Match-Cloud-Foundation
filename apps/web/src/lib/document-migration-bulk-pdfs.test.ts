import { describe, expect, it } from "vitest";
import { planMigrationPdfs, type SelectedPdf } from "./document-migration-bulk-pdfs";
import { parseSourceManifest, reconcileDocumentBatch, sourceManifestTemplate } from "./document-migration-reconciliation";
import type { ImportFile, ImportReceipt } from "./guided-journey-data";

const digest = "ab".repeat(32);
const context = { tenantId: "tenant", unitId: "unit", userId: "author" };
const receipt: ImportReceipt = { batch_id: "batch", entries: [{
  ordinal: 1, source_system: "Legacy", source_id: "SRC", source_revision: "B", source_process: "PACK", document_id: "d1", revision_id: "r1",
}] };
const missing: ImportFile = { revision_id: "r1", code: "D1", title: "Procedure", file_state: "missing", can_attach: true, sha256: null, size: null };
const attached = { ...missing, can_attach: false, sha256: digest, size: 9 };
const pdf = { file: new File(["%PDF-1234"], "renamed.pdf"), sha256: digest };
const row = `Legacy,SRC,B,PACK,D1,Procedure,${digest},9`;

function plan(csv = row, files = [missing], selection: SelectedPdf[] = [pdf]) {
  const parsed = parseSourceManifest(sourceManifestTemplate + csv);
  if ("error" in parsed) throw new Error(parsed.error);
  const result = reconcileDocumentBatch(context, receipt, files, { ...parsed, sha256: digest }, "2026-12-03T00:00:00Z");
  return planMigrationPdfs(selection, result);
}

describe("document migration bulk PDF matching", () => {
  it("matches by content despite the renamed file and skips duplicate selections", () => {
    expect(plan(row, [missing], [pdf, pdf]).map(item => [item.state, item.destination?.revision_id]))
      .toEqual([["ready", "r1"], ["duplicate", "r1"]]);
  });
  it("blocks unmatched, invalid, ambiguous and mismatched files", () => {
    expect(plan(row, [missing], [{ ...pdf, sha256: null }, { ...pdf, sha256: "f".repeat(64) }]).map(item => item.state))
      .toEqual(["invalid", "unmatched"]);
    expect(plan(row + "\n" + row.replace(",SRC,", ",OTHER,"))[0].state).toBe("ambiguous");
    expect(plan(row.replace(",B,", ",C,"))[0].state).toBe("mismatch");
    expect(plan(row.replace(",SRC,", ",OTHER,"))[0].state).toBe("mismatch");
    expect(plan(row, [{ ...missing, can_attach: false }])[0].state).toBe("blocked");
  });
  it("keeps accepted, quarantined, rejected or different attachments in place", () => {
    expect(plan(row, [{ ...attached, file_state: "clean" }])[0].state).toBe("present");
    expect(plan(row, [{ ...attached, file_state: "quarantined" }])[0].state).toBe("quarantined");
    expect(plan(row, [{ ...attached, file_state: "rejected" }])[0].state).toBe("rejected");
    expect(plan(row, [{ ...attached, file_state: "clean", sha256: "f".repeat(64) }])[0].state).toBe("conflict");
    expect(plan(row, [{ ...attached, file_state: "clean", size: 10 }])[0].state).toBe("conflict");
  });
});
