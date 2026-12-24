import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { parse } from 'csv-parse/sync';

export interface EvalRequestRow {
  case_id: string;
  campaign_id: string;
  question: string;
  as_of: string;
  decision_deadline: string;
  budget_usd: number;
  objective: 'cost_per_outcome' | 'net_value' | 'max_confirmed_outcomes';
  success_event: string;
  outcome_value_usd: number | null;
  incentive_cost_usd: number | null;
  secondary_metric: string;
  secondary_operator: '<=' | '>=';
  secondary_limit_pct: number;
}

export interface EvalCaseVerdict {
  case_id: string;
  verdict: 'PASS' | 'FAIL';
  evidence_ok: boolean;
  reasoning_ok: boolean;
  decision_ok: boolean;
  issues: string[];
  summary: string;
}

export interface EvalDbHandles {
  datasetDir: string;
  caseScopes: Database.Database;
  ads: Database.Database;
  deliveryReport: Database.Database;
  outcomeReports: Database.Database;
  secondaryReports: Database.Database;
  adLimits: Database.Database;
  abTests: Database.Database;
  videoSegmentMetrics: Database.Database;
  close(): void;
}

export function openEvalDbHandles(datasetDir: string): EvalDbHandles {
  const open = (f: string) =>
    new Database(path.join(datasetDir, f), { readonly: true, fileMustExist: true });
  const caseScopes = open('case_scopes.sqlite');
  const ads = open('ads.sqlite');
  const deliveryReport = open('delivery_report.sqlite');
  const outcomeReports = open('outcome_reports.sqlite');
  const secondaryReports = open('secondary_reports.sqlite');
  const adLimits = open('ad_limits.sqlite');
  const abTests = open('ab_tests.sqlite');
  const videoSegmentMetrics = open('video_segment_metrics.sqlite');
  return {
    datasetDir,
    caseScopes,
    ads,
    deliveryReport,
    outcomeReports,
    secondaryReports,
    adLimits,
    abTests,
    videoSegmentMetrics,
    close() {
      caseScopes.close();
      ads.close();
      deliveryReport.close();
      outcomeReports.close();
      secondaryReports.close();
      adLimits.close();
      abTests.close();
      videoSegmentMetrics.close();
    },
  };
}

function evalRound2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

const EVAL_PROVISIONAL_RE =
  /provisional|partial|old dashboard|migration reconciliation pending|qualification review still open|only the first six hours|repeated household submissions|final day is incomplete|placeholder/i;

function isEvalProvisional(def: string | null): boolean {
  if (!def) return false;
  if (/signed|final unique qualifying|reconciled unique/i.test(def)) return false;
  return EVAL_PROVISIONAL_RE.test(def);
}

