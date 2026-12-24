import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'csv-parse/sync';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  EvalDbHandles,
  EvalRequestRow,
  evaluateCaseRow,
  evaluateCsvFile,
  openEvalDbHandles,
} from '../evaluation/main.js';
import { resolveDefaultDatasetDir } from '../src/db/connections.js';

let datasetDir: string;
let db: EvalDbHandles;
let sampleReqs: Map<string, EvalRequestRow>;
let sampleOuts: Map<string, Record<string, string>>;

beforeAll(() => {
  datasetDir = resolveDefaultDatasetDir();
  db = openEvalDbHandles(datasetDir);
  const rawReqs = parse(
    fs.readFileSync(path.join(datasetDir, 'sample_marketing_requests.csv'), 'utf8'),
    { columns: true, skip_empty_lines: true }
  ) as Array<Record<string, string>>;
  sampleReqs = new Map(
    rawReqs.map((r) => [
      r.case_id,
      {
        case_id: r.case_id,
        campaign_id: r.campaign_id,
        question: r.question,
        as_of: r.as_of,
        decision_deadline: r.decision_deadline,
        budget_usd: Number(r.budget_usd),
        objective: r.objective as EvalRequestRow['objective'],
        success_event: r.success_event,
        outcome_value_usd: r.outcome_value_usd ? Number(r.outcome_value_usd) : null,
        incentive_cost_usd: r.incentive_cost_usd ? Number(r.incentive_cost_usd) : null,
        secondary_metric: r.secondary_metric,
        secondary_operator: r.secondary_operator as '<=' | '>=',
        secondary_limit_pct: Number(r.secondary_limit_pct),
      },
    ])
  );

  const rawOuts = parse(
    fs.readFileSync(path.join(datasetDir, 'sample_output.csv'), 'utf8'),
    { columns: true, skip_empty_lines: true }
  ) as Array<Record<string, string>>;
  sampleOuts = new Map(rawOuts.map((r) => [r.case_id, r]));
});

afterAll(() => {
  db.close();
});

