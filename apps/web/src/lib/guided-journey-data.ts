export type GuideResource = "processes" | "documents" | "implementations" | "risks" | "nonconformities" | "capas" | "audits";
export type GuideUnit = { id: string; code: string; name: string };
export type GuideRecord = { id: string; code: string; name: string; state: string; qualified: boolean };
export type ResourceObservation = { kind: "loaded"; records: GuideRecord[]; limited: boolean } | { kind: "restricted" | "unavailable" };
export type GuideSnapshot = { tenantId: string; userId: string; unitId: string; fetchedAt: string; canReadContext: boolean; canCheckMigrationDestination: boolean; canImportDocuments: boolean; canReviewDocumentImports: boolean; canReadImportFiles: boolean; canImportEvidence: boolean; resources: Record<GuideResource, ResourceObservation> };
export class GuideAccessError extends Error {
  constructor(public status: number) { super("The guide context could not be verified."); this.name = "GuideAccessError"; }
}
export class DocumentImportResponseError extends GuideAccessError {}

export function isDocumentImportAccessLost(error: unknown) {
  return error instanceof GuideAccessError
    && (error.status === 401 || error.status === 403 || error.status === 409 && !(error instanceof DocumentImportResponseError));
}

type Context = { tenantId: string; userId: string; unitId: string };
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const uuid = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const label = (value: unknown, max: number): value is string => typeof value === "string" && value.trim().length > 0 && Array.from(value).length <= max;
const member = (value: unknown, choices: readonly string[]): value is string => typeof value === "string" && choices.includes(value);
const uniqueIds = (rows: { id: string }[]) => new Set(rows.map(row => row.id.toLowerCase())).size === rows.length;
const invalid = () => new GuideAccessError(409);
const unavailable = () => new Error("Guide data could not be verified.");
const documentCapabilities = ["documents.read", "documents.author", "documents.review", "documents.approve", "documents.release", "documents.obsolete"];
const contextCapabilities = ["context.read", "context.manage", "context.review"];
const migrationDestinationCapabilities = ["projects.read", "projects.manage", "processes.read", "documents.read"];
const documentImportCapabilities = [...migrationDestinationCapabilities, "documents.author"];
const documentImportReviewCapabilities = ["projects.read", "documents.review"];
const evidenceImportCapabilities = ["projects.manage", "control_instances.read", "control_instances.manage"];
const knownCapabilities = new Set([...documentCapabilities, ...contextCapabilities, "evidence.read", "evidence.create", "evidence.review", "processes.read", "processes.manage", "controls.read", "controls.manage", "control_instances.read", "control_instances.manage", "risks.read", "risks.manage", "risks.review", "ncr.read", "ncr.manage", "ncr.review", "capa.read", "capa.manage", "capa.review", "audits.read", "audits.manage", "audits.execute", "audits.review", "projects.read", "projects.manage",
  "customer_requirements.read", "customer_requirements.manage", "customer_requirements.review",
  "product_releases.read", "product_releases.manage", "product_releases.authorize",
  "design_development.read", "design_development.manage", "design_development.approve"]);

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException("The guide read was cancelled.", "AbortError");
}

async function read(path: string, signal: AbortSignal | undefined, request: typeof fetch, tenantHeader?: string): Promise<unknown> {
  checkAbort(signal);
  try {
    const response = await Promise.race([
      request(`/api/identity${path}`, { credentials: "include", cache: "no-store", signal }),
      new Promise<Response>((_, reject) => globalThis.setTimeout(() => reject(new Error("Guide request timed out.")), 10000)),
    ]);
    checkAbort(signal);
    if (response.status === 401 || response.status === 403) throw new GuideAccessError(response.status);
    if (!response.ok) throw unavailable();
    if (tenantHeader && response.headers.get("X-Tenant-ID") !== tenantHeader) throw invalid();
    const body: unknown = await response.json();
    checkAbort(signal);
    return body;
  } catch (cause) {
    checkAbort(signal);
    if (cause instanceof GuideAccessError) throw cause;
    if (cause instanceof Error && cause.name === "AbortError") throw new DOMException("The guide read was cancelled.", "AbortError");
    throw unavailable();
  } finally {
  }
}

async function checkIdentity(tenantId: string, userId: string | undefined, signal: AbortSignal | undefined, request: typeof fetch): Promise<string> {
  const identity = await read("/auth/me", signal, request);
  if (!object(identity) || !uuid(identity.id) || identity.current_tenant_id !== tenantId || (userId !== undefined && identity.id !== userId)) throw invalid();
  return identity.id;
}

