import type { DocumentReconciliation } from "./document-migration-reconciliation";
import type { ImportFile } from "./guided-journey-data";

export const migrationPdfSelectionLimit = 10;

export async function migrationSha256(bytes: ArrayBuffer): Promise<string> {
  const result = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(result), byte => byte.toString(16).padStart(2, "0")).join("");
}

export type SelectedPdf = { file: File; sha256: string | null };

export const pdfPreviewLabels = {
  ready: "Ready to attach",
  present: "Matching PDF already accepted",
  invalid: "Choose a valid PDF of 20 MiB or less",
  unmatched: "File does not match a PDF in the manifest",
  ambiguous: "Same PDF is listed for multiple source records",
  duplicate: "Another selected file has the same content",
  mismatch: "Source and destination record details differ",
  blocked: "Destination revision cannot accept this file",
  conflict: "A different file already exists. It was kept",
  quarantined: "Matching PDF is quarantined",
  rejected: "Matching PDF was rejected by the scan",
  unconfirmed: "Upload not confirmed. Recheck before sending again",
} as const;

type State = keyof typeof pdfPreviewLabels;
export type PdfPreview = {
  selected: SelectedPdf;
  destination: DocumentReconciliation["rows"][number]["destination"];
  state: State;
};

export function pdfDestinationState(file: SelectedPdf, destination: ImportFile): State {
  if (destination.file_state === "missing") return destination.can_attach ? "ready" : "blocked";
  if (destination.sha256 !== file.sha256 || destination.size !== file.file.size) return "conflict";
  if (destination.file_state === "clean") return "present";
  return destination.file_state;
}

export function planMigrationPdfs(selected: SelectedPdf[], comparison: DocumentReconciliation): PdfPreview[] {
  const byContent = new Map<string, DocumentReconciliation["rows"]>();
  for (const row of comparison.rows) {
    const pdf = row.expected?.pdf;
    if (!pdf) continue;
    const key = `${pdf.size}:${pdf.sha256}`;
    const matches = byContent.get(key) ?? [];
    matches.push(row);
    byContent.set(key, matches);
  }

  const assigned = new Set<string>();
  return selected.map(file => {
    const state = (state: State, destination: PdfPreview["destination"] = null): PdfPreview => ({ selected: file, state, destination });
    if (!file.sha256) return state("invalid");
    const matches = byContent.get(`${file.file.size}:${file.sha256}`) ?? [];
    if (!matches.length) return state("unmatched");
    if (matches.length > 1) return state("ambiguous");
    const match = matches[0];
    const destination = match.destination;
    if (!destination || match.findings.some(finding => !["missing_pdf", "unaccepted_pdf", "pdf_contents_differ"].includes(finding))) {
      return state("mismatch");
    }
    if (assigned.has(destination.revision_id)) return state("duplicate", destination);
    assigned.add(destination.revision_id);
    return state(pdfDestinationState(file, destination), destination);
  });
}
