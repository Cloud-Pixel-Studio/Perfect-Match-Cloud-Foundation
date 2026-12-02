"use client";

import { useRef, useState, type ChangeEvent } from "react";
import { inventoryByteLimit, inventoryTemplate, reviewDocumentInventory, type InventoryResult } from "../lib/document-migration-inventory";

const previewLimit = 8;

export function DocumentMigrationPreflight() {
  const [result, setResult] = useState<InventoryResult | null>(null);
  const [reading, setReading] = useState(false);
  const currentRead = useRef(0);

  async function chooseFile(event: ChangeEvent<HTMLInputElement>) {
    const selection = ++currentRead.current;
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    setResult(null);
    if (!file) return;
    if (!file.name.toLowerCase().endsWith(".csv") || file.size > inventoryByteLimit) {
      setReading(false);
      setResult({ error: "Choose a CSV file of 256 KB or less." });
      return;
    }

    setReading(true);
    let reviewed: InventoryResult;
    try {
      const data = await file.arrayBuffer();
      const csv = new TextDecoder("utf-8", { fatal: true }).decode(data);
      reviewed = reviewDocumentInventory(csv);
    } catch {
      reviewed = { error: "Read the file again or save it as UTF-8 CSV." };
    }
    if (currentRead.current === selection) {
      setResult(reviewed);
      setReading(false);
    }
  }

  return <section className="guide-inventory cc-card cc-form" aria-labelledby="document-inventory-heading">
    <h5 id="document-inventory-heading">Check a document inventory</h5>
    <p id="document-inventory-help">Use a UTF-8 CSV with up to 500 rows and a 256 KB limit. The preview stays in this browser until you clear it or leave the step.</p>
    <div className="cc-actions">
      <a className="secondary-action compact-action" download="document-migration-template.csv"
        href={`data:text/csv;charset=utf-8,${encodeURIComponent(inventoryTemplate)}`}>Download CSV template</a>
      {(result || reading) && <button className="secondary-action compact-action" type="button" onClick={() => {
        currentRead.current += 1;
        setReading(false);
        setResult(null);
      }}>Clear preview</button>}
    </div>
    <label htmlFor="document-inventory-file">Document inventory CSV</label>
    <input id="document-inventory-file" type="file" accept=".csv,text/csv" aria-describedby="document-inventory-help" onChange={chooseFile} />
    {reading && <p role="status">Checking inventory…</p>}
    {result && ("error" in result ? <p className="denied-state" role="alert">{result.error}</p> : <>
      <p role="status">{result.total} rows checked · {result.valid.length} valid · {result.issues.length} need attention</p>
      {result.issues.length > 0 && <ul aria-label="Inventory issues">{result.issues.slice(0, previewLimit).map(issue => (
        <li key={issue.number}><strong>Record {issue.number}</strong> · {issue.messages.join(" ")}</li>
      ))}</ul>}
      {result.valid.length > 0 && <ul aria-label="Valid inventory rows">{result.valid.slice(0, previewLimit).map(row => (
        <li key={row.number}><strong>{row.document_code} · {row.source_revision}</strong> · {row.title}
          <small>Source {row.source_id} · Process {row.source_process}</small></li>
      ))}</ul>}
      {(result.issues.length > previewLimit || result.valid.length > previewLimit) && <p>Showing the first {previewLimit} entries in each list.</p>}
      <p>File structure and duplicates checked. Matching records to this company and importing files or approval history require separate steps.</p>
    </>)}
  </section>;
}