function validUnit(value: unknown, tenantId: string): value is Record<string, unknown> & GuideUnit & { status: string } {
  return object(value) && uuid(value.id) && value.tenant_id === tenantId && label(value.code, 40) && label(value.name, 160)
    && member(value.status, ["active", "archived"]) && member(value.unit_type, ["site", "department", "team"]);
}

/** First page only: a full page is a lower bound, never an enterprise total. */
export async function loadGuideUnits(tenantId: string, signal?: AbortSignal, request: typeof fetch = fetch): Promise<{ units: GuideUnit[]; limited: boolean }> {
  checkAbort(signal);
  if (!uuid(tenantId)) throw invalid();
  const userId = await checkIdentity(tenantId, undefined, signal, request);
  const rows = await read("/organization/units?limit=100&offset=0", signal, request, tenantId);
  if (!Array.isArray(rows) || rows.length > 100 || !rows.every(row => validUnit(row, tenantId)) || !uniqueIds(rows)) throw invalid();
  await checkIdentity(tenantId, userId, signal, request);
  checkAbort(signal);
  return { units: rows.filter(row => row.status === "active").map(({ id, code, name }) => ({ id, code, name })), limited: rows.length === 100 };
}

const resources: { kind: GuideResource; path: string; allowed: (caps: Set<string>) => boolean }[] = [
  { kind: "processes", path: "/processes", allowed: caps => caps.has("processes.read") },
  { kind: "documents", path: "/documents", allowed: caps => documentCapabilities.some(cap => caps.has(cap)) },
  { kind: "implementations", path: "/control-instances", allowed: caps => caps.has("control_instances.read") && caps.has("controls.read") },
  { kind: "risks", path: "/risks", allowed: caps => caps.has("risks.read") },
  { kind: "nonconformities", path: "/nonconformities", allowed: caps => caps.has("ncr.read") },
  { kind: "capas", path: "/capas", allowed: caps => caps.has("capa.read") },
  { kind: "audits", path: "/internal-audits/audits", allowed: caps => caps.has("audits.read") },
];
const states: Record<GuideResource, readonly string[]> = {
  processes: ["active", "archived"], documents: ["draft", "active", "obsolete"],
  implementations: ["not_started", "in_progress", "evidence_required", "under_review", "implemented", "not_applicable"],
  risks: ["draft", "assessed", "action_required", "monitoring", "closed"],
  nonconformities: ["draft", "open", "containment", "investigation", "action_required", "verification", "closed", "cancelled"],
  capas: ["draft", "analysis", "action_planned", "implementation", "effectiveness_review", "effective", "closed", "cancelled"],
  audits: ["draft", "planned", "ready", "in_progress", "reporting", "completed", "cancelled"],
};

function record(value: unknown, kind: GuideResource, context: Context): GuideRecord {
  // The process and implementation response contracts omit tenant_id; unit_id is mandatory in every schema.
  const tenantRequired = kind !== "processes" && kind !== "implementations";
  if (!object(value) || !uuid(value.id) || value.unit_id !== context.unitId
    || (tenantRequired || "tenant_id" in value) && value.tenant_id !== context.tenantId
    || !label(value.code, kind === "implementations" ? 50 : 40)) throw unavailable();
  const name = kind === "documents" ? value.title : value.name;
  if (!label(name, kind === "documents" ? 200 : 160)) throw unavailable();
  const state = kind === "implementations" ? value.implementation_status : kind === "processes" || kind === "documents" ? value.status : value.state;
  if (!member(state, states[kind])) throw unavailable();
  let qualified = false;
  if (kind === "implementations") {
    if (!member(value.status, ["active", "archived"])) throw unavailable();
    qualified = state === "implemented" && value.status === "active";
  } else if (kind === "documents") {
    if (value.current_revision_id !== null && !uuid(value.current_revision_id)) throw unavailable();
    // Record metadata only: the reader does not inspect revision approval, file content or PDF safety.
    qualified = state === "active" && value.current_revision_id !== null;
  } else if (kind === "processes") qualified = state === "active";
  else if (kind !== "audits") qualified = state === "closed";
  // Audit execution is not implemented; a record never proves an executed audit or readiness.
  return { id: value.id, code: value.code, name, state: kind === "implementations" && value.status === "archived" ? `${state} (archived)` : state, qualified };
}

