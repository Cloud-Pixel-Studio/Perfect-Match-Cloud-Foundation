import { inventoryByteLimit, readCsvRecords } from "./document-migration-inventory";
import { documentImportLimit, type ImportFile, type ImportReceipt } from "./guided-journey-data";
import type { ProjectContext } from "./qms-projects";

const textColumns = {
  source_system: 80, source_id: 120, source_revision: 60, source_process: 120, document_code: 40, title: 200,
} as const;
const columns = [...Object.keys(textColumns), "pdf_sha256", "pdf_size"];
export const sourceManifestTemplate = `${columns.join(",")}\r\n`;

type SourceRow = Record<keyof typeof textColumns, string> & {
  pdf: { sha256: string; size: number } | null;
};
export type SourceManifest = { rows: SourceRow[] } | { error: string };
export type CheckedSourceManifest = { rows: SourceRow[]; sha256: string };

export function parseSourceManifest(csv: string): SourceManifest {
  if (new TextEncoder().encode(csv).length > inventoryByteLimit) return { error: "Choose a CSV of 256 KB or less." };
  const records = readCsvRecords(csv.replace(/^\uFEFF/, ""), documentImportLimit);
  if (!Array.isArray(records)) return records;
  const [heading, ...rows] = records;
  const headings = heading?.cells.map(cell => cell.trim().toLowerCase()) ?? [];
  if (headings.length !== columns.length || columns.some(column => !headings.includes(column))) {
    return { error: "Use all eight columns in the source manifest template." };
  }
  if (!rows.length) return { error: "Add at least one document from this batch to the manifest." };

  const sourceRows: SourceRow[] = [];
  const ids = new Set<string>();
  for (const { number, cells } of rows) {
    if (cells.length !== columns.length) return { error: `Record ${number} must contain eight columns.` };
    const fields: SourceRow = { source_system: "", source_id: "", source_revision: "", source_process: "", document_code: "", title: "", pdf: null };
    for (const column of Object.keys(textColumns) as (keyof typeof textColumns)[]) {
      const raw = cells[headings.indexOf(column)];
      const value = raw.trim();
      if (!value || Array.from(value).length > textColumns[column] || /[\p{C}\p{Zl}\p{Zp}]/u.test(raw)) {
        return { error: `Check ${column} in record ${number}.` };
      }
      fields[column] = value;
    }
    if (ids.has(fields.source_id)) return { error: `Source ID repeats in record ${number}.` };
    ids.add(fields.source_id);
    const sha256 = cells[headings.indexOf("pdf_sha256")].trim().toLowerCase();
    const size = cells[headings.indexOf("pdf_size")].trim();
    if (sha256 || size) {
      const bytes = Number(size);
      if (!/^[a-f0-9]{64}$/.test(sha256) || !/^[1-9]\d*$/.test(size) || !Number.isSafeInteger(bytes)) {
        return { error: `Use both a SHA-256 hash and the PDF size in bytes in record ${number}.` };
      }
      fields.pdf = { sha256, size: bytes };
    }
    sourceRows.push(fields);
  }
  return { rows: sourceRows };
}

export const reconciliationLabels = {
  missing_from_batch: "Source record missing from the batch",
  not_listed_in_manifest: "Imported record absent from the source manifest",
  source_system_differs: "Source system differs",
  source_revision_differs: "Source revision differs",
  source_process_differs: "Source process differs",
  document_code_differs: "Document code differs",
  title_differs: "Document title differs",
  missing_pdf: "Expected PDF is missing",
  unexpected_pdf: "The manifest declares no PDF",
  unaccepted_pdf: "Destination PDF has not passed the scan",
  pdf_contents_differ: "Destination PDF size or SHA-256 differs",
} as const;

type Finding = keyof typeof reconciliationLabels;
type DestinationRow = ImportReceipt["entries"][number] & ImportFile;
type ReconciledRow = {
  source_id: string;
  expected: SourceRow | null;
  destination: DestinationRow | null;
  findings: Finding[];
};

function compareRecord(expected: SourceRow, actual: DestinationRow): Finding[] {
  const findings: Finding[] = [];
  if (expected.source_system !== actual.source_system) findings.push("source_system_differs");
  if (expected.source_revision !== actual.source_revision) findings.push("source_revision_differs");
  if (expected.source_process !== actual.source_process) findings.push("source_process_differs");
  if (expected.document_code !== actual.code) findings.push("document_code_differs");
  if (expected.title !== actual.title) findings.push("title_differs");
  if (expected.pdf === null && actual.file_state !== "missing") findings.push("unexpected_pdf");
  if (expected.pdf !== null && actual.file_state === "missing") findings.push("missing_pdf");
  if (actual.file_state === "rejected" || actual.file_state === "quarantined") findings.push("unaccepted_pdf");
  if (expected.pdf !== null && actual.file_state !== "missing"
    && (expected.pdf.sha256 !== actual.sha256 || expected.pdf.size !== actual.size)) findings.push("pdf_contents_differ");
  return findings;
}

export function reconcileDocumentBatch(context: ProjectContext, receipt: ImportReceipt, files: ImportFile[], manifest: CheckedSourceManifest, observedAt: string) {
  if (files.length !== receipt.entries.length || receipt.entries.some((entry, index) => entry.revision_id !== files[index].revision_id)) {
    throw new Error("File status does not cover the selected batch.");
  }
  const destination = new Map(receipt.entries.map((entry, index) => [entry.source_id, { ...entry, ...files[index] }]));
  if (destination.size !== receipt.entries.length) throw new Error("Source identities in the receipt are ambiguous.");
  const rows: ReconciledRow[] = manifest.rows.map(expected => {
    const target = destination.get(expected.source_id) ?? null;
    destination.delete(expected.source_id);
    return { source_id: expected.source_id, expected, destination: target,
      findings: target ? compareRecord(expected, target) : ["missing_from_batch"] };
  });
  for (const [source_id, target] of destination) rows.push({
    source_id, expected: null, destination: target, findings: ["not_listed_in_manifest"],
  });
  const matched = rows.filter(row => row.findings.length === 0).length;
  return {
    schema: "document-migration-reconciliation/v1" as const,
    observed_at: observedAt,
    tenant_id: context.tenantId,
    unit_id: context.unitId,
    compared_by_user_id: context.userId,
    batch_id: receipt.batch_id,
    source_manifest_sha256: manifest.sha256,
    summary: { source: manifest.rows.length, imported: files.length, matched, needs_review: rows.length - matched },
    rows,
  };
}
export type DocumentReconciliation = ReturnType<typeof reconcileDocumentBatch>;