export function evaluateCaseRow(
  db: EvalDbHandles,
  req: EvalRequestRow,
  rawOutRow: Record<string, string>,
  traceJson?: Record<string, unknown> | null
): EvalCaseVerdict {
  const issues: string[] = [];
  let evidenceOk = true;
  let reasoningOk = true;
  let decisionOk = true;

  const flagEvidence = (msg: string) => {
    evidenceOk = false;
    issues.push(`[Evidence] ${msg}`);
  };
  const flagReasoning = (msg: string) => {
    reasoningOk = false;
    issues.push(`[Reasoning] ${msg}`);
  };
  const flagDecision = (msg: string) => {
    decisionOk = false;
    issues.push(`[Decision] ${msg}`);
  };

  // Parse output JSON columns safely
  let allocations: Array<{ ad_variant_id: string; scope: { scope_id: string }; allocation_usd: number }> = [];
  let decisionMetrics: Array<{
    ad_variant_id: string;
    scope: { scope_id: string };
    primary: { name: string; value: number | null; status: string };
    secondary: {
      name: string;
      value: number | null;
      status: string;
      operator: string;
      limit: number;
      meets_limit: boolean | null;
    };
  }> = [];
  let creativeRecs: Array<{
    ad_variant_id: string | null;
    element: string;
    proposed_change: string;
    source_id?: string;
  }> = [];
  let comparisons: Array<{
    status: string;
    comparison_id: string | null;
    arms: string[];
    varied: string[];
    held_fixed: string[];
    finding?: string;
    decision_rule?: string;
    estimated_cost_usd?: number;
    available_for_test_usd?: number;
    fits_budget?: boolean;
  }> = [];
  let evidenceRefs: Array<{ source_id: string; detail: string }> = [];

  try {
    allocations = JSON.parse(rawOutRow.allocations_json);
    if (!Array.isArray(allocations)) throw new Error('allocations_json not array');
  } catch (e) {
    flagDecision(`Invalid allocations_json: ${(e as Error).message}`);
  }
  try {
    decisionMetrics = JSON.parse(rawOutRow.decision_metrics_json);
    if (!Array.isArray(decisionMetrics)) throw new Error('decision_metrics_json not array');
  } catch (e) {
    flagReasoning(`Invalid decision_metrics_json: ${(e as Error).message}`);
  }
  try {
    creativeRecs = JSON.parse(rawOutRow.creative_recommendations_json);
    if (!Array.isArray(creativeRecs)) throw new Error('creative_recommendations_json not array');
  } catch (e) {
    flagReasoning(`Invalid creative_recommendations_json: ${(e as Error).message}`);
  }
  try {
    comparisons = JSON.parse(rawOutRow.comparisons_json);
    if (!Array.isArray(comparisons)) throw new Error('comparisons_json not array');
  } catch (e) {
    flagReasoning(`Invalid comparisons_json: ${(e as Error).message}`);
  }
  try {
    evidenceRefs = JSON.parse(rawOutRow.evidence_refs_json);
    if (!Array.isArray(evidenceRefs)) throw new Error('evidence_refs_json not array');
  } catch (e) {
    flagEvidence(`Invalid evidence_refs_json: ${(e as Error).message}`);
  }

  const unalloc = Number(rawOutRow.unallocated_budget_usd);
  if (!Number.isFinite(unalloc) || unalloc < 0) {
    flagDecision(`Invalid unallocated_budget_usd: ${rawOutRow.unallocated_budget_usd}`);
  }
  if (!rawOutRow.rationale || !rawOutRow.rationale.trim()) {
    flagReasoning('Empty rationale');
  }

  // Independent SQLite queries for this case
  const scopes = db.caseScopes
    .prepare(
      `SELECT scope_id, case_id, eligible, max_spend_usd FROM case_scopes WHERE case_id = ?`
    )
    .all(req.case_id) as Array<{
    scope_id: string;
    case_id: string;
    eligible: number;
    max_spend_usd: number | null;
  }>;
  const scopeById = new Map(scopes.map((s) => [s.scope_id, s]));
  const eligScopeIds = scopes.filter((s) => s.eligible === 1).map((s) => s.scope_id);
  const allScopeIds = scopes.map((s) => s.scope_id);

  // Trace verification if trace provided
  if (traceJson) {
    if (traceJson.as_of && traceJson.as_of !== req.as_of) {
      flagEvidence(`Trace as_of=${String(traceJson.as_of)} != request as_of=${req.as_of}`);
    }
    const tracedElig = traceJson.eligible_scope_ids as string[] | undefined;
    if (tracedElig) {
      const sortedExp = [...eligScopeIds].sort();
      const sortedGot = [...tracedElig].sort();
      if (JSON.stringify(sortedExp) !== JSON.stringify(sortedGot)) {
        flagEvidence(`Trace eligible_scope_ids mismatch`);
      }
    }
  }

  // Independent deliveries & reports lookup
  const deliveries =
    allScopeIds.length > 0
      ? (db.deliveryReport
          .prepare(
            `SELECT delivery_id, scope_id, delivery_date, spend_usd, ad_id FROM delivery_report WHERE scope_id IN (${allScopeIds.map(() => '?').join(',')})`
          )
          .all(...allScopeIds) as Array<{
          delivery_id: string;
          scope_id: string;
          delivery_date: string;
          spend_usd: number;
          ad_id: string;
        }>)
      : [];

  const delIds = deliveries.map((d) => d.delivery_id);
  const delPlaceholders = delIds.map(() => '?').join(',');

  const visibleOutcomes =
    delIds.length > 0
      ? (db.outcomeReports
          .prepare(
            `SELECT report_id, delivery_id, event, stage, count, reported_on, measurement_definition
             FROM outcome_reports
             WHERE delivery_id IN (${delPlaceholders}) AND reported_on <= ?
             ORDER BY reported_on DESC, report_id DESC`
          )
          .all(...delIds, req.as_of) as Array<{
          report_id: string;
          delivery_id: string;
          event: string;
          stage: string;
          count: number | null;
          reported_on: string;
          measurement_definition: string | null;
        }>)
      : [];

  const visibleSecondary =
    delIds.length > 0
      ? (db.secondaryReports
          .prepare(
            `SELECT report_id, delivery_id, metric, numerator, denominator, reported_on
             FROM secondary_reports
             WHERE delivery_id IN (${delPlaceholders}) AND reported_on <= ?
             ORDER BY reported_on DESC, report_id DESC`
          )
          .all(...delIds, req.as_of) as Array<{
          report_id: string;
          delivery_id: string;
          metric: string;
          numerator: number | null;
          denominator: number;
          reported_on: string;
        }>)
      : [];

  const activeLimits =
    allScopeIds.length > 0
      ? (db.adLimits
          .prepare(
            `SELECT limit_id, scope_id, ad_id, max_spend_usd, remaining_capacity, effective_on, reported_on
             FROM ad_limits
             WHERE scope_id IN (${allScopeIds.map(() => '?').join(',')}) AND reported_on <= ? AND effective_on <= ?
             ORDER BY effective_on DESC, reported_on DESC, limit_id DESC`
          )
          .all(...allScopeIds, req.as_of, req.as_of) as Array<{
          limit_id: string;
          scope_id: string;
          ad_id: string;
          max_spend_usd: number | null;
          remaining_capacity: number | null;
          effective_on: string;
          reported_on: string;
        }>)
      : [];

  const visibleLimitsAll =
    allScopeIds.length > 0
      ? (db.adLimits
          .prepare(
            `SELECT limit_id FROM ad_limits WHERE scope_id IN (${allScopeIds.map(() => '?').join(',')}) AND reported_on <= ?`
          )
          .all(...allScopeIds, req.as_of) as Array<{ limit_id: string }>)
      : [];

  const visibleAbTests =
    delIds.length > 0
      ? (db.abTests
          .prepare(
            `SELECT DISTINCT comparison_id FROM ab_tests WHERE delivery_id IN (${delPlaceholders}) AND reported_on <= ?`
          )
          .all(...delIds, req.as_of) as Array<{ comparison_id: string }>)
      : [];

  const visibleVideoSegs =
    delIds.length > 0
      ? (db.videoSegmentMetrics
          .prepare(
            `SELECT segment_report_id FROM video_segment_metrics WHERE delivery_id IN (${delPlaceholders}) AND reported_on <= ?`
          )
          .all(...delIds, req.as_of) as Array<{ segment_report_id: string }>)
      : [];

  const campaignAds = db.ads
    .prepare(`SELECT ad_id, ad_source FROM ads WHERE campaign_id = ?`)
    .all(req.campaign_id) as Array<{ ad_id: string; ad_source: string }>;

  // Peer source IDs allowed for this campaign
  const peerAdIds = campaignAds.filter((a) => a.ad_source === 'peer').map((a) => a.ad_id);
  const peerDeliveries =
    peerAdIds.length > 0
      ? (db.deliveryReport
          .prepare(
            `SELECT delivery_id, scope_id FROM delivery_report WHERE ad_id IN (${peerAdIds.map(() => '?').join(',')}) AND delivery_date <= ?`
          )
          .all(...peerAdIds, req.as_of) as Array<{ delivery_id: string; scope_id: string }>)
      : [];
  const peerDelIds = peerDeliveries.map((d) => d.delivery_id);
  const peerOutIds =
    peerDelIds.length > 0
      ? (db.outcomeReports
          .prepare(
            `SELECT report_id FROM outcome_reports WHERE delivery_id IN (${peerDelIds.map(() => '?').join(',')}) AND reported_on <= ?`
          )
          .all(...peerDelIds, req.as_of) as Array<{ report_id: string }>)
      : [];
  const peerSecIds =
    peerDelIds.length > 0
      ? (db.secondaryReports
          .prepare(
            `SELECT report_id FROM secondary_reports WHERE delivery_id IN (${peerDelIds.map(() => '?').join(',')}) AND reported_on <= ?`
          )
          .all(...peerDelIds, req.as_of) as Array<{ report_id: string }>)
      : [];

  // Build valid visible source ID whitelist
  const validVisibleSources = new Set<string>([
    req.case_id,
    req.campaign_id,
    ...allScopeIds,
    ...campaignAds.map((a) => a.ad_id),
    ...delIds,
    ...visibleOutcomes.map((o) => o.report_id),
    ...visibleSecondary.map((s) => s.report_id),
    ...visibleLimitsAll.map((l) => l.limit_id),
    ...visibleAbTests.map((t) => t.comparison_id),
    ...visibleVideoSegs.map((v) => v.segment_report_id),
    ...peerDeliveries.map((p) => p.scope_id),
    ...peerDeliveries.map((p) => p.delivery_id),
    ...peerOutIds.map((o) => o.report_id),
    ...peerSecIds.map((s) => s.report_id),
  ]);

  // Check evidence_refs_json grounding & cutoff compliance
  for (const ref of evidenceRefs) {
    if (!validVisibleSources.has(ref.source_id)) {
      flagEvidence(
        `evidence_refs cites invalid or post-cutoff source_id: ${ref.source_id}`
      );
    }
  }

  // Independent metrics map per (scope_id|ad_id) in eligible=1 scopes
  const activeLimitByPair = new Map<
    string,
    { limit_id: string; max_spend_usd: number | null; remaining_capacity: number | null }
  >();
  for (const l of activeLimits) {
    const k = `${l.scope_id}|${l.ad_id}`;
    if (!activeLimitByPair.has(k)) activeLimitByPair.set(k, l);
  }

  const eligDelsByPair = new Map<string, typeof deliveries>();
  for (const d of deliveries) {
    const sc = scopeById.get(d.scope_id);
    if (!sc || sc.eligible !== 1) continue;
    if (d.delivery_date > req.as_of) continue;
    const k = `${d.scope_id}|${d.ad_id}`;
    const arr = eligDelsByPair.get(k) ?? [];
    arr.push(d);
    eligDelsByPair.set(k, arr);
  }

  interface IndepPairEval {
    spend: number;
    outcomes: number | null;
    provisional: boolean;
    secPct: number | null;
    meetsLimit: boolean | null;
    secStatus: string;
  }
  const indepMap = new Map<string, IndepPairEval>();

  for (const [k, dels] of eligDelsByPair) {
    const spend = evalRound2(dels.reduce((s, d) => s + d.spend_usd, 0));
    let outSum = 0;
    let outPending = false;
    let outMissing = false;
    let provisional = false;

    let secNum = 0;
    let secDen = 0;
    let secPending = false;
    let secMissing = false;

    for (const d of dels) {
      const o = visibleOutcomes.find(
        (x) => x.delivery_id === d.delivery_id && x.stage === 'outcome' && x.event === req.success_event
      );
      if (!o) outMissing = true;
      else if (o.count === null) outPending = true;
      else {
        if (isEvalProvisional(o.measurement_definition)) provisional = true;
        outSum += o.count;
      }

      const s = visibleSecondary.find(
        (x) => x.delivery_id === d.delivery_id && x.metric === req.secondary_metric
      );
      if (!s) secMissing = true;
      else if (s.numerator === null) {
        secPending = true;
        secDen += s.denominator;
      } else {
        secNum += s.numerator;
        secDen += s.denominator;
      }
    }

    const outcomes = outPending || outMissing ? null : outSum;
    let secPct: number | null = null;
    let meetsLimit: boolean | null = null;
    let secStatus = 'confirmed';
    if (secMissing || secDen <= 0) {
      secStatus = 'unavailable';
    } else if (secPending) {
      secStatus = 'pending';
    } else {
      const rawPct = (secNum / secDen) * 100;
      secPct = evalRound2(rawPct);
      meetsLimit =
        req.secondary_operator === '<='
          ? rawPct <= req.secondary_limit_pct + 1e-9
          : rawPct >= req.secondary_limit_pct - 1e-9;
    }

    indepMap.set(k, { spend, outcomes, provisional, secPct, meetsLimit, secStatus });
  }

  // Verify decision_metrics_json against independent computation
  for (const dm of decisionMetrics) {
    const sc = scopeById.get(dm.scope.scope_id);
    if (!sc || sc.eligible !== 1) {
      flagEvidence(`decision_metrics includes ineligible or foreign scope ${dm.scope.scope_id}`);
      continue;
    }
    const k = `${dm.scope.scope_id}|${dm.ad_variant_id}`;
    const indep = indepMap.get(k);
    if (!indep) {
      flagEvidence(`decision_metrics cites non-delivered pair ${k}`);
      continue;
    }

    if (dm.secondary.meets_limit !== indep.meetsLimit) {
      flagReasoning(
        `Secondary meets_limit mismatch for ${k}: got ${dm.secondary.meets_limit}, expected ${indep.meetsLimit}`
      );
    }
    if (indep.secStatus === 'pending' && dm.secondary.value !== null) {
      flagReasoning(`Pending secondary metric for ${k} reported non-null value ${dm.secondary.value}`);
    }
    if (indep.secPct !== null && dm.secondary.value !== null) {
      if (Math.abs(indep.secPct - dm.secondary.value) > 0.02) {
        flagReasoning(
          `Secondary value mismatch for ${k}: got ${dm.secondary.value}, expected ${indep.secPct}`
        );
      }
    }
    if (req.objective === 'cost_per_outcome' && indep.outcomes !== null && indep.outcomes > 0 && dm.primary.value !== null) {
      const expCpo = evalRound2(indep.spend / indep.outcomes);
      if (Math.abs(expCpo - dm.primary.value) > 0.02) {
        flagReasoning(
          `Primary CPO mismatch for ${k}: got ${dm.primary.value}, expected ${expCpo}`
        );
      }
    }
  }

  // Verify creative_recommendations_json & comparisons_json grounding
  const condZeroMatch = req.question.match(
    /only if the current cohort has a settled count of zero/i
  );
  const hasSettledZero = [...indepMap.values()].some((v) => v.outcomes === 0);
  const asksCreativeRec =
    /propose .*test|draft a controlled test|recommend .*edit|new creative|opening[- ]shot|opening edit|test one line|testable sentence|make a .*version|follow-up.*test|specify a follow-up|sketch the .*test|delivery-message test|size cue|qualify them earlier/i.test(
      req.question
    ) && (!condZeroMatch || hasSettledZero);
  if (asksCreativeRec && creativeRecs.length === 0) {
    flagReasoning('Request asks for a creative recommendation/edit or creative test, but creative_recommendations_json is empty');
  }

  const campaignAdSet = new Set(campaignAds.map((a) => a.ad_id));
  for (const cr of creativeRecs) {
    if (cr.ad_variant_id !== null && !campaignAdSet.has(cr.ad_variant_id)) {
      flagReasoning(`creative_recommendations references non-campaign ad ${cr.ad_variant_id}`);
    }
    if (cr.source_id && !validVisibleSources.has(cr.source_id)) {
      flagEvidence(`creative_recommendations cites invalid/post-cutoff source_id ${cr.source_id}`);
    }
  }

  const asksTestPrice = /\$(\d+(?:\.\d+)?)\s*(?:-|\s)*(?:per|of media for each|for each)(?:\s|-)*arm/i.test(
    req.question
  );
  const validCompSet = new Set(visibleAbTests.map((t) => t.comparison_id));
  for (const cmp of comparisons) {
    if (cmp.status === 'analyzed') {
      if (!cmp.comparison_id || !validCompSet.has(cmp.comparison_id)) {
        flagEvidence(`Analyzed comparison cites invalid/post-cutoff ID ${cmp.comparison_id}`);
      }
    } else if (cmp.status === 'proposed') {
      if (cmp.arms.length === 0 || cmp.varied.length === 0 || cmp.held_fixed.length === 0) {
        flagReasoning('Proposed test missing arms, varied, or held_fixed');
      }
      if (!cmp.decision_rule || !cmp.decision_rule.trim()) {
        flagReasoning('Proposed test missing decision_rule');
      }
      if (asksTestPrice && (cmp.estimated_cost_usd === undefined || cmp.fits_budget === undefined)) {
        flagReasoning('Request specifies test arm price, but proposed comparison is missing estimated_cost_usd or fits_budget');
      }
      if (cmp.estimated_cost_usd !== undefined && cmp.available_for_test_usd !== undefined) {
        if (Math.abs(cmp.available_for_test_usd - unalloc) > 0.01) {
          flagReasoning(
            `Proposed test available_for_test_usd=${cmp.available_for_test_usd} != unallocated_budget_usd=${unalloc}`
          );
        }
        if (cmp.fits_budget !== undefined) {
          const expFit = cmp.available_for_test_usd + 1e-9 >= cmp.estimated_cost_usd;
          if (cmp.fits_budget !== expFit) {
            flagReasoning(
              `Proposed test fits_budget=${cmp.fits_budget} inconsistent with cost=${cmp.estimated_cost_usd} vs avail=${cmp.available_for_test_usd}`
            );
          }
        }
      }
    }
  }

  // Verify decisions: budget reconciliation, scope caps, ad_limits, eligibility, secondary gate
  const allocSum = evalRound2(allocations.reduce((s, a) => s + a.allocation_usd, 0));
  if (Math.abs(allocSum + unalloc - req.budget_usd) > 0.01) {
    flagDecision(
      `Budget mismatch: allocations(${allocSum}) + unallocated(${unalloc}) != budget(${req.budget_usd})`
    );
  }

  const spendByScope = new Map<string, number>();
  for (const a of allocations) {
    if (a.allocation_usd < 0) {
      flagDecision(`Negative allocation for ${a.ad_variant_id} in ${a.scope.scope_id}`);
    }
    const sc = scopeById.get(a.scope.scope_id);
    if (!sc || sc.eligible !== 1) {
      flagDecision(`Allocated to ineligible or foreign scope ${a.scope.scope_id}`);
      continue;
    }
    spendByScope.set(
      a.scope.scope_id,
      evalRound2((spendByScope.get(a.scope.scope_id) ?? 0) + a.allocation_usd)
    );

    const k = `${a.scope.scope_id}|${a.ad_variant_id}`;
    const indep = indepMap.get(k);
    if (!indep) {
      flagDecision(`Allocated to pair ${k} with no delivery by as_of`);
      continue;
    }
    if (indep.outcomes === null || indep.outcomes <= 0 || indep.provisional) {
      flagDecision(`Allocated to pair ${k} without settled positive qualifying outcomes`);
    }
    if (indep.meetsLimit !== true) {
      flagDecision(
        `Allocated to pair ${k} failing secondary limit (meetsLimit=${indep.meetsLimit})`
      );
    }

    const lim = activeLimitByPair.get(k);
    if (lim) {
      if (lim.remaining_capacity !== null && lim.remaining_capacity <= 0) {
        flagDecision(`Allocated to ${k} despite remaining_capacity=${lim.remaining_capacity} (${lim.limit_id})`);
      }
      if (lim.max_spend_usd !== null && a.allocation_usd > lim.max_spend_usd + 1e-6) {
        flagDecision(
          `Allocation ${a.allocation_usd} exceeds ad_limit ${lim.max_spend_usd} (${lim.limit_id}) for ${k}`
        );
      }
    }
  }

  for (const [scopeId, spent] of spendByScope) {
    const cap = scopeById.get(scopeId)?.max_spend_usd;
    if (cap !== null && cap !== undefined && spent > cap + 1e-6) {
      flagDecision(`Scope ${scopeId} total allocation ${spent} exceeds scope cap ${cap}`);
    }
  }

  // Independently verify shared cap in question if present
  const sharedCovers = req.question.match(
    /shared cap covers\s+((?:ad_\d+(?:\s*(?:,|and)\s*)?)+)\s+together/i
  );
  if (sharedCovers) {
    const sharedAds = new Set([...sharedCovers[1].matchAll(/ad_\d+/gi)].map((m) => m[0]));
    const sharedCaps = [
      ...req.question.matchAll(
        /shared cap published and effective on\s+(\d{4}-\d{2}-\d{2})\s+(?:was|is)\s+\$(\d+(?:\.\d+)?)/gi
      ),
    ]
      .map((m) => ({ eff: m[1], cap: Number(m[2]) }))
      .filter((c) => c.eff <= req.as_of)
      .sort((a, b) => b.eff.localeCompare(a.eff));
    if (sharedCaps.length > 0) {
      const sharedSpent = evalRound2(
        allocations
          .filter((a) => sharedAds.has(a.ad_variant_id))
          .reduce((s, a) => s + a.allocation_usd, 0)
      );
      if (sharedSpent > sharedCaps[0].cap + 1e-6) {
        flagDecision(
          `Shared allocation ${sharedSpent} across [${[...sharedAds].join(',')}] exceeds shared cap ${sharedCaps[0].cap}`
        );
      }
    }
  }

  const verdict: 'PASS' | 'FAIL' = evidenceOk && reasoningOk && decisionOk ? 'PASS' : 'FAIL';
  const summary =
    verdict === 'PASS'
      ? `All evidence, metric, limit, and budget checks passed ($${allocSum} allocated, $${unalloc} unallocated).`
      : issues.join('; ');

  return {
    case_id: req.case_id,
    verdict,
    evidence_ok: evidenceOk,
    reasoning_ok: reasoningOk,
    decision_ok: decisionOk,
    issues,
    summary,
  };
}