async function checkUnitAccess(context: Context, signal: AbortSignal | undefined, request: typeof fetch): Promise<Set<string>> {
  checkAbort(signal);
  if (![context.tenantId, context.userId, context.unitId].every(uuid)) throw invalid();
  await checkIdentity(context.tenantId, context.userId, signal, request);
  const unit = await read(`/organization/units/${context.unitId}`, signal, request);
  if (!validUnit(unit, context.tenantId) || unit.id !== context.unitId || unit.status !== "active") throw invalid();
  const access = await read(`/qms-access/effective?unit_id=${context.unitId}`, signal, request);
  if (!object(access) || access.unit_id !== context.unitId || !Array.isArray(access.capabilities)
    || !access.capabilities.every(cap => typeof cap === "string" && knownCapabilities.has(cap))
    || new Set(access.capabilities).size !== access.capabilities.length) throw invalid();
  return new Set<string>(access.capabilities);
}

type DestinationPage = { records: GuideRecord[]; limited: boolean };
export type MigrationDestination = { processes: DestinationPage; documents: DestinationPage };

async function readDestinationIndex(kind: "processes" | "documents", context: Context, signal: AbortSignal | undefined, request: typeof fetch): Promise<DestinationPage> {
  const limit = 100;
  const records: GuideRecord[] = [];
  const ids = new Set<string>();
  for (let offset = 0; offset < 1_000; offset += limit) {
    const payload = await read(`/${kind}?unit_id=${context.unitId}&limit=${limit}&offset=${offset}`, signal, request);
    if (!Array.isArray(payload) || payload.length > limit + (kind === "documents" ? 1 : 0)) throw unavailable();
    const page = payload.map(row => record(row, kind, context));
    if (!uniqueIds(page) || page.some(row => ids.has(row.id.toLowerCase()))) throw unavailable();
    for (const row of page.slice(0, limit)) {
      ids.add(row.id.toLowerCase());
      records.push(row);
    }
    if (kind === "documents" ? page.length <= limit : page.length < limit) return { records, limited: false };
  }
  return { records, limited: true };
}

/** Reads existing authorized indexes. No source-file fields are sent to either API. */
export async function loadMigrationDestination(context: Context, signal?: AbortSignal, request: typeof fetch = fetch): Promise<MigrationDestination> {
  const access = await checkUnitAccess(context, signal, request);
  if (!migrationDestinationCapabilities.every(cap => access.has(cap))) throw new GuideAccessError(403);
  const processes = await readDestinationIndex("processes", context, signal, request);
  const documents = await readDestinationIndex("documents", context, signal, request);
  const current = await checkUnitAccess(context, signal, request);
  if (!migrationDestinationCapabilities.every(cap => current.has(cap))) throw new GuideAccessError(403);
  return { processes, documents };
}

export const documentImportLimit = 50;
export const importedDocumentTypes = {
  policy: "Policy", procedure: "Procedure", work_instruction: "Work instruction", form: "Form",
  record_template: "Record template", manual: "Manual", other: "Other",
} as const;
export type ImportedDocumentType = keyof typeof importedDocumentTypes;
export type DocumentImportDraft = {
  batch_id: string;
  source_system: string;
  rows: { process_id: string; code: string; title: string; document_type: ImportedDocumentType;
    source_id: string; source_revision: string; source_process: string }[];
};
export type ImportReceipt = {
  batch_id: string;
  entries: { ordinal: number; source_system: string; source_id: string; source_revision: string;
    source_process: string; document_id: string; revision_id: string }[];
};

async function verifyImportAccess(context: Context, signal: AbortSignal, request: typeof fetch) {
  const capabilities = await checkUnitAccess(context, signal, request);
  if (!documentImportCapabilities.every(cap => capabilities.has(cap))) throw new GuideAccessError(403);
}

export async function verifyMigrationReviewScope(context: Context, role: "author" | "reviewer", signal: AbortSignal, request: typeof fetch) {
  const capabilities = await checkUnitAccess(context, signal, request);
  const required = role === "author" ? documentImportCapabilities : documentImportReviewCapabilities;
  if (!required.every(capability => capabilities.has(capability))) throw new GuideAccessError(403);
}

