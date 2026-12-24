import fs from 'node:fs';
import path from 'node:path';
import { DatasetConnections } from '../db/connections.js';
import { LlmClient } from '../llm/client.js';
import {
  analyzeAdCreative,
  analyzeCaseCreativesIfNeeded,
  CreativeAnalysis,
  shouldAnalyzeCreatives,
  verifySlotCreativeEligibility,
} from '../llm/creative_analyzer.js';
import {
  NarrativeBatchInput,
  writeGroundedNarrative,
  writeGroundedNarrativeBatch,
} from '../llm/narrative_writer.js';
import {
  parseRequestRules,
  parseRequestRulesBatch,
} from '../llm/request_parser.js';
import { CaseEvidenceBundle, retrieveCaseEvidence } from '../retrieval/index.js';
import {
  AllocationItem,
  ComparisonItem,
  CreativeRecommendation,
  DecisionMetricItem,
  EvidenceRef,
  MarketingRequest,
  VideoSegmentMetric,
} from '../types.js';
import { DiskCache } from '../utils/cache.js';
import { allocateBudget } from './allocator.js';
import { computeCandidateMetrics, UnitValueSpec } from './metrics.js';
import { computeTestFeasibility, TestFeasibilityResult } from './test_feasibility.js';

export interface OutputRow {
  case_id: string;
  allocations_json: AllocationItem[];
  unallocated_budget_usd: number;
  decision_metrics_json: DecisionMetricItem[];
  creative_recommendations_json: CreativeRecommendation[];
  comparisons_json: ComparisonItem[];
  evidence_refs_json: EvidenceRef[];
  rationale: string;
}

export async function runCasePipeline(
  db: DatasetConnections,
  request: MarketingRequest,
  llm: LlmClient | null,
  cache: DiskCache,
  traceDir?: string
): Promise<OutputRow> {
  const bundle = retrieveCaseEvidence(db, request);
  const rules = await parseRequestRules(bundle, llm, cache);
  const creativeAnalyses = await analyzeCaseCreativesIfNeeded(
    bundle,
    db.datasetDir,
    llm,
    cache
  );
  const slotCheck = await verifySlotCreativeEligibility(
    bundle,
    rules.slot_creative_constraints,
    creativeAnalyses,
    llm,
    cache
  );

  const unitValueByAd = new Map<string, UnitValueSpec>();
  for (const uv of rules.unit_values) {
    unitValueByAd.set(uv.ad_id, {
      value_usd: uv.value_usd,
      effective_on: uv.effective_on ?? undefined,
    });
  }

  const candidates = computeCandidateMetrics(
    request,
    bundle.scopes.eligibleScopes,
    bundle.eligiblePerformance,
    bundle.limits,
    { unitValueByAd }
  );

  const allocation = allocateBudget(request, bundle.scopes.eligibleScopes, candidates, {
    excludedPairs: slotCheck.excludedPairs,
    sharedCaps: rules.shared_caps,
    mode: rules.allocation_mode,
    requirePositiveNetValue: rules.require_positive_net_value,
    blockQuotes: rules.block_quotes.map((b) => ({
      ad_id: b.ad_id,
      scope_id: b.scope_id ?? undefined,
      quote_usd: b.quote_usd,
      whole_outcome_projection: b.whole_outcome_projection,
    })),
  });

  const testFeasibilities: TestFeasibilityResult[] = rules.proposed_test_specs.map((spec) =>
    computeTestFeasibility(
      {
        arm_media_cost_usd: spec.arm_media_cost_usd,
        setup_fee_usd: spec.setup_fee_usd,
        slot_start_date: spec.slot_start_date ?? undefined,
        min_recipients_per_arm: spec.min_recipients_per_arm ?? undefined,
        available_recipients_per_arm: spec.available_recipients_per_arm ?? undefined,
        daily_capacity_per_arm: spec.daily_capacity_per_arm ?? undefined,
        review_days: spec.review_days ?? undefined,
        decision_deadline: request.decision_deadline,
      },
      allocation.unallocated_budget_usd
    )
  );

  const narrative = await writeGroundedNarrative(
    bundle,
    rules,
    candidates,
    allocation,
    testFeasibilities,
    creativeAnalyses,
    llm
  );

  const row: OutputRow = {
    case_id: request.case_id,
    allocations_json: allocation.allocations,
    unallocated_budget_usd: allocation.unallocated_budget_usd,
    decision_metrics_json: candidates.map((c) => c.decision_metric),
    creative_recommendations_json: narrative.creative_recommendations,
    comparisons_json: narrative.comparisons,
    evidence_refs_json: narrative.evidence_refs,
    rationale: narrative.rationale,
  };

  if (traceDir) {
    fs.mkdirSync(traceDir, { recursive: true });
    fs.writeFileSync(
      path.join(traceDir, `${request.case_id}.json`),
      JSON.stringify(
        {
          case_id: request.case_id,
          campaign_id: request.campaign_id,
          as_of: request.as_of,
          decision_deadline: request.decision_deadline,
          retrieved_scope_ids: bundle.scopes.allScopes.map((s) => s.scope_id),
          eligible_scope_ids: bundle.scopes.eligibleScopes.map((s) => s.scope_id),
          parsed_rules: rules,
          creative_analyses: [...creativeAnalyses.values()],
          test_feasibilities: testFeasibilities,
          output: row,
        },
        null,
        2
      ),
      'utf8'
    );
  }

  return row;
}

