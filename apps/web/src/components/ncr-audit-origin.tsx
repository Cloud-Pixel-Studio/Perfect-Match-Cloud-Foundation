"use client";

import { useEffect, useState } from "react";

type AuditOrigin = {
  title: string;
  criterion_reference: string;
  source_result_version: number;
  withdrawn_at: string | null;
};

export function NCRAuditOrigin({ ncrId }: { ncrId: string }) {
  const [origin, setOrigin] = useState<AuditOrigin | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void fetch(`/api/identity/nonconformities/${ncrId}/audit-origin`, {
      cache: "no-store", signal: controller.signal,
    }).then(async response => {
      if ([401, 403, 404].includes(response.status)) return null;
      if (!response.ok) throw new Error("Audit origin unavailable");
      return await response.json() as AuditOrigin | null;
    }).then(row => {
      if (!controller.signal.aborted) setOrigin(row);
    }).catch(() => {
      if (!controller.signal.aborted) setUnavailable(true);
    });
    return () => controller.abort();
  }, [ncrId, attempt]);

  if (unavailable) return <div className="ncr-read-section">
    <p role="alert">Audit origin could not be loaded.</p>
    <button className="secondary-action compact-action" type="button" onClick={() => {
      setUnavailable(false);
      setAttempt(value => value + 1);
    }}>Retry audit origin</button>
  </div>;
  if (!origin) return null;

  return <section className="ncr-read-section">
    <h4>Audit origin</h4>
    <dl className="ncr-metadata">
      <div><dt>Finding</dt><dd>{origin.title}{origin.withdrawn_at && <small>Withdrawn finding</small>}</dd></div>
      <div><dt>Criterion</dt><dd>{origin.criterion_reference}</dd></div>
      <div><dt>Execution result</dt><dd>Version {origin.source_result_version}</dd></div>
    </dl>
  </section>;
}