export async function requestDocumentImport(context: Context, command: { batchId: string } | { draft: DocumentImportDraft; csrf: string }, signal: AbortSignal, request: typeof fetch = fetch): Promise<ImportReceipt> {
  const draft = "draft" in command ? command.draft : null;
  const batchId = "batchId" in command ? command.batchId : command.draft.batch_id;
  if (!uuid(batchId)) throw new GuideAccessError(422);
  if ("csrf" in command && !/^[A-Za-z0-9_-]{20,256}$/.test(command.csrf)) throw new GuideAccessError(403);
  await verifyImportAccess(context, signal, request);
  checkAbort(signal);
  const path = "/api/identity/documents/import-batches";
  const response = await request("csrf" in command ? path : `${path}/${batchId}?unit_id=${context.unitId}`, {
    credentials: "include", cache: "no-store", signal,
    ...("csrf" in command ? { method: "POST", headers: { "Content-Type": "application/json", "X-CSRF-Token": command.csrf },
      body: JSON.stringify({ ...command.draft, unit_id: context.unitId }) } : {}),
  });
  checkAbort(signal);
  if (response.status !== 200 && (!draft || response.status !== 201)) throw new DocumentImportResponseError(response.status);
  const receipt: unknown = await response.json();
  if (!object(receipt) || receipt.batch_id !== batchId || receipt.unit_id !== context.unitId
    || !Array.isArray(receipt.entries) || !receipt.entries.length || receipt.entries.length > documentImportLimit
    || draft && receipt.entries.length !== draft.rows.length) throw unavailable();
  const entries: ImportReceipt["entries"] = receipt.entries.map((entry: unknown, index) => {
    const source = draft?.rows[index];
    if (!object(entry) || entry.ordinal !== index + 1 || !uuid(entry.document_id) || !uuid(entry.revision_id)
      || !label(entry.source_system, 80) || !label(entry.source_id, 120) || !label(entry.source_revision, 60)
      || !label(entry.source_process, 120) || source && (entry.source_system !== draft?.source_system
        || entry.source_id !== source.source_id || entry.source_revision !== source.source_revision
        || entry.source_process !== source.source_process)) throw unavailable();
    return { ordinal: index + 1, source_system: entry.source_system, source_id: entry.source_id,
      source_revision: entry.source_revision, source_process: entry.source_process, document_id: entry.document_id, revision_id: entry.revision_id };
  });
  if (new Set(entries.map(entry => entry.document_id)).size !== entries.length
    || new Set(entries.map(entry => entry.revision_id)).size !== entries.length) throw unavailable();
  await verifyImportAccess(context, signal, request);
  checkAbort(signal);
  return { batch_id: batchId, entries };
}

const importFileStates = ["missing", "quarantined", "clean", "rejected"] as const;
export const documentImportPdfLimit = 20 * 1024 * 1024;
export type ImportFile = {
  revision_id: string; code: string; title: string; file_state: typeof importFileStates[number];
  can_attach: boolean; sha256: string | null; size: number | null;
};

export async function loadDocumentImportFiles(context: Context, receipt: ImportReceipt, signal: AbortSignal, request: typeof fetch = fetch): Promise<ImportFile[]> {
  if (!uuid(receipt.batch_id)) throw invalid();
  await verifyImportAccess(context, signal, request);
  const data = await read(`/documents/import-batches/${receipt.batch_id}/files?unit_id=${context.unitId}`, signal, request);
  if (!object(data) || data.batch_id !== receipt.batch_id || data.unit_id !== context.unitId
    || !Array.isArray(data.files) || data.files.length !== receipt.entries.length) throw unavailable();
  const files = data.files.map((value: unknown, index): ImportFile => {
    const entry = receipt.entries[index];
    if (!object(value) || value.ordinal !== entry.ordinal || value.revision_id !== entry.revision_id
      || !label(value.code, 40) || !label(value.title, 200) || !member(value.file_state, importFileStates)
      || typeof value.can_attach !== "boolean" || value.can_attach && value.file_state !== "missing") throw unavailable();
    const { sha256, size } = value;
    if (value.file_state === "missing" ? sha256 !== null || size !== null
      : typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)
        || typeof size !== "number" || !Number.isSafeInteger(size) || size < 1) throw unavailable();
    return { revision_id: entry.revision_id, code: value.code, title: value.title,
      file_state: value.file_state as ImportFile["file_state"], can_attach: value.can_attach,
      sha256: sha256 as ImportFile["sha256"], size: size as ImportFile["size"] };
  });
  await verifyImportAccess(context, signal, request);
  return files;
}