export function evaluateCsvFile(
  datasetDir: string,
  requestsCsvPath: string,
  outputCsvPath: string,
  traceDir?: string,
  limit?: number | null
): EvalCaseVerdict[] {
  const db = openEvalDbHandles(datasetDir);
  try {
    let rawReqs = parse(fs.readFileSync(requestsCsvPath, 'utf8'), {
      columns: true,
      skip_empty_lines: true,
    }) as Array<Record<string, string>>;
    if (limit !== undefined && limit !== null && limit > 0) {
      rawReqs = rawReqs.slice(0, limit);
    }
    const rawOuts = parse(fs.readFileSync(outputCsvPath, 'utf8'), {
      columns: true,
      skip_empty_lines: true,
    }) as Array<Record<string, string>>;

    const outByCase = new Map(rawOuts.map((r) => [r.case_id, r]));
    const verdicts: EvalCaseVerdict[] = [];

    for (const r of rawReqs) {
      const req: EvalRequestRow = {
        case_id: r.case_id.trim(),
        campaign_id: r.campaign_id.trim(),
        question: r.question,
        as_of: r.as_of.trim(),
        decision_deadline: r.decision_deadline.trim(),
        budget_usd: Number(r.budget_usd),
        objective: r.objective.trim() as EvalRequestRow['objective'],
        success_event: r.success_event.trim(),
        outcome_value_usd: r.outcome_value_usd ? Number(r.outcome_value_usd) : null,
        incentive_cost_usd: r.incentive_cost_usd ? Number(r.incentive_cost_usd) : null,
        secondary_metric: r.secondary_metric.trim(),
        secondary_operator: r.secondary_operator.trim() as '<=' | '>=',
        secondary_limit_pct: Number(r.secondary_limit_pct),
      };

      const outRow = outByCase.get(req.case_id);
      if (!outRow) {
        verdicts.push({
          case_id: req.case_id,
          verdict: 'FAIL',
          evidence_ok: false,
          reasoning_ok: false,
          decision_ok: false,
          issues: ['[Decision] Missing output row for case_id'],
          summary: 'Missing output row for case_id',
        });
        continue;
      }

      let trace: Record<string, unknown> | null = null;
      if (traceDir) {
        const tp = path.join(traceDir, `${req.case_id}.json`);
        if (fs.existsSync(tp)) {
          trace = JSON.parse(fs.readFileSync(tp, 'utf8')) as Record<string, unknown>;
        }
      }

      verdicts.push(evaluateCaseRow(db, req, outRow, trace));
    }

    return verdicts;
  } finally {
    db.close();
  }
}

