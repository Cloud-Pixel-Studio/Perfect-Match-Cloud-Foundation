import { describe, expect, it } from "vitest";
import { evidenceInventoryTemplate, evidenceSourceLabel, parseEvidenceInventory } from "./evidence-migration-inventory";

describe("evidence migration inventory", () => {
  it("parses UTF-8 source rows with quoted summaries and no target identifiers", () => {
    const csv = '\uFEFF' + evidenceInventoryTemplate + ' EV-1 , Recepción ,"Observed packet, line one\r\nSecond line"';
    expect(parseEvidenceInventory(csv)).toEqual({
      rows: [{ source_id: "EV-1", source_control: "Recepción", evidence_summary: "Observed packet, line one\r\nSecond line" }],
    });
  });

  it("validates columns, distinct source references and summary content", () => {
    expect(parseEvidenceInventory("source_id,source_control\n1,X")).toHaveProperty("error");
    expect(parseEvidenceInventory(evidenceInventoryTemplate + "1,X,alpha\n1,Y,beta")).toHaveProperty("error", "Source ID repeats in record 3.");
    expect(parseEvidenceInventory(evidenceInventoryTemplate + "1,X,")).toHaveProperty("error");
    expect(parseEvidenceInventory(evidenceInventoryTemplate + "1,X,Value\u0000")).toHaveProperty("error");
    expect(parseEvidenceInventory(evidenceInventoryTemplate + "1,X," + "á".repeat(4001))).toHaveProperty("error");
  });

  it("caps the inventory and checks printable source labels", () => {
    expect(parseEvidenceInventory(evidenceInventoryTemplate + Array.from({ length: 51 }, (_, index) => `${index},X,Y`).join("\n")))
      .toHaveProperty("error", "Use up to 50 document rows per file.");
    expect(parseEvidenceInventory("x".repeat(256 * 1024 + 1))).toHaveProperty("error");
    expect(evidenceSourceLabel("QMS Águila", 80)).toBe(true);
    expect(evidenceSourceLabel("QMS\nname", 80)).toBe(false);
    expect(evidenceSourceLabel("x".repeat(81), 80)).toBe(false);
  });
});