export async function attachDocumentImportPdf(context: Context, entry: ImportReceipt["entries"][number], file: File, csrf: string, signal: AbortSignal, request: typeof fetch = fetch): Promise<void> {
  if (!uuid(entry.document_id) || !uuid(entry.revision_id)) throw invalid();
  if (!/^[A-Za-z0-9_-]{20,256}$/.test(csrf)) throw new GuideAccessError(403);
  await verifyImportAccess(context, signal, request);
  checkAbort(signal);
  const response = await request(`/api/identity/documents/${entry.document_id}/revisions/${entry.revision_id}/file`, {
    method: "PUT", credentials: "include", cache: "no-store", signal, body: file,
    headers: { "Content-Type": "application/pdf", "X-CSRF-Token": csrf },
  });
  checkAbort(signal);
  if (response.status !== 202) throw new DocumentImportResponseError(response.status);
}

export const evidenceControlPageSize = 50;
export type EvidenceImportBatch = {
  batch_id: string; control_instance_id: string; source_system: string;
  rows: { evidence_id: string; source_id: string; source_control: string; evidence_summary: string }[];
};
export type EvidenceImportReceipt = {
  batch_id: string; control_instance_id: string;
  entries: { ordinal: number; evidence_id: string; source_system: string; source_id: string; source_control: string }[];
};
export type EvidenceImportSlot = { id: string; name: string; sequence: number };

async function verifyEvidenceImportScope(context: Context, signal: AbortSignal, request: typeof fetch) {
  const caps = await checkUnitAccess(context, signal, request);
  if (!evidenceImportCapabilities.every(capability => caps.has(capability))) throw new GuideAccessError(403);
}

export async function loadEvidenceImportControls(context: Context, search: string, offset: number, signal: AbortSignal, request: typeof fetch = fetch) {
  await verifyEvidenceImportScope(context, signal, request);
  const query = new URLSearchParams({ unit_id: context.unitId, limit: String(evidenceControlPageSize), offset: String(offset), search });
  const data = await read(`/control-instances?${query}`, signal, request);
  if (!Array.isArray(data) || data.length > evidenceControlPageSize) throw unavailable();
  const rows = data.map(row => record(row, "implementations", context));
  if (!uniqueIds(rows) || rows.some(row => row.state.endsWith("(archived)"))) throw unavailable();
  await verifyEvidenceImportScope(context, signal, request);
  return { rows: rows.filter(row => row.state !== "not_applicable"), limited: rows.length === evidenceControlPageSize };
}

export async function loadEvidenceImportSlots(context: Context, instanceId: string, signal: AbortSignal, request: typeof fetch = fetch) {
  if (!uuid(instanceId)) throw invalid();
  await verifyEvidenceImportScope(context, signal, request);
  const data = await read(`/control-instance-evidence?instance_id=${instanceId}&limit=200`, signal, request);
  if (!Array.isArray(data) || data.length > 200 || !data.every(row => object(row)
    && row.control_instance_id === instanceId && uuid(row.id) && label(row.name, 160)
    && typeof row.sequence === "number" && Number.isSafeInteger(row.sequence) && row.sequence >= 0
    && typeof row.row_version === "number" && Number.isSafeInteger(row.row_version) && row.row_version >= 1
    && member(row.status, ["draft", "submitted", "accepted", "rejected"])
    && typeof row.evidence_summary === "string" && (row.document_id === null || uuid(row.document_id))
    && (row.document_revision_id === null || uuid(row.document_revision_id)))) throw unavailable();
  if (!uniqueIds(data as { id: string }[])) throw unavailable();
  await verifyEvidenceImportScope(context, signal, request);
  const eligible: EvidenceImportSlot[] = data.filter(row => row.status === "draft" && row.row_version === 1
    && row.evidence_summary === "" && row.document_id === null && row.document_revision_id === null)
    .map(({ id, name, sequence }) => ({ id, name, sequence }));
  return { eligible, limited: data.length === 200 };
}

