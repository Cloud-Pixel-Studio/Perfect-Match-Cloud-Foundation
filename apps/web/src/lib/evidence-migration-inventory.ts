import { inventoryByteLimit, readCsvRecords } from "./document-migration-inventory";
import { documentImportLimit, type EvidenceImportBatch } from "./guided-journey-data";

type EvidenceSource = Omit<EvidenceImportBatch["rows"][number], "evidence_id">;
const fields = ["source_id", "source_control", "evidence_summary"] as const;
export const evidenceInventoryTemplate = `${fields.join(",")}\r\n`;
export type EvidenceInventory = { rows: EvidenceSource[] } | { error: string };

const nonPrintable = /[\p{C}\p{Z}]/u;

export function evidenceSourceLabel(value: string, limit: number): boolean {
  return value.length > 0 && Array.from(value).length <= limit
    && !Array.from(value).some(char => char !== " " && nonPrintable.test(char));
}

export function parseEvidenceInventory(csv: string): EvidenceInventory {
  if (new TextEncoder().encode(csv).length > inventoryByteLimit) return { error: "Choose a CSV of 256 KB or less." };
  const records = readCsvRecords(csv.replace(/^\uFEFF/, ""), documentImportLimit);
  if (!Array.isArray(records)) return records;
  const [heading, ...rows] = records;
  const columns = heading?.cells.map(cell => cell.trim().toLowerCase()) ?? [];
  if (columns.length !== fields.length || fields.some(field => !columns.includes(field))) {
    return { error: "Use the three column headers from the evidence template." };
  }
  if (!rows.length) return { error: "Add at least one source evidence record." };
  const ids = new Set<string>();
  const result: EvidenceSource[] = [];
  for (const { cells, number } of rows) {
    if (cells.length !== fields.length) return { error: `Record ${number} must contain three columns.` };
    const [source_id, source_control, evidence_summary] = fields.map(field => cells[columns.indexOf(field)].trim());
    if (!evidenceSourceLabel(source_id, 120) || !evidenceSourceLabel(source_control, 120)) {
      return { error: `Record ${number} needs a source ID and control label of up to 120 characters each.` };
    }
    if (!evidence_summary || Array.from(evidence_summary).length > 4000
      || Array.from(evidence_summary).some(char => ![" ", "\r", "\n", "\t"].includes(char) && nonPrintable.test(char))) {
      return { error: `Record ${number} needs a valid evidence summary of up to 4,000 characters.` };
    }
    if (ids.has(source_id)) return { error: `Source ID repeats in record ${number}.` };
    ids.add(source_id);
    result.push({ source_id, source_control, evidence_summary });
  }
  return { rows: result };
}
