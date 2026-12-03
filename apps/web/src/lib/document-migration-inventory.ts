import type { GuideRecord, MigrationDestination } from "./guided-journey-data";

export const inventoryByteLimit = 256 * 1024;
const rowLimit = 500;

const fields = [
  { key: "source_id", label: "Source ID", limit: 120 },
  { key: "document_code", label: "Document code", limit: 40 },
  { key: "title", label: "Title", limit: 200 },
  { key: "source_revision", label: "Source revision", limit: 60 },
  { key: "source_process", label: "Source process", limit: 120 },
] as const;

type InventoryField = (typeof fields)[number]["key"];
export type InventoryRow = Record<InventoryField, string> & { number: number };
type ProcessMatch = "active" | "archived" | "ambiguous" | "missing" | "unchecked";
type DocumentMatch = "existing" | "no_unit_match" | "unchecked";

export function compareMigrationDestination(rows: InventoryRow[], destination: MigrationDestination) {
  const normalize = (code: string) => code.trim().toLowerCase();
  const documents = new Set(destination.documents.records.map(document => normalize(document.code)));
  const processes = new Map<string, GuideRecord[]>();
  for (const process of destination.processes.records) {
    const code = normalize(process.code);
    const previous = processes.get(code);
    if (previous) previous.push(process);
    else processes.set(code, [process]);
  }
  return rows.map(row => {
    const matches = processes.get(normalize(row.source_process)) ?? [];
    let process: ProcessMatch = destination.processes.limited ? "unchecked" : "missing";
    if (matches.length > 1) process = "ambiguous";
    else if (matches.length === 1) process = matches[0].state === "active" ? "active" : "archived";
    const document: DocumentMatch = documents.has(normalize(row.document_code)) ? "existing"
      : destination.documents.limited ? "unchecked" : "no_unit_match";
    return { ...row, process, document, needsReview: process !== "active" || document !== "no_unit_match" };
  });
}
type CsvRecord = { number: number; cells: string[] };
type InventoryIssue = { number: number; messages: string[] };

export type InventoryResult =
  | { error: string }
  | { total: number; valid: InventoryRow[]; issues: InventoryIssue[] };

export const inventoryTemplate = `${fields.map(({ key }) => key).join(",")}\r\n`;

export function readCsvRecords(text: string, maximumDataRows: number): CsvRecord[] | { error: string } {
  const records: CsvRecord[] = [];
  let record = 1;
  let value = "";
  let cells: string[] = [];
  let quoting: "plain" | "quoted" | "closed" = "plain";

  function finishCell() {
    cells.push(value);
    value = "";
    quoting = "plain";
  }

  function finishRecord() {
    finishCell();
    if (cells.length !== 1 || cells[0].trim()) records.push({ number: record, cells });
    cells = [];
    record += 1;
    return records.length <= maximumDataRows + 1;
  }

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quoting === "quoted") {
      if (character !== '"') value += character;
      else if (text[index + 1] === '"') {
        value += '"';
        index += 1;
      } else quoting = "closed";
      continue;
    }
    if (character === ",") finishCell();
    else if (character === "\n" || character === "\r") {
      if (!finishRecord()) return { error: `Use up to ${maximumDataRows} document rows per file.` };
      if (character === "\r" && text[index + 1] === "\n") index += 1;
    } else if (character === '"' && quoting === "plain" && value === "") quoting = "quoted";
    else if (quoting === "closed" || character === '"') {
      return { error: `Check CSV quoting in record ${record}.` };
    } else value += character;
  }

  if (quoting === "quoted") return { error: `Close the quoted field in record ${record}.` };
  if (!finishRecord()) return { error: `Use up to ${maximumDataRows} document rows per file.` };
  return records;
}

export function reviewDocumentInventory(csv: string): InventoryResult {
  if (new TextEncoder().encode(csv).length > inventoryByteLimit) {
    return { error: "Choose a CSV file of 256 KB or less." };
  }
  const records = readCsvRecords(csv.replace(/^\uFEFF/, ""), rowLimit);
  if (!Array.isArray(records)) return records;
  const [heading, ...rows] = records;
  const columns = heading?.cells.map(cell => cell.trim().toLowerCase()) ?? [];
  if (columns.length !== fields.length || fields.some(({ key }) => !columns.includes(key))) {
    return { error: "Use the five column headers from the template." };
  }
  if (!rows.length) return { error: "Add at least one document row below the headers." };

  const problems = new Map<number, Set<string>>();
  const sources = new Map<string, number>();
  const revisions = new Map<string, number>();
  const candidates: InventoryRow[] = [];

  function flag(number: number, message: string) {
    if (!problems.has(number)) problems.set(number, new Set());
    problems.get(number)?.add(message);
  }

  function checkDuplicate(seen: Map<string, number>, key: string, number: number, message: string) {
    const previous = seen.get(key);
    if (previous === undefined) seen.set(key, number);
    else {
      flag(previous, message);
      flag(number, message);
    }
  }

  for (const { number, cells } of rows) {
    if (cells.length !== fields.length) {
      flag(number, "Use one value for each of the five columns.");
      continue;
    }
    const row: InventoryRow = { number, source_id: "", document_code: "", title: "", source_revision: "", source_process: "" };
    for (const { key, label, limit } of fields) {
      const raw = cells[columns.indexOf(key)];
      const value = raw.trim();
      if (!value || value.length > limit || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(raw)) {
        flag(number, `${label} must contain 1–${limit} characters on one line.`);
      } else row[key] = value;
    }
    if (row.source_id) checkDuplicate(sources, row.source_id, number, "Source ID repeats in this file.");
    if (row.document_code && row.source_revision) {
      const key = JSON.stringify([row.document_code.toUpperCase(), row.source_revision.toUpperCase()]);
      checkDuplicate(revisions, key, number, "Document code and revision repeat in this file.");
    }
    candidates.push(row);
  }

  return {
    total: rows.length,
    valid: candidates.filter(row => !problems.has(row.number)),
    issues: rows.filter(row => problems.has(row.number)).map(({ number }) => ({
      number, messages: [...(problems.get(number) ?? [])],
    })),
  };
}
