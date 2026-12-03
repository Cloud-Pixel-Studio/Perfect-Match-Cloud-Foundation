import { DocumentImportResponseError, GuideAccessError, verifyMigrationReviewScope } from "./guided-journey-data";
import type { CheckedSourceManifest } from "./document-migration-reconciliation";
import type { ProjectContext } from "./qms-projects";

const reviewPath = "/documents/import-reviews";
export const reviewPageSize = 20;
export const reviewLabels = { submitted: "Awaiting review", accepted: "Accepted", returned: "Returned" } as const;
type ReviewStatus = keyof typeof reviewLabels;
type Participant = "author" | "reviewer";
export type ReviewSummary = {
  id: string; unit_id: string; author_user_id: string; batch_id: string; manifest_sha256: string;
  status: ReviewStatus; submitted_at: string; reviewer_user_id: string | null; decided_at: string | null; reason: string | null;
};
type ReviewEntry = {
  source_system: string; source_id: string; source_revision: string; source_process: string;
  document_code: string; title: string; pdf_sha256: string | null; pdf_size: number | null;
};
export type ReviewView = ReviewSummary & {
  entries: (ReviewEntry & { document_id: string; revision_id: string })[];
  can_decide: boolean;
};
export type ReviewSubmission = {
  id: string; batch_id: string; manifest_sha256: string; entries: ReviewEntry[];
};
export type ReviewDecision = { status: "accepted" | "returned"; reason: string };

type Options = { method?: "POST"; body?: object; csrf?: string };
const uuid = (value: unknown): value is string => typeof value === "string" && /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(value);
const hash = (value: unknown): value is string => typeof value === "string" && /^[a-f\d]{64}$/.test(value);
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const str = (value: unknown, limit: number): value is string => typeof value === "string" && value.trim().length > 0 && Array.from(value).length <= limit;
const date = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));
const invalid = () => new Error("Migration review response could not be verified.");

function summary(value: unknown, context: ProjectContext): ReviewSummary {
  if (!object(value) || value.unit_id !== context.unitId || !uuid(value.id) || !uuid(value.author_user_id)
    || !uuid(value.batch_id) || !hash(value.manifest_sha256) || !date(value.submitted_at)
    || (value.status !== "submitted" && value.status !== "accepted" && value.status !== "returned")) throw invalid();
  const { id, unit_id, author_user_id, batch_id, manifest_sha256, submitted_at, status, reviewer_user_id, decided_at, reason } = value;
  if (status === "submitted" ? reviewer_user_id !== null || decided_at !== null || reason !== null
    : !uuid(reviewer_user_id) || reviewer_user_id === author_user_id || !date(decided_at) || !str(reason, 1000)) throw invalid();
  return { id, unit_id, author_user_id, batch_id, manifest_sha256, submitted_at, status,
    reviewer_user_id: reviewer_user_id as string | null, decided_at: decided_at as string | null, reason: reason as string | null };
}

function detail(value: unknown, context: ProjectContext, id: string, role: Participant): ReviewView {
  const review = summary(value, context);
  if (!object(value) || review.id !== id || !Array.isArray(value.entries) || !value.entries.length || value.entries.length > 50
    || typeof value.can_decide !== "boolean" || value.can_decide && (role === "author" || review.author_user_id === context.userId || review.status !== "submitted")
    || role === "author" && review.author_user_id !== context.userId) throw invalid();
  const entries = value.entries.map((row: unknown): ReviewView["entries"][number] => {
    if (!object(row) || !uuid(row.document_id) || !uuid(row.revision_id) || !str(row.source_system, 80)
      || !str(row.source_id, 120) || !str(row.source_revision, 60) || !str(row.source_process, 120)
      || !str(row.document_code, 40) || !str(row.title, 200)) throw invalid();
    const { pdf_sha256, pdf_size } = row;
    if (pdf_sha256 !== null && !hash(pdf_sha256)) throw invalid();
    if (pdf_sha256 === null ? pdf_size !== null : typeof pdf_size !== "number"
      || !Number.isSafeInteger(pdf_size) || pdf_size < 1 || pdf_size > 20 * 1024 * 1024) throw invalid();
    return { document_id: row.document_id, revision_id: row.revision_id, source_system: row.source_system,
      source_id: row.source_id, source_revision: row.source_revision, source_process: row.source_process,
      document_code: row.document_code, title: row.title,
      pdf_sha256, pdf_size: pdf_size as number | null };
  });
  if (new Set(entries.map(row => row.revision_id)).size !== entries.length
    || new Set(entries.map(row => row.source_id)).size !== entries.length) throw invalid();
  return { ...review, entries, can_decide: value.can_decide };
}

