"use client";

import { useEffect, useState } from "react";

export type Scoped = { id: string; tenant_id: string };
export type Evidence = Scoped & { document_id: string; code: string; title: string; revision: string };
export type EvidenceReference = {
  document_id: string; revision_id: string; document_code: string; document_title: string; document_revision: string;
};
export type Course = Scoped & {
  code: string; title: string; description: string; row_version: number; status: "active" | "archived";
};
export type Page<T> = { items: T[]; has_more: boolean };
type Loaded<P> = { key: string; page?: P; error?: boolean; status?: number };
export const size = 25;

export function TrainingReadError({ subject, status, retry }: { subject: string; status?: number; retry: () => void }) {
  return <div className="cc-card cc-form" role="alert">
    <strong>{status === 401 ? "Session expired" : status === 403 ? "Access required" : `${subject} could not be verified`}</strong>
    <button type="button" className="secondary-action compact-action training-retry" onClick={retry}>Retry</button>
  </div>;
}

export function EvidenceLink({ evidence }: { evidence: EvidenceReference }) {
  const documentId = encodeURIComponent(evidence.document_id);
  const revisionId = encodeURIComponent(evidence.revision_id);
  return <a className="cc-secondary" href={`/api/identity/documents/${documentId}/revisions/${revisionId}/file`}>
    Download evidence · {evidence.document_code} · {evidence.document_title} · Rev. {evidence.document_revision}
  </a>;
}

export async function scoped<T>(path: string, tenantId: string, signal: AbortSignal, options?: RequestInit): Promise<T> {
  const result = await fetch(`/api/identity${path}`, { credentials: "include", cache: "no-store", ...options, signal });
  if (!result.ok) throw result.status;
  if (result.headers.get("X-Tenant-ID") !== tenantId) throw new Error("Unexpected company");
  return result.json() as Promise<T>;
}

export function usePage<T extends Pick<Scoped, "tenant_id">, P extends Page<T> = Page<T>>(tenantId: string, path: string | null, revision: number) {
  const [loaded, setLoaded] = useState<Loaded<P> | null>(null);
  const key = `${tenantId}:${path}:${revision}`;
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function load(url: string) {
      try {
        const page = await scoped<P>(url, tenantId, signal);
        if (!Array.isArray(page.items) || page.items.some(row => row.tenant_id !== tenantId)) {
          throw new Error("Unexpected company");
        }
        if (!signal.aborted) setLoaded({ key, page });
      } catch (cause) {
        if (!signal.aborted) setLoaded({ key, error: true, status: typeof cause === "number" ? cause : undefined });
      }
    }
    void load(path);
    return () => controller.abort();
  }, [key, path, tenantId]);
  return path && loaded?.key === key ? loaded : null;
}

export function Pagination({ offset, hasMore, pending, onChange }: {
  offset: number; hasMore?: boolean; pending: boolean; onChange: (value: number) => void;
}) {
  if (!offset && !hasMore) return null;
  return <nav className="cc-actions" aria-label="Result pages">
    <button className="cc-secondary" type="button" disabled={pending || !offset} onClick={() => onChange(offset - size)}>Previous</button>
    <button className="cc-secondary" type="button" disabled={pending || !hasMore || offset + size > 100000} onClick={() => onChange(offset + size)}>Next</button>
  </nav>;
}
