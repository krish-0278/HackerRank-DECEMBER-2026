import fs from 'node:fs';
import { OutputRow } from '../engine/pipeline.js';

export const OUTPUT_CSV_HEADERS = [
  'case_id',
  'allocations_json',
  'unallocated_budget_usd',
  'decision_metrics_json',
  'creative_recommendations_json',
  'comparisons_json',
  'evidence_refs_json',
  'rationale',
] as const;

function escapeCsvCell(value: string): string {
  // Normalize any newlines inside rationale to spaces for clean single-line CSV records
  const clean = value.replace(/\r?\n/g, ' ');
  if (/[",\r\n]/.test(clean)) {
    return `"${clean.replace(/"/g, '""')}"`;
  }
  return clean;
}

export function formatOutputRowCsvLine(row: OutputRow): string {
  const cells = [
    row.case_id,
    JSON.stringify(row.allocations_json),
    String(row.unallocated_budget_usd),
    JSON.stringify(row.decision_metrics_json),
    JSON.stringify(row.creative_recommendations_json),
    JSON.stringify(row.comparisons_json),
    JSON.stringify(row.evidence_refs_json),
    row.rationale,
  ];
  return cells.map(escapeCsvCell).join(',');
}

export function writeOutputCsv(outputPath: string, rows: OutputRow[]): void {
  const lines = [OUTPUT_CSV_HEADERS.join(','), ...rows.map(formatOutputRowCsvLine)];
  // UTF-8 with LF line endings per SUBMISSION.md
  fs.writeFileSync(outputPath, lines.join('\n') + '\n', 'utf8');
}