describe('independent evaluator', () => {
  it('passes all 37 worked reference plans in sample_output.csv', () => {
    const verdicts = evaluateCsvFile(
      datasetDir,
      path.join(datasetDir, 'sample_marketing_requests.csv'),
      path.join(datasetDir, 'sample_output.csv')
    );
    expect(verdicts.length).toBe(37);
    const failures = verdicts.filter((v) => v.verdict !== 'PASS');
    expect(failures).toEqual([]);
  });

  it('catches budget reconciliation mismatch', () => {
    const req = sampleReqs.get('case_01')!;
    const bad = { ...sampleOuts.get('case_01')!, unallocated_budget_usd: '999' };
    const v = evaluateCaseRow(db, req, bad);
    expect(v.verdict).toBe('FAIL');
    expect(v.decision_ok).toBe(false);
    expect(v.issues.some((i) => i.includes('Budget mismatch'))).toBe(true);
  });

  it('catches secondary limit failure and ad_limits cap breach', () => {
    const req = sampleReqs.get('case_01')!;
    // ad_13 in scope_110 fails 10% uninstall limit (12%); ad_12 in scope_110 has cap $55
    const badSec = {
      ...sampleOuts.get('case_01')!,
      allocations_json: JSON.stringify([
        { ad_variant_id: 'ad_13', scope: { scope_id: 'scope_110' }, allocation_usd: 55 },
        { ad_variant_id: 'ad_13', scope: { scope_id: 'scope_29' }, allocation_usd: 110 },
      ]),
    };
    const vSec = evaluateCaseRow(db, req, badSec);
    expect(vSec.verdict).toBe('FAIL');
    expect(vSec.decision_ok).toBe(false);
    expect(vSec.issues.some((i) => i.includes('failing secondary limit'))).toBe(true);

    const badCap = {
      ...sampleOuts.get('case_01')!,
      allocations_json: JSON.stringify([
        { ad_variant_id: 'ad_12', scope: { scope_id: 'scope_110' }, allocation_usd: 70 },
        { ad_variant_id: 'ad_13', scope: { scope_id: 'scope_29' }, allocation_usd: 110 },
      ]),
      unallocated_budget_usd: '0',
    };
    const vCap = evaluateCaseRow(db, req, badCap);
    expect(vCap.verdict).toBe('FAIL');
    expect(vCap.decision_ok).toBe(false);
    expect(vCap.issues.some((i) => i.includes('exceeds ad_limit'))).toBe(true);
  });

  it('catches ineligible scope allocation and pending report treated as settled', () => {
    const req02 = sampleReqs.get('case_02')!;
    // scope_64 is ineligible in case_02
    const badScope = {
      ...sampleOuts.get('case_02')!,
      allocations_json: JSON.stringify([
        { ad_variant_id: 'ad_01', scope: { scope_id: 'scope_64' }, allocation_usd: 77 },
      ]),
      unallocated_budget_usd: '94',
    };
    const vScope = evaluateCaseRow(db, req02, badScope);
    expect(vScope.verdict).toBe('FAIL');
    expect(vScope.decision_ok).toBe(false);

    // case_01 delivery_04 (ad_12 in scope_29) is pending by as_of=2026-06-05
    const req01 = sampleReqs.get('case_01')!;
    const badPending = {
      ...sampleOuts.get('case_01')!,
      allocations_json: JSON.stringify([
        { ad_variant_id: 'ad_12', scope: { scope_id: 'scope_29' }, allocation_usd: 110 },
      ]),
      unallocated_budget_usd: '70',
    };
    const vPending = evaluateCaseRow(db, req01, badPending);
    expect(vPending.verdict).toBe('FAIL');
    expect(vPending.decision_ok).toBe(false);
  });

  it('catches post-cutoff evidence citations and fabricated source IDs', () => {
    const req = sampleReqs.get('case_01')!;
    const refs = JSON.parse(sampleOuts.get('case_01')!.evidence_refs_json) as Array<{
      source_id: string;
      detail: string;
    }>;
    // secondary-report_05 was published 2026-06-08 > as_of 2026-06-05!
    const badCutoff = {
      ...sampleOuts.get('case_01')!,
      evidence_refs_json: JSON.stringify([
        ...refs,
        { source_id: 'secondary-report_05', detail: 'Leaked post-cutoff report' },
        { source_id: 'invented_id_999', detail: 'Fabricated ID' },
      ]),
    };
    const v = evaluateCaseRow(db, req, badCutoff);
    expect(v.verdict).toBe('FAIL');
    expect(v.evidence_ok).toBe(false);
    expect(v.issues.some((i) => i.includes('secondary-report_05'))).toBe(true);
    expect(v.issues.some((i) => i.includes('invented_id_999'))).toBe(true);
  });

  it('catches inconsistent proposed test budget math and missing creative recs when requested', () => {
    const req = sampleReqs.get('case_636')!;
    const comps = JSON.parse(sampleOuts.get('case_636')!.comparisons_json) as Array<
      Record<string, unknown>
    >;
    comps[0].fits_budget = false; // should be true ($60 >= $50)
    const badTest = {
      ...sampleOuts.get('case_636')!,
      comparisons_json: JSON.stringify(comps),
    };
    const v = evaluateCaseRow(db, req, badTest);
    expect(v.verdict).toBe('FAIL');
    expect(v.reasoning_ok).toBe(false);
    expect(v.issues.some((i) => i.includes('fits_budget'))).toBe(true);

    const badMissingCreative = {
      ...sampleOuts.get('case_636')!,
      creative_recommendations_json: '[]',
    };
    const vCr = evaluateCaseRow(db, req, badMissingCreative);
    expect(vCr.verdict).toBe('FAIL');
    expect(vCr.reasoning_ok).toBe(false);
    expect(vCr.issues.some((i) => i.includes('creative_recommendations_json is empty'))).toBe(true);
  });
});
