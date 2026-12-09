"use client";

import { RefreshCw } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

type Audit = { id: string; unit_id: string; row_version: number };
type Versions = {
  source_audit_version: number;
  independence_version: number;
  competence_version: number;
};
type Receipt = Versions & {
  id: string;
  audit_id: string;
  unit_id: string;
  reviewer_user_id: string;
  reviewer_name_snapshot: string;
  recorded_at: string;
};
type Summary = {
  audit_id: string;
  unit_id: string;
  audit_version: number;
  actor_user_id: string;
  latest_receipt: Receipt | null;
  current_assessments: Versions | null;
  blockers: string[];
  can_record: boolean;
};
const reasons: Record<string, string> = {
  plan_state: "Schedule the audit before confirming readiness.",
  program: "Approve or activate the linked audit program.",
  structured_plan: "Complete the scope, criteria and agenda.",
  team: "Confirm the lead assignment and active membership of the planned team.",
  independence: "Record an independence assessment for this plan version.",
  independent_signer: "The independent reviewer who recorded the current assessment confirms readiness.",
  execution_access: "Give each assigned auditor the required responsibilities for this unit.",
  competence: "Confirm each auditor’s competence with current, released evidence.",
  review_access: "Review and document access are required to verify preparation.",
};
const positiveInteger = (value: number) => Number.isSafeInteger(value) && value > 0;
const sameVersions = (a: Versions, b: Versions) =>
  a.source_audit_version === b.source_audit_version &&
  a.independence_version === b.independence_version && a.competence_version === b.competence_version;

function validVersions(value: Versions | null, audit: Audit, exact: boolean): value is Versions {
  return !!value && positiveInteger(value.source_audit_version) &&
    (exact ? value.source_audit_version === audit.row_version : value.source_audit_version <= audit.row_version) &&
    positiveInteger(value.independence_version) && positiveInteger(value.competence_version);
}
function validReceipt(value: Receipt | null, audit: Audit): value is Receipt {
  return validVersions(value, audit, false) && value.audit_id === audit.id && value.unit_id === audit.unit_id &&
    typeof value.id === "string" && typeof value.reviewer_user_id === "string" &&
    typeof value.reviewer_name_snapshot === "string" && !!value.reviewer_name_snapshot.trim() &&
    typeof value.recorded_at === "string" && Number.isFinite(Date.parse(value.recorded_at));
}

