import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'csv-parse/sync';
import { resolveDefaultDatasetDir } from '../db/connections.js';

function normJson<T>(raw: string): T {
  return JSON.parse(raw) as T;
}

function main() {
  const datasetDir = resolveDefaultDatasetDir();
  const repoRoot = path.resolve(datasetDir, '..');
  const expectedPath = path.join(datasetDir, 'sample_output.csv');
  const genPath = process.argv[2]
    ? path.resolve(process.argv[2])
    : path.join(repoRoot, 'code', '.cache', 'sample_generated.csv');

  const expectedRows = parse(fs.readFileSync(expectedPath, 'utf8'), {
    columns: true,
    skip_empty_lines: true,
  }) as Array<Record<string, string>>;
  const genRows = parse(fs.readFileSync(genPath, 'utf8'), {
    columns: true,
    skip_empty_lines: true,
  }) as Array<Record<string, string>>;

  const genByCase = new Map(genRows.map((r) => [r.case_id, r]));

  const stats = {
    total: expectedRows.length,
    allocExact: 0,
    unallocExact: 0,
    metricsCountAndStatusExact: 0,
    analyzedCompMatch: 0,
    analyzedCompTotal: 0,
    proposedCompPresentMatch: 0,
    proposedCompTotal: 0,
    proposedBudgetFieldsMatch: 0,
    proposedBudgetFieldsTotal: 0,
    creativePresentMatch: 0,
    creativeTotal: 0,
    evidenceIdsOverlapAvg: 0,
  };

  const failures: string[] = [];

  for (const exp of expectedRows) {
    const got = genByCase.get(exp.case_id);
    if (!got) {
      failures.push(`${exp.case_id}: missing generated row`);
      continue;
    }

    // 1. Allocations
    const expAlloc = normJson<Array<{ ad_variant_id: string; scope: { scope_id: string }; allocation_usd: number }>>(exp.allocations_json);
    const gotAlloc = normJson<typeof expAlloc>(got.allocations_json);
    const sortAlloc = (arr: typeof expAlloc) =>
      JSON.stringify([...arr].sort((a, b) => (a.scope.scope_id + a.ad_variant_id).localeCompare(b.scope.scope_id + b.ad_variant_id)));
    if (sortAlloc(expAlloc) === sortAlloc(gotAlloc)) stats.allocExact++;
    else failures.push(`${exp.case_id}: alloc mismatch`);

    if (Number(exp.unallocated_budget_usd) === Number(got.unallocated_budget_usd)) {
      stats.unallocExact++;
    } else {
      failures.push(`${exp.case_id}: unalloc mismatch`);
    }

    // 2. Decision metrics
    const expM = normJson<Array<{ ad_variant_id: string; scope: { scope_id: string }; primary: { status: string; value: number | null }; secondary: { status: string; value: number | null; meets_limit: boolean | null } }>>(exp.decision_metrics_json);
    const gotM = normJson<typeof expM>(got.decision_metrics_json);
    let mOk = expM.length === gotM.length;
    if (mOk) {
      for (const em of expM) {
        const gm = gotM.find((x) => x.ad_variant_id === em.ad_variant_id && x.scope.scope_id === em.scope.scope_id);
        if (
          !gm ||
          gm.primary.status !== em.primary.status ||
          gm.secondary.status !== em.secondary.status ||
          gm.secondary.meets_limit !== em.secondary.meets_limit
        ) {
          mOk = false;
        }
      }
    }
    if (mOk) stats.metricsCountAndStatusExact++;
    else failures.push(`${exp.case_id}: metrics mismatch`);

    // 3. Comparisons
    const expComp = normJson<Array<{ status: string; comparison_id: string | null; fits_budget?: boolean; estimated_cost_usd?: number }>>(exp.comparisons_json);
    const gotComp = normJson<typeof expComp>(got.comparisons_json);
    const expAnalyzed = expComp.filter((c) => c.status === 'analyzed').map((c) => c.comparison_id).sort();
    const gotAnalyzed = gotComp.filter((c) => c.status === 'analyzed').map((c) => c.comparison_id).sort();
    if (expAnalyzed.length > 0) {
      stats.analyzedCompTotal++;
      if (JSON.stringify(expAnalyzed) === JSON.stringify(gotAnalyzed)) stats.analyzedCompMatch++;
      else failures.push(`${exp.case_id}: analyzed comparison_id mismatch`);
    }
    const expProp = expComp.filter((c) => c.status === 'proposed');
    const gotProp = gotComp.filter((c) => c.status === 'proposed');
    if (expProp.length > 0 || gotProp.length > 0) {
      stats.proposedCompTotal++;
      if ((expProp.length > 0) === (gotProp.length > 0)) stats.proposedCompPresentMatch++;
      else failures.push(`${exp.case_id}: proposed comparison presence mismatch (exp=${expProp.length}, got=${gotProp.length})`);
    }
    if (expProp.some((p) => p.fits_budget !== undefined)) {
      stats.proposedBudgetFieldsTotal++;
      const ep = expProp.find((p) => p.fits_budget !== undefined)!;
      const gp = gotProp.find((p) => p.fits_budget !== undefined);
      if (gp && gp.fits_budget === ep.fits_budget && gp.estimated_cost_usd === ep.estimated_cost_usd) {
        stats.proposedBudgetFieldsMatch++;
      } else {
        failures.push(`${exp.case_id}: proposed test budget fields mismatch`);
      }
    }

    // 4. Creative recommendations presence
    const expCr = normJson<Array<unknown>>(exp.creative_recommendations_json);
    const gotCr = normJson<Array<unknown>>(got.creative_recommendations_json);
    if (expCr.length > 0 || gotCr.length > 0) {
      stats.creativeTotal++;
      if ((expCr.length > 0) === (gotCr.length > 0)) stats.creativePresentMatch++;
      else failures.push(`${exp.case_id}: creative recommendation presence mismatch (exp=${expCr.length}, got=${gotCr.length})`);
    }

    // 5. Evidence refs recall against expected source_ids
    const expRefs = new Set(normJson<Array<{ source_id: string }>>(exp.evidence_refs_json).map((r) => r.source_id));
    const gotRefs = new Set(normJson<Array<{ source_id: string }>>(got.evidence_refs_json).map((r) => r.source_id));
    let hit = 0;
    for (const id of expRefs) if (gotRefs.has(id)) hit++;
    stats.evidenceIdsOverlapAvg += expRefs.size > 0 ? hit / expRefs.size : 1;
  }

  stats.evidenceIdsOverlapAvg = Number((stats.evidenceIdsOverlapAvg / stats.total).toFixed(3));
  console.log('=== SAMPLE DIFF SUMMARY ===');
  console.log(JSON.stringify(stats, null, 2));
  console.log('\n=== FAILURE / GAP LIST ===');
  for (const f of failures) console.log(' -', f);
}

main();