export async function requestEvidenceImport(context: Context, command: { batchId: string } | { batch: EvidenceImportBatch; csrf: string }, signal: AbortSignal, request: typeof fetch = fetch): Promise<EvidenceImportReceipt> {
  const batchId = "batch" in command ? command.batch.batch_id : command.batchId;
  if (!uuid(batchId)) throw new GuideAccessError(422);
  if ("csrf" in command && !/^[A-Za-z0-9_-]{20,256}$/.test(command.csrf)) throw new GuideAccessError(403);
  await verifyEvidenceImportScope(context, signal, request);
  checkAbort(signal);
  const path = "/api/identity/control-instance-evidence/import-batches";
  const response = await request("batch" in command ? path : `${path}/${batchId}?unit_id=${context.unitId}`, {
    credentials: "include", cache: "no-store", signal,
    ...("batch" in command ? { method: "POST", headers: { "Content-Type": "application/json", "X-CSRF-Token": command.csrf },
      body: JSON.stringify({ ...command.batch, unit_id: context.unitId }) } : {}),
  });
  if (response.status !== 200 && (!("batch" in command) || response.status !== 201)) throw new DocumentImportResponseError(response.status);
  if (response.headers.get("X-Tenant-ID") !== context.tenantId) throw invalid();
  const data: unknown = await response.json();
  checkAbort(signal);
  if (!object(data) || data.batch_id !== batchId || data.unit_id !== context.unitId || !uuid(data.control_instance_id)
    || !Array.isArray(data.entries) || !data.entries.length || data.entries.length > documentImportLimit
    || ("batch" in command && (data.control_instance_id !== command.batch.control_instance_id || data.entries.length !== command.batch.rows.length))) throw unavailable();
  const entries: EvidenceImportReceipt["entries"] = data.entries.map((item: unknown, index) => {
    if (!object(item) || item.ordinal !== index + 1 || !uuid(item.evidence_id)
      || !label(item.source_system, 80) || !label(item.source_id, 120) || !label(item.source_control, 120)) throw unavailable();
    if ("batch" in command) {
      const expected = command.batch.rows[index];
      if (item.source_system !== command.batch.source_system || item.source_id !== expected.source_id
        || item.source_control !== expected.source_control || item.evidence_id !== expected.evidence_id) throw unavailable();
    }
    return { ordinal: index + 1, evidence_id: item.evidence_id, source_system: item.source_system,
      source_id: item.source_id, source_control: item.source_control };
  });
  if (new Set(entries.map(row => row.evidence_id.toLowerCase())).size !== entries.length
    || new Set(entries.map(row => row.source_id)).size !== entries.length
    || entries.some(row => row.source_system !== entries[0].source_system)) throw unavailable();
  await verifyEvidenceImportScope(context, signal, request);
  return { batch_id: batchId, control_instance_id: data.control_instance_id, entries };
}

/** Unit observations only. No record count completes a project, requirement or ISO assessment. */
export async function loadGuideSnapshot(context: Context, signal?: AbortSignal, request: typeof fetch = fetch): Promise<GuideSnapshot> {
  const caps = await checkUnitAccess(context, signal, request);
  const observations = {} as Record<GuideResource, ResourceObservation>;
  // Sequential reads stop immediately when access is revoked; no partial snapshot escapes.
  for (const resource of resources) {
    checkAbort(signal);
    if (!resource.allowed(caps)) { observations[resource.kind] = { kind: "restricted" }; continue; }
    try {
      const rows = await read(`${resource.path}?unit_id=${context.unitId}&limit=50&offset=0`, signal, request);
      // Documents return limit+1 as a pagination sentinel; validate it before trimming the display sample.
      const maxRows = resource.kind === "documents" ? 51 : 50;
      if (!Array.isArray(rows) || rows.length > maxRows) throw unavailable();
      const records = rows.map(row => record(row, resource.kind, context));
      if (!uniqueIds(records)) throw unavailable();
      observations[resource.kind] = { kind: "loaded", records: records.slice(0, 50), limited: rows.length >= 50 };
    } catch (cause) {
      checkAbort(signal);
      if (cause instanceof GuideAccessError || cause instanceof Error && cause.name === "AbortError") throw cause;
      observations[resource.kind] = { kind: "unavailable" };
    }
  }
  await checkIdentity(context.tenantId, context.userId, signal, request);
  checkAbort(signal);
  return { ...context, fetchedAt: new Date().toISOString(), canReadContext: caps.has("context.read"),
    canCheckMigrationDestination: migrationDestinationCapabilities.every(cap => caps.has(cap)),
    canImportDocuments: documentImportCapabilities.every(cap => caps.has(cap)),
    canReviewDocumentImports: documentImportReviewCapabilities.every(cap => caps.has(cap)), canReadImportFiles: caps.has("documents.read"),
    canImportEvidence: evidenceImportCapabilities.every(cap => caps.has(cap)), resources: observations };
}