export function AuditReadinessConfirmation({ audit, actorId, reviewVersion, disabled, onBusyChange, onAccessChanged }: {
  audit: Audit;
  actorId: string;
  reviewVersion: number;
  disabled: boolean;
  onBusyChange: (busy: boolean) => void;
  onAccessChanged: (status: number) => void;
}) {
  const title = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const callbacks = useRef({ onBusyChange, onAccessChanged });
  const write = useRef<AbortController | null>(null);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [attested, setAttested] = useState(false);
  const { id, unit_id, row_version } = audit;
  const path = `/api/identity/internal-audits/audits/${id}/readiness`;

  useEffect(() => {
    callbacks.current = { onBusyChange, onAccessChanged };
  }, [onBusyChange, onAccessChanged]);

  useEffect(() => () => {
    if (write.current) {
      write.current.abort();
      write.current = null;
      callbacks.current.onBusyChange(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const currentAudit = { id, unit_id, row_version };
    void fetch(path, { cache: "no-store", signal: controller.signal }).then(async response => {
      if (controller.signal.aborted) return;
      if ([401, 403, 404].includes(response.status)) {
        callbacks.current.onAccessChanged(response.status);
        return;
      }
      if (response.status !== 200) throw new Error("Readiness unavailable");
      const value = await response.json() as Summary;
      if (controller.signal.aborted) return;
      if (!value || value.audit_id !== id || value.unit_id !== unit_id || value.audit_version !== row_version ||
          value.actor_user_id !== actorId || typeof value.can_record !== "boolean" ||
          (value.latest_receipt !== null && !validReceipt(value.latest_receipt, currentAudit)) ||
          (value.current_assessments !== null && !validVersions(value.current_assessments, currentAudit, true)) ||
          !Array.isArray(value.blockers) || value.blockers.some(code => typeof code !== "string") ||
          (value.can_record && (!value.current_assessments || value.current_assessments.independence_version !== reviewVersion || value.blockers.length))) {
        throw new Error("Mismatched readiness");
      }
      setSummary(value);
    }).catch(() => {
      if (!controller.signal.aborted) setError("Readiness could not be verified. Refresh to try again.");
    });
    return () => controller.abort();
  }, [actorId, id, path, refresh, reviewVersion, row_version, unit_id]);

  async function confirm() {
    const versions = summary?.current_assessments;
    if (disabled || write.current || !attested || !summary?.can_record || !versions) return;
    const controller = new AbortController();
    write.current = controller;
    setBusy(true);
    setError("");
    callbacks.current.onBusyChange(true);
    try {
      const cookie = document.cookie.split("; ").find(value => value.startsWith("pm_csrf="));
      const response = await fetch(path, {
        method: "POST", cache: "no-store", signal: controller.signal,
        headers: { "Content-Type": "application/json", "X-CSRF-Token": decodeURIComponent(cookie?.slice(8) ?? "") },
        body: JSON.stringify(versions),
      });
      if (controller.signal.aborted) return;
      if ([401, 403, 404].includes(response.status)) {
        setSummary(null);
        callbacks.current.onAccessChanged(response.status);
        return;
      }
      if (response.status === 409) {
        setError("The plan or its evidence changed. Refresh readiness before confirming again.");
        return;
      }
      if (response.status !== 201) throw new Error("Unconfirmed response");
      const receipt = await response.json() as Receipt;
      if (controller.signal.aborted) return;
      if (!validReceipt(receipt, audit) || receipt.reviewer_user_id !== actorId || !sameVersions(receipt, versions)) {
        throw new Error("Unconfirmed receipt");
      }
      setSummary({ ...summary, latest_receipt: receipt, can_record: false, blockers: ["already_recorded"] });
      setNotice("Readiness confirmation recorded.");
    } catch {
      if (!controller.signal.aborted) {
        setError("The confirmation could not be verified. Refresh readiness to check whether it was recorded.");
      }
    } finally {
      if (!controller.signal.aborted) {
        write.current = null;
        setBusy(false);
        setAttested(false);
        callbacks.current.onBusyChange(false);
        heading.current?.focus();
      }
    }
  }

  function reload() {
    setSummary(null);
    setAttested(false);
    setError("");
    setNotice("");
    setRefresh(value => value + 1);
  }

  const receipt = summary?.latest_receipt;
  const superseded = receipt && (receipt.source_audit_version !== row_version ||
    !!summary.current_assessments && !sameVersions(receipt, summary.current_assessments));
  const visibleBlockers = summary?.blockers.filter(code => code !== "already_recorded") ?? [];
  return <section className="ncr-read-section" aria-labelledby={title} aria-busy={(!summary && !error) || busy}>
    <div className="related-capas-heading">
      <h4 id={title} ref={heading} tabIndex={-1}>Readiness confirmation</h4>
      <button type="button" className="icon-button" aria-label="Refresh readiness" title="Refresh readiness"
        onClick={reload} disabled={disabled || busy}>
        <RefreshCw size={16} aria-hidden="true"/>
      </button>
    </div>
    <p>Confirm the plan and its current assessments. Execution starts in a separate step when available.</p>
    {error && <p role="alert" className="error-notice">{error}</p>}
    {notice && <p role="status" className="success-notice">{notice}</p>}
    {!summary && !error && <div className="related-capa-loading" role="status" aria-label="Loading readiness">
      <span aria-hidden="true"/>
    </div>}
    {receipt && <dl className="ncr-metadata">
      <div><dt>Last confirmation</dt><dd>{superseded ? "Earlier plan or assessments" : "Recorded"}</dd></div>
      <div><dt>Reviewer</dt><dd>{receipt.reviewer_name_snapshot}</dd></div>
      <div><dt>Plan version</dt><dd>{receipt.source_audit_version}</dd></div>
      <div><dt>Recorded</dt><dd>{new Date(receipt.recorded_at).toLocaleString()}</dd></div>
    </dl>}
    {summary && !receipt && !error && <p className="qms-history-caption">No readiness confirmation recorded.</p>}
    {visibleBlockers.length > 0 && <details className="ncr-timeline">
      <summary>What needs attention</summary>
      <ul>{visibleBlockers.map(code => <li key={code}>{reasons[code] ?? "Refresh to verify the preparation checks."}</li>)}</ul>
    </details>}
    {summary?.can_record && !error && <form onSubmit={event => { event.preventDefault(); void confirm(); }}>
      <fieldset className="ncr-editor-content" disabled={disabled || busy}>
        <label className="ncr-check"><input type="checkbox" checked={attested} onChange={event => setAttested(event.target.checked)} required/>
          I confirm the preparation of this audit plan.
        </label>
        <div className="ncr-form-actions">
          <button type="submit" className="primary-action compact-action" disabled={!attested}>Confirm plan readiness</button>
        </div>
      </fieldset>
    </form>}
  </section>;
}