async function callReview(context: ProjectContext, role: Participant, path: string, options: Options, signal: AbortSignal, request: typeof fetch) {
  if (options.method && !/^[a-z0-9_-]{20,256}$/i.test(options.csrf ?? "")) throw new GuideAccessError(403);
  await verifyMigrationReviewScope(context, role, signal, request);
  signal.throwIfAborted();
  const response = await request("/api/identity" + path, {
    credentials: "include", cache: "no-store", signal, method: options.method,
    ...(options.method ? { headers: { "Content-Type": "application/json", "X-CSRF-Token": options.csrf! },
      body: JSON.stringify(options.body) } : {}),
  });
  signal.throwIfAborted();
  if (response.status !== 200 && !(options.method && response.status === 201)) throw new DocumentImportResponseError(response.status);
  if (response.headers.get("X-Tenant-ID") !== context.tenantId) throw new GuideAccessError(409);
  const data: unknown = await response.json();
  await verifyMigrationReviewScope(context, role, signal, request);
  signal.throwIfAborted();
  return data;
}

export function reviewSubmission(batchId: string, id: string, manifest: CheckedSourceManifest): ReviewSubmission {
  return { id, batch_id: batchId, manifest_sha256: manifest.sha256,
    entries: manifest.rows.map(({ pdf, ...row }) => ({ ...row, pdf_sha256: pdf?.sha256 ?? null, pdf_size: pdf?.size ?? null })) };
}

export async function submitMigrationReview(context: ProjectContext, submission: ReviewSubmission, csrf: string, signal: AbortSignal, request: typeof fetch = fetch) {
  const data = await callReview(context, "author", reviewPath, { method: "POST", csrf, body: { ...submission, unit_id: context.unitId } }, signal, request);
  const result = detail(data, context, submission.id, "author");
  if (result.batch_id !== submission.batch_id || result.manifest_sha256 !== submission.manifest_sha256
    || result.entries.length !== submission.entries.length) throw invalid();
  const actual = new Map(result.entries.map(entry => [entry.source_id, entry]));
  for (const entry of submission.entries) {
    const observed = actual.get(entry.source_id);
    if (!observed || (Object.keys(entry) as (keyof ReviewEntry)[]).some(field => entry[field] !== observed[field])) throw invalid();
  }
  return result;
}

export async function listMigrationReviews(context: ProjectContext, role: Participant, offset: number, batchId: string, signal: AbortSignal, request: typeof fetch = fetch) {
  if (batchId && !uuid(batchId)) throw new GuideAccessError(422);
  const query = new URLSearchParams({ unit_id: context.unitId, limit: String(reviewPageSize), offset: String(offset) });
  if (batchId) query.set("batch_id", batchId);
  const data = await callReview(context, role, `${reviewPath}?${query}`, {}, signal, request);
  if (!object(data) || !Array.isArray(data.items) || data.items.length > reviewPageSize || typeof data.has_more !== "boolean"
    || typeof data.can_review !== "boolean" || role === "reviewer" && !data.can_review) throw invalid();
  const items = data.items.map((item: unknown) => summary(item, context)).filter(item => role === "reviewer" || item.author_user_id === context.userId);
  if (new Set(items.map(item => item.id)).size !== items.length || batchId && items.some(item => item.batch_id !== batchId)) throw invalid();
  return { items, has_more: data.has_more };
}

export async function getMigrationReview(context: ProjectContext, role: Participant, id: string, signal: AbortSignal, request: typeof fetch = fetch) {
  if (!uuid(id)) throw new GuideAccessError(422);
  const data = await callReview(context, role, `${reviewPath}/${id}?unit_id=${context.unitId}`, {}, signal, request);
  // An author who also reviews can see the same record in the reviewer's register.
  return detail(data, context, id, role);
}

export async function decideMigrationReview(context: ProjectContext, id: string, command: ReviewDecision, csrf: string, signal: AbortSignal, request: typeof fetch = fetch) {
  if (!uuid(id)) throw new GuideAccessError(422);
  const data = await callReview(context, "reviewer", `${reviewPath}/${id}/decision?unit_id=${context.unitId}`, { method: "POST", csrf, body: command }, signal, request);
  const result = detail(data, context, id, "reviewer");
  if (result.reviewer_user_id !== context.userId || result.status !== command.status || result.reason !== command.reason) throw invalid();
  return result;
}
