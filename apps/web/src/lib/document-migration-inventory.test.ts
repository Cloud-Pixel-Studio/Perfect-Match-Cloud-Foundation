import { describe, expect, it } from "vitest";
import { inventoryByteLimit, inventoryTemplate, reviewDocumentInventory } from "./document-migration-inventory";

describe("reviewDocumentInventory", () => {
  it("accepts BOM, reordered headers, accents, commas and escaped quotes", () => {
    expect(reviewDocumentInventory('\uFEFFtitle,source_id,source_revision,source_process,document_code\r\n"Medición, control ""A""",S1,R1,P1,DOC-01\r\n')).toEqual({
      total: 1, issues: [], valid: [{ number: 2, document_code: "DOC-01", source_id: "S1", source_revision: "R1", source_process: "P1", title: 'Medición, control "A"' }],
    });
  });

  it("flags every duplicate source ID and case-insensitive document revision", () => {
    const csv = inventoryTemplate + "S1,DOC,First,A,P1\nS1,DOC,Next,B,P1\nS2,doc,Repeated,A,P1\nS3,DOC,Allowed,C,P1";
    const review = reviewDocumentInventory(csv);
    expect(review).toMatchObject({ total: 4, valid: [{ source_id: "S3" }], issues: [
      { number: 2, messages: ["Source ID repeats in this file.", "Document code and revision repeat in this file."] },
      { number: 3, messages: ["Source ID repeats in this file."] },
      { number: 4, messages: ["Document code and revision repeat in this file."] },
    ] });
  });

  it("flags missing, oversized, multiline and uneven rows", () => {
    const csv = inventoryTemplate + `S1,${"D".repeat(41)},"First\nSecond",A,\nS2,D2,A,P1\n\nS3,D3,Valid,A,P1\n`;
    expect(reviewDocumentInventory(csv)).toMatchObject({ total: 3, valid: [{ number: 5 }], issues: [
      { number: 2, messages: ["Document code must contain 1–40 characters on one line.", "Title must contain 1–200 characters on one line.", "Source process must contain 1–120 characters on one line."] },
      { number: 3, messages: ["Use one value for each of the five columns."] },
    ] });
  });

  it.each(['S1,D,"Unclosed,A,P1', 'S1,D,"Title"x,A,P1', 'S1,D,Bad"Quote,A,P1'])("rejects malformed CSV quoting: %s", row => {
    expect(reviewDocumentInventory(inventoryTemplate + row)).toMatchObject({ error: expect.stringContaining("record 2") });
  });

  it("requires unique headers and at least one document", () => {
    expect(reviewDocumentInventory("source_id,source_id,title,source_revision,source_process\n")).toMatchObject({ error: expect.stringContaining("column headers") });
    expect(reviewDocumentInventory(inventoryTemplate)).toMatchObject({ error: expect.stringContaining("at least one") });
  });

  it("bounds the number of document rows and counts bytes, not just characters", () => {
    const rows = Array.from({ length: 501 }, (_, i) => `S${i},D${i},Title,A,P`).join("\n");
    expect(reviewDocumentInventory(inventoryTemplate + rows)).toEqual({ error: "Use up to 500 document rows per file." });
    expect(reviewDocumentInventory("é".repeat(inventoryByteLimit / 2 + 1))).toEqual({ error: "Choose a CSV file of 256 KB or less." });
  });
});