export async function runBatchPipeline(
  db: DatasetConnections,
  requests: MarketingRequest[],
  llm: LlmClient | null,
  cache: DiskCache,
  traceDir?: string
): Promise<OutputRow[]> {
  // 1. Retrieve all cases deterministically
  console.log(`[pipeline] Retrieving ${requests.length} cases...`);
  const bundles: CaseEvidenceBundle[] = requests.map((req) =>
    retrieveCaseEvidence(db, req)
  );

  // 2. Batch-parse request rules (15 cases/call)
  console.log(`[pipeline] Parsing request rules...`);
  const rulesByCase = await parseRequestRulesBatch(bundles, llm, cache, 15);

  // 3. Deduplicate and analyze needed creatives once per unique ad across the whole batch
  const creativeByCase = new Map<string, Map<string, CreativeAnalysis>>();
  if (llm) {
    const adTasks = new Map<
      string,
      { adId: string; bundle: CaseEvidenceBundle; segs: Set<number> }
    >();
    const targetsByCase = new Map<string, string[]>();

    for (const b of bundles) {
      const gate = shouldAnalyzeCreatives(b);
      if (!gate.needed) {
        creativeByCase.set(b.request.case_id, new Map());
        continue;
      }
      targetsByCase.set(b.request.case_id, gate.targetAdIds);
      for (const adId of gate.targetAdIds) {
        const ad = b.ads.byId.get(adId);
        if (!ad) continue;
        const entry = adTasks.get(adId) ?? { adId, bundle: b, segs: new Set<number>() };
        for (const p of [...b.eligiblePerformance, ...b.ineligiblePerformance]) {
          if (p.delivery.ad_id !== adId) continue;
          const segs: VideoSegmentMetric[] =
            b.videoSegments.get(p.delivery.delivery_id) ?? [];
          for (const s of segs) {
            entry.segs.add(s.segment_start_ms + 200);
            entry.segs.add(Math.round((s.segment_start_ms + s.segment_end_ms) / 2));
            entry.segs.add(Math.max(0, s.segment_end_ms - 200));
          }
        }
        adTasks.set(adId, entry);
      }
    }

    console.log(`[pipeline] Analyzing ${adTasks.size} unique creatives...`);
    const analyzedByAd = new Map<string, CreativeAnalysis>();
    for (const [adId, task] of adTasks) {
      const ad = task.bundle.ads.byId.get(adId);
      if (!ad) continue;
      const res = await analyzeAdCreative(
        ad,
        db.datasetDir,
        llm,
        cache,
        [...task.segs].sort((a, b) => a - b)
      );
      analyzedByAd.set(adId, res);
    }

    for (const b of bundles) {
      const m = new Map<string, CreativeAnalysis>();
      for (const adId of targetsByCase.get(b.request.case_id) ?? []) {
        const a = analyzedByAd.get(adId);
        if (a) m.set(adId, a);
      }
      creativeByCase.set(b.request.case_id, m);
    }
  } else {
    for (const b of bundles) creativeByCase.set(b.request.case_id, new Map());
  }

  // 4. Deterministic metrics, slot checks, allocations, and test feasibility
  const narrativeInputs: NarrativeBatchInput[] = [];
  for (const b of bundles) {
    const cid = b.request.case_id;
    const rules = rulesByCase.get(cid)!;
    const creativeAnalyses = creativeByCase.get(cid) ?? new Map();
    const slotCheck = await verifySlotCreativeEligibility(
      b,
      rules.slot_creative_constraints,
      creativeAnalyses,
      llm,
      cache
    );

    const unitValueByAd = new Map<string, UnitValueSpec>();
    for (const uv of rules.unit_values) {
      unitValueByAd.set(uv.ad_id, {
        value_usd: uv.value_usd,
        effective_on: uv.effective_on ?? undefined,
      });
    }

    const candidates = computeCandidateMetrics(
      b.request,
      b.scopes.eligibleScopes,
      b.eligiblePerformance,
      b.limits,
      { unitValueByAd }
    );

    const allocation = allocateBudget(b.request, b.scopes.eligibleScopes, candidates, {
      excludedPairs: slotCheck.excludedPairs,
      sharedCaps: rules.shared_caps,
      mode: rules.allocation_mode,
      requirePositiveNetValue: rules.require_positive_net_value,
      blockQuotes: rules.block_quotes.map((bq) => ({
        ad_id: bq.ad_id,
        scope_id: bq.scope_id ?? undefined,
        quote_usd: bq.quote_usd,
        whole_outcome_projection: bq.whole_outcome_projection,
      })),
    });

    const testFeasibilities = rules.proposed_test_specs.map((spec) =>
      computeTestFeasibility(
        {
          arm_media_cost_usd: spec.arm_media_cost_usd,
          setup_fee_usd: spec.setup_fee_usd,
          slot_start_date: spec.slot_start_date ?? undefined,
          min_recipients_per_arm: spec.min_recipients_per_arm ?? undefined,
          available_recipients_per_arm: spec.available_recipients_per_arm ?? undefined,
          daily_capacity_per_arm: spec.daily_capacity_per_arm ?? undefined,
          review_days: spec.review_days ?? undefined,
          decision_deadline: b.request.decision_deadline,
        },
        allocation.unallocated_budget_usd
      )
    );

    narrativeInputs.push({
      bundle: b,
      rules,
      candidates,
      allocation,
      testFeasibilities,
      creativeAnalyses,
    });
  }

  // 5. Batch-generate grounded narratives (5 cases/call)
  const narrativesByCase = await writeGroundedNarrativeBatch(
    narrativeInputs,
    llm,
    5,
    cache
  );

  // 6. Assemble OutputRows and write traces
  if (traceDir) fs.mkdirSync(traceDir, { recursive: true });
  return narrativeInputs.map((ni) => {
    const req = ni.bundle.request;
    const narrative = narrativesByCase.get(req.case_id)!;
    const row: OutputRow = {
      case_id: req.case_id,
      allocations_json: ni.allocation.allocations,
      unallocated_budget_usd: ni.allocation.unallocated_budget_usd,
      decision_metrics_json: ni.candidates.map((c) => c.decision_metric),
      creative_recommendations_json: narrative.creative_recommendations,
      comparisons_json: narrative.comparisons,
      evidence_refs_json: narrative.evidence_refs,
      rationale: narrative.rationale,
    };

    if (traceDir) {
      fs.writeFileSync(
        path.join(traceDir, `${req.case_id}.json`),
        JSON.stringify(
          {
            case_id: req.case_id,
            campaign_id: req.campaign_id,
            as_of: req.as_of,
            decision_deadline: req.decision_deadline,
            retrieved_scope_ids: ni.bundle.scopes.allScopes.map((s) => s.scope_id),
            eligible_scope_ids: ni.bundle.scopes.eligibleScopes.map((s) => s.scope_id),
            parsed_rules: ni.rules,
            creative_analyses: [...ni.creativeAnalyses.values()],
            test_feasibilities: ni.testFeasibilities,
            output: row,
          },
          null,
          2
        ),
        'utf8'
      );
    }

    return row;
  });
}