export function formatEvaluationMarkdown(verdicts: EvalCaseVerdict[]): string {
  const passed = verdicts.filter((v) => v.verdict === 'PASS').length;
  const failed = verdicts.length - passed;
  const lines = [
    '# Independent Agent Evaluation Report',
    '',
    `- **Total cases evaluated:** ${verdicts.length}`,
    `- **PASS:** ${passed}`,
    `- **FAIL:** ${failed}`,
    '',
    '## Per-Case Verdicts',
    '',
    '| case_id | Verdict | Evidence | Reasoning | Decision | Summary |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const v of verdicts) {
    const cleanSummary = v.summary.replace(/\|/g, '/').replace(/\r?\n/g, ' ');
    lines.push(
      `| ${v.case_id} | ${v.verdict} | ${v.evidence_ok ? 'PASS' : 'FAIL'} | ${v.reasoning_ok ? 'PASS' : 'FAIL'} | ${v.decision_ok ? 'PASS' : 'FAIL'} | ${cleanSummary} |`
    );
  }
  lines.push('');
  return lines.join('\n');
}

function resolveDatasetDirCli(): string {
  for (const c of [path.resolve('dataset'), path.resolve('..', 'dataset')]) {
    if (fs.existsSync(path.join(c, 'case_scopes.sqlite'))) return c;
  }
  throw new Error('Could not find dataset/ directory');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const samples = argv.includes('--samples');
  const inIdx = argv.indexOf('--in');
  const outIdx = argv.indexOf('--out');
  const limIdx = argv.indexOf('--limit');
  const limit = limIdx >= 0 && argv[limIdx + 1] ? Number(argv[limIdx + 1]) : null;

  const datasetDir = resolveDatasetDirCli();
  const repoRoot = path.resolve(datasetDir, '..');
  const codeRoot = path.resolve(repoRoot, 'code');

  const reqCsv = path.join(
    datasetDir,
    samples ? 'sample_marketing_requests.csv' : 'marketing_requests.csv'
  );
  const outCsv =
    inIdx >= 0 && argv[inIdx + 1]
      ? path.resolve(argv[inIdx + 1])
      : path.join(repoRoot, samples ? 'sample_generated_output.csv' : 'output.csv');
  const evalMd =
    outIdx >= 0 && argv[outIdx + 1]
      ? path.resolve(argv[outIdx + 1])
      : path.join(codeRoot, 'evaluation', 'evaluation.md');
  const traceDir = samples
    ? path.join(codeRoot, '.cache', 'sample_traces')
    : path.join(codeRoot, 'traces');

  const verdicts = evaluateCsvFile(datasetDir, reqCsv, outCsv, traceDir, limit);
  fs.mkdirSync(path.dirname(evalMd), { recursive: true });
  fs.writeFileSync(evalMd, formatEvaluationMarkdown(verdicts), 'utf8');
  const passCount = verdicts.filter((v) => v.verdict === 'PASS').length;
  console.log(`Evaluated ${verdicts.length} cases: PASS=${passCount}, FAIL=${verdicts.length - passCount} -> ${evalMd}`);
  if (passCount < verdicts.length) {
    for (const v of verdicts.filter((x) => x.verdict === 'FAIL').slice(0, 10)) {
      console.log(`  FAIL ${v.case_id}: ${v.summary}`);
    }
  }
}
