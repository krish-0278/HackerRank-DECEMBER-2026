import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'csv-parse/sync';
import {
  MarketingRequest,
  ObjectiveSchema,
  SecondaryOperatorSchema,
} from '../types.js';

interface RawRequestRow {
  case_id: string;
  campaign_id: string;
  question: string;
  as_of: string;
  decision_deadline: string;
  budget_usd: string;
  objective: string;
  success_event: string;
  outcome_value_usd: string;
  incentive_cost_usd: string;
  secondary_metric: string;
  secondary_operator: string;
  secondary_limit_pct: string;
}

function parseOptionalNumber(raw: string | undefined): number | null {
  if (raw === undefined || raw === null || raw.trim() === '') return null;
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    throw new Error(`Invalid numeric value: "${raw}"`);
  }
  return num;
}

export function loadRequestsCsv(csvPath: string): MarketingRequest[] {
  const raw = fs.readFileSync(csvPath, 'utf8');
  const records = parse(raw, {
    columns: true,
    skip_empty_lines: true,
    trim: false,
  }) as RawRequestRow[];

  return records.map((r) => ({
    case_id: r.case_id.trim(),
    campaign_id: r.campaign_id.trim(),
    question: r.question,
    as_of: r.as_of.trim(),
    decision_deadline: r.decision_deadline.trim(),
    budget_usd: Number(r.budget_usd),
    objective: ObjectiveSchema.parse(r.objective.trim()),
    success_event: r.success_event.trim(),
    outcome_value_usd: parseOptionalNumber(r.outcome_value_usd),
    incentive_cost_usd: parseOptionalNumber(r.incentive_cost_usd),
    secondary_metric: r.secondary_metric.trim(),
    secondary_operator: SecondaryOperatorSchema.parse(r.secondary_operator.trim()),
    secondary_limit_pct: Number(r.secondary_limit_pct),
  }));
}

export function loadAllRequestsMap(datasetDir: string): Map<string, MarketingRequest> {
  const map = new Map<string, MarketingRequest>();
  for (const filename of ['sample_marketing_requests.csv', 'marketing_requests.csv']) {
    const fullPath = path.join(datasetDir, filename);
    if (!fs.existsSync(fullPath)) continue;
    for (const req of loadRequestsCsv(fullPath)) {
      map.set(req.case_id, req);
    }
  }
  return map;
}
