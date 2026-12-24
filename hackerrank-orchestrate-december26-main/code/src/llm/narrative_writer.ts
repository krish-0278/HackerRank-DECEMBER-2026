import { z } from 'zod';
import { AllocationResult } from '../engine/allocator.js';
import { CandidateEvaluation, evaluateSecondaryCheck, round2 } from '../engine/metrics.js';
import { TestFeasibilityResult } from '../engine/test_feasibility.js';
import { CaseEvidenceBundle } from '../retrieval/index.js';
import { DiskCache } from '../utils/cache.js';
import {
  ComparisonItem,
  ComparisonItemSchema,
  CreativeRecommendation,
  CreativeRecommendationSchema,
  EvidenceRef,
  EvidenceRefSchema,
} from '../types.js';
import { LlmClient } from './client.js';
import { CreativeAnalysis } from './creative_analyzer.js';
import { ParsedRequestRules } from './request_parser.js';

function mustIncludeCreativeRecommendation(
  bundle: CaseEvidenceBundle,
  candidates: CandidateEvaluation[]
): boolean {
  const q = bundle.request.question;
  const condZero = /only if the current cohort has a settled count of zero/i.test(q);
  const hasSettledZero = candidates.some((c) => c.qualifying_outcomes === 0);
  const asks =
    /propose .*test|draft a controlled test|recommend .*edit|new creative|opening[- ]shot|opening edit|test one line|testable sentence|make a .*version|follow-up.*test|specify a follow-up|sketch the .*test|delivery-message test|size cue|qualify them earlier/i.test(
      q
    );
  return asks && (!condZero || hasSettledZero);
}

const NarrativeLlmOutputSchema = z.object({
  creative_recommendations: z.array(CreativeRecommendationSchema).default([]),
  comparisons: z.array(ComparisonItemSchema).default([]),
  evidence_refs: z.array(EvidenceRefSchema).default([]),
  rationale: z.string().min(1),
});

function parseJsonClean(raw: string): unknown {
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
  return JSON.parse(trimmed);
}

export interface GroundedNarrativeResult {
  creative_recommendations: CreativeRecommendation[];
  comparisons: ComparisonItem[];
  evidence_refs: EvidenceRef[];
  rationale: string;
}

export function collectAllowedSourceIds(bundle: CaseEvidenceBundle): Set<string> {
  const allowed = new Set<string>([bundle.request.case_id, bundle.request.campaign_id]);
  for (const s of bundle.scopes.allScopes) allowed.add(s.scope_id);
  for (const a of bundle.ads.campaignAds) allowed.add(a.ad_id);
  for (const a of bundle.ads.peerAds) allowed.add(a.ad_id);
  for (const p of [...bundle.eligiblePerformance, ...bundle.ineligiblePerformance]) {
    allowed.add(p.delivery.delivery_id);
    for (const o of p.allVisibleOutcomes) allowed.add(o.report_id);
    for (const s of p.allVisibleSecondary) allowed.add(s.report_id);
  }
  for (const l of bundle.limits.visibleRows) allowed.add(l.limit_id);
  for (const t of bundle.abTests) allowed.add(t.comparison_id);
  for (const segs of bundle.videoSegments.values()) {
    for (const seg of segs) allowed.add(seg.segment_report_id);
  }
  for (const pb of bundle.peerBenchmarks) {
    allowed.add(pb.delivery.scope.scope_id);
    allowed.add(pb.delivery.delivery_id);
    if (pb.performance) {
      for (const o of pb.performance.allVisibleOutcomes) allowed.add(o.report_id);
      for (const s of pb.performance.allVisibleSecondary) allowed.add(s.report_id);
    }
  }
  return allowed;
}

export function buildDeterministicEvidenceRefs(
  bundle: CaseEvidenceBundle,
  candidates: CandidateEvaluation[],
  allocation: AllocationResult
): EvidenceRef[] {
  const refs: EvidenceRef[] = [];
  const seen = new Set<string>();
  const add = (source_id: string, detail: string) => {
    if (seen.has(source_id)) return;
    seen.add(source_id);
    refs.push({ source_id, detail });
  };

  const req = bundle.request;
  add(
    req.case_id,
    `${req.objective} budget $${req.budget_usd}, cutoff ${req.as_of}, secondary ${req.secondary_metric} ${req.secondary_operator} ${req.secondary_limit_pct}%`
  );

  for (const s of bundle.scopes.eligibleScopes) {
    add(s.scope_id, `Eligible scope (${s.region ?? s.country}, ${s.channel}); cap ${s.max_spend_usd ?? 'uncapped'}`);
  }
  for (const s of bundle.scopes.ineligibleScopes) {
    add(s.scope_id, `Ineligible scope (${s.region ?? s.country}, ${s.channel}); excluded from booking`);
  }
  for (const c of candidates) {
    add(c.ad_variant_id, `Candidate ad variant in ${c.scope.scope_id}`);
    for (const did of c.delivery_ids) add(did, `Delivery for ${c.ad_variant_id} in ${c.scope.scope_id} ($${c.spend_usd} spend)`);
    for (const oid of c.outcome_report_ids) add(oid, `Qualifying outcome snapshot for ${c.ad_variant_id}`);
    for (const sid of c.secondary_report_ids) add(sid, `Secondary metric snapshot for ${c.ad_variant_id}`);
    if (c.ad_limit) add(c.ad_limit.limit_id, `Active ad limit for ${c.ad_variant_id} in ${c.scope.scope_id}`);
  }
  // Include top-outcome ineligible deliveries (commonly referenced to explain why archive/ineligible scopes are excluded)
  if (bundle.ineligiblePerformance.length > 0) {
    const sortedInelig = [...bundle.ineligiblePerformance].sort(
      (a, b) => (b.latestPrimaryOutcome?.count ?? 0) - (a.latestPrimaryOutcome?.count ?? 0)
    );
    const top = sortedInelig[0];
    if (top) {
      add(
        top.delivery.delivery_id,
        `Ineligible scope delivery (${top.delivery.ad_id} in ${top.delivery.scope_id}, count=${top.latestPrimaryOutcome?.count ?? 'null'})`
      );
    }
  }
  for (const t of bundle.abTests) {
    add(t.comparison_id, `Completed A/B comparison reported ${t.reported_on}`);
  }
  for (const sel of allocation.selected_candidates) {
    add(sel.candidate.ad_variant_id, `Funded ad variant ($${sel.allocation_usd})`);
  }
  if (/peer|competitor|benchmark|dunkin|meesho|new balance|ford|google pixel|best buy|anker|lindt|square/i.test(req.question)) {
    for (const pb of bundle.peerBenchmarks) {
      add(pb.delivery.ad_id, `Peer benchmark ad (${pb.ad?.brand ?? 'peer'})`);
      add(pb.delivery.delivery_id, `Peer benchmark delivery in ${pb.delivery.scope.scope_id}`);
      add(pb.delivery.scope.scope_id, `Peer benchmark scope (${pb.delivery.scope.region ?? pb.delivery.scope.country})`);
    }
  }
  for (const segs of bundle.videoSegments.values()) {
    for (const seg of segs) {
      add(
        seg.segment_report_id,
        `Segment ${seg.segment_start_ms}-${seg.segment_end_ms}ms: ${seg.playbacks_at_start}->${seg.playbacks_at_end} playbacks, ${seg.cta_clicks ?? 0} CTA clicks`
      );
    }
  }
  return refs;
}

export function buildDeterministicAnalyzedComparisons(
  bundle: CaseEvidenceBundle
): ComparisonItem[] {
  const req = bundle.request;
  return bundle.abTests.map((t) => {
    const armFindings = t.arms.map((a) => {
      const cpo =
        a.pooled_outcomes !== null && a.pooled_outcomes > 0
          ? `$${round2(a.total_spend_usd / a.pooled_outcomes)} CPO`
          : 'no confirmed outcomes';
      const secCheck = evaluateSecondaryCheck(
        a.pooled_sec_numerator,
        a.pooled_sec_denominator,
        req.secondary_operator,
        req.secondary_limit_pct
      );
      const secTxt =
        secCheck.valuePct !== null
          ? `${secCheck.valuePct}% (${a.pooled_sec_numerator}/${a.pooled_sec_denominator}, ${secCheck.meetsLimit ? 'passes' : 'fails'} ${req.secondary_operator} ${req.secondary_limit_pct}%)`
          : `pending${a.pending_settles_on.length ? ` (settles ${a.pending_settles_on.join(',')})` : ''}`;
      return `${a.arm_id} (${a.ad_ids.join(',')}, deliveries ${a.delivery_ids.join(',')}): $${a.total_spend_usd} spend, ${a.pooled_outcomes ?? 'pending'} outcomes (${cpo}), secondary ${secTxt}`;
    });

    return {
      status: 'analyzed' as const,
      comparison_id: t.comparison_id,
      arms: t.arms.map((a) => a.arm_id),
      varied: t.arms.map((a) => a.changed_element),
      held_fixed: [t.arms[0]?.held_fixed ?? 'audience, placement, spend'],
      finding: armFindings.join(' | '),
    };
  });
}

export async function writeGroundedNarrative(
  bundle: CaseEvidenceBundle,
  rules: ParsedRequestRules,
  candidates: CandidateEvaluation[],
  allocation: AllocationResult,
  testFeasibilities: TestFeasibilityResult[],
  creativeAnalyses: Map<string, CreativeAnalysis>,
  llm: LlmClient | null
): Promise<GroundedNarrativeResult> {
  const allowedIds = collectAllowedSourceIds(bundle);
  const detRefs = buildDeterministicEvidenceRefs(bundle, candidates, allocation);
  const detAnalyzed = buildDeterministicAnalyzedComparisons(bundle);

  if (!llm) {
    // Offline deterministic baseline (used only when --offline dev testing without API key)
    const comparisons: ComparisonItem[] = [...detAnalyzed];
    if (rules.asks_test_proposal) {
      const f = testFeasibilities[0];
      comparisons.push({
        status: 'proposed',
        comparison_id: null,
        arms: ['current variant', 'proposed test variant'],
        varied: ['targeted creative or copy element'],
        held_fixed: ['eligible audience', 'placement', 'offer', 'spend per arm'],
        decision_rule: `Switch if primary ${bundle.request.objective} improves and ${bundle.request.secondary_metric} stays ${bundle.request.secondary_operator} ${bundle.request.secondary_limit_pct}% after both arms settle.`,
        ...(f
          ? {
              estimated_cost_usd: f.estimated_cost_usd,
              available_for_test_usd: f.available_for_test_usd,
              fits_budget: f.fits_budget,
              ...(f.fits_deadline !== undefined ? { fits_deadline: f.fits_deadline } : {}),
            }
          : {}),
      });
    }

    const rationale =
      allocation.allocations.length > 0
        ? `Funded ${allocation.allocations.map((a) => `${a.ad_variant_id} in ${a.scope.scope_id} ($${a.allocation_usd})`).join(', ')}; unallocated $${allocation.unallocated_budget_usd}.`
        : `No eligible placement met all constraints at cutoff ${bundle.request.as_of}; left $${allocation.unallocated_budget_usd} unallocated.`;

    return {
      creative_recommendations: [],
      comparisons,
      evidence_refs: detRefs,
      rationale,
    };
  }

  const candidateFacts = candidates.map((c) => ({
    ad_variant_id: c.ad_variant_id,
    scope_id: c.scope.scope_id,
    region: c.scope.region ?? c.scope.country,
    scope_cap: c.scope.max_spend_usd,
    ad_limit: c.ad_limit
      ? { limit_id: c.ad_limit.limit_id, max_spend_usd: c.ad_limit.max_spend_usd, remaining_capacity: c.ad_limit.remaining_capacity }
      : null,
    metric: c.decision_metric,
    ineligibility_reasons: c.ineligibility_reasons,
    ad_copy: bundle.ads.byId.get(c.ad_variant_id)?.ad_copy ?? null,
    cta: bundle.ads.byId.get(c.ad_variant_id)?.cta ?? null,
  }));

  const videoSegFacts = [...bundle.videoSegments.entries()].map(([delId, segs]) => ({
    delivery_id: delId,
    segments: segs.map((s) => ({
      segment_report_id: s.segment_report_id,
      range: `${(s.segment_start_ms / 1000).toFixed(1)}s-${(s.segment_end_ms / 1000).toFixed(1)}s`,
      playbacks_at_start: s.playbacks_at_start,
      playbacks_at_end: s.playbacks_at_end,
      cta_clicks: s.cta_clicks,
      cta_per_100_starts:
        s.playbacks_at_start > 0 && s.cta_clicks !== null
          ? round2((s.cta_clicks / s.playbacks_at_start) * 100)
          : null,
    })),
  }));

  const mustCreative = mustIncludeCreativeRecommendation(bundle, candidates);
  const systemPrompt = [
    'You are a senior marketing analytics writer.',
    'STRICT GROUNDING RULES:',
    '1. All allocations, budgets, metrics, and pass/fail checks are ALREADY computed. NEVER alter any number or invent any ID.',
    '2. Every source_id in evidence_refs or creative_recommendations MUST come from the allowed_source_ids list.',
    '3. Keep rationale concise (2-4 sentences) answering the exact user question with verified figures.',
    mustCreative
      ? '4. REQUIRED: You MUST populate creative_recommendations with at least one concrete grounded entry citing a real ad_variant_id and source_id from allowed_source_ids.'
      : '4. When asks_creative_recommendation is true (unless gated by an unmet condition like "only if settled count of zero"), you MUST populate creative_recommendations with at least one grounded creative/copy/video change citing a real ad_variant_id and source_id; otherwise return [].',
    '5. For completed A/B tests, include status="analyzed" with exact comparison_id and arms. For proposed tests, include status="proposed", comparison_id=null, and any precomputed feasibility fields. If neither applies, return [].',
    '6. Return ONLY a JSON object matching this exact schema:',
    '{',
    '  "creative_recommendations": [{"ad_variant_id": "ad_XX" | null, "element": "string", "proposed_change": "string", "reference": "optional string", "reason": "optional string", "source_id": "optional allowed source_id"}],',
    '  "comparisons": [{"status": "analyzed" | "proposed", "comparison_id": "ab-test_XX" | null, "arms": ["string"], "varied": ["string"], "held_fixed": ["string"], "finding": "for analyzed", "decision_rule": "for proposed", "estimated_cost_usd": number, "available_for_test_usd": number, "fits_budget": boolean}],',
    '  "evidence_refs": [{"source_id": "allowed_source_id", "detail": "concise claim supported"}],',
    '  "rationale": "2-4 sentence explanation"',
    '}',
  ].join('\n');

  const userPrompt = JSON.stringify({
    request: bundle.request,
    brief_title: bundle.brief.title,
    parsed_rules: rules,
    deterministic_allocations: allocation.allocations,
    unallocated_budget_usd: allocation.unallocated_budget_usd,
    candidate_metrics: candidateFacts,
    ineligible_scopes: bundle.scopes.ineligibleScopes.map((s) => ({
      scope_id: s.scope_id,
      region: s.region ?? s.country,
      audience: s.audience,
    })),
    analyzed_ab_tests_deterministic: detAnalyzed,
    ab_test_raw: bundle.abTests,
    test_feasibility_deterministic: testFeasibilities,
    video_segments: videoSegFacts,
    creative_analyses: [...creativeAnalyses.values()],
    peer_benchmarks: bundle.peerBenchmarks.map((pb) => ({
      scope: pb.delivery.scope,
      ad: pb.ad,
      spend_usd: pb.delivery.spend_usd,
      outcome: pb.performance?.latestPrimaryOutcome ?? null,
      secondary: pb.performance?.latestSecondary ?? null,
    })),
    base_evidence_refs: detRefs,
    allowed_source_ids: [...allowedIds],
  });

  let parsed: z.infer<typeof NarrativeLlmOutputSchema> | null = null;
  let lastPrompt = userPrompt;
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await llm.generate({
      purpose: 'narrative_writer',
      systemPrompt,
      userPrompt: lastPrompt,
      temperature: 0,
      jsonMode: true,
    });
    try {
      const candidate = NarrativeLlmOutputSchema.parse(parseJsonClean(res.text));
      if (mustCreative && candidate.creative_recommendations.length === 0 && attempt === 0) {
        lastPrompt = `${userPrompt}\n\nIMPORTANT: This request requires a concrete entry in creative_recommendations (non-empty array). Populate creative_recommendations with ad_variant_id, element, proposed_change, and a valid source_id from allowed_source_ids.`;
        continue;
      }
      parsed = candidate;
      break;
    } catch (err) {
      lastPrompt = `${userPrompt}\n\nPREVIOUS OUTPUT FAILED SCHEMA VALIDATION (${(err as Error).message.slice(0, 300)}). Return strict JSON matching the exact schema.`;
    }
  }
  if (!parsed) {
    console.warn(`[narrative_writer] fallback deterministic narrative for ${bundle.request.case_id}`);
    return {
      creative_recommendations: [],
      comparisons: detAnalyzed,
      evidence_refs: detRefs,
      rationale:
        allocation.allocations.length > 0
          ? `Funded ${allocation.allocations.map((a) => `${a.ad_variant_id} in ${a.scope.scope_id} ($${a.allocation_usd})`).join(', ')}; unallocated $${allocation.unallocated_budget_usd}.`
          : `No eligible placement met all constraints at cutoff ${bundle.request.as_of}; left $${allocation.unallocated_budget_usd} unallocated.`,
    };
  }

  // Deterministically merge base_evidence_refs with LLM-refined evidence_refs (never drop report/delivery/limit IDs)
  const refMap = new Map<string, EvidenceRef>();
  for (const r of detRefs) refMap.set(r.source_id, r);
  for (const r of parsed.evidence_refs) {
    if (allowedIds.has(r.source_id)) {
      refMap.set(r.source_id, r);
    }
  }
  const finalRefs = [...refMap.values()];

  const sanitizedCreative = parsed.creative_recommendations.map((cr) => {
    const { source_id, ...rest } = cr;
    return {
      ...rest,
      ad_variant_id:
        cr.ad_variant_id && allowedIds.has(cr.ad_variant_id) ? cr.ad_variant_id : null,
      ...(source_id && allowedIds.has(source_id) ? { source_id } : {}),
    };
  });

  const finalComparisons: ComparisonItem[] = parsed.comparisons.map((cmp) => {
    if (cmp.status === 'analyzed') {
      const validId =
        cmp.comparison_id && allowedIds.has(cmp.comparison_id) ? cmp.comparison_id : null;
      return {
        status: 'analyzed' as const,
        comparison_id: validId,
        arms: cmp.arms,
        varied: cmp.varied,
        held_fixed: cmp.held_fixed,
        ...(cmp.finding !== undefined ? { finding: cmp.finding } : {}),
      };
    }
    const f = testFeasibilities[0];
    if (!f) {
      return {
        status: 'proposed' as const,
        comparison_id: null,
        arms: cmp.arms,
        varied: cmp.varied,
        held_fixed: cmp.held_fixed,
        ...(cmp.decision_rule !== undefined ? { decision_rule: cmp.decision_rule } : {}),
      };
    }
    return {
      status: 'proposed' as const,
      comparison_id: null,
      arms: cmp.arms,
      varied: cmp.varied,
      held_fixed: cmp.held_fixed,
      ...(cmp.decision_rule !== undefined ? { decision_rule: cmp.decision_rule } : {}),
      estimated_cost_usd: f.estimated_cost_usd,
      available_for_test_usd: f.available_for_test_usd,
      fits_budget: f.fits_budget,
      ...(f.fits_deadline !== undefined ? { fits_deadline: f.fits_deadline } : {}),
    };
  });

  return {
    creative_recommendations: sanitizedCreative,
    comparisons: finalComparisons,
    evidence_refs: finalRefs,
    rationale: parsed.rationale,
  };
}

export interface NarrativeBatchInput {
  bundle: CaseEvidenceBundle;
  rules: ParsedRequestRules;
  candidates: CandidateEvaluation[];
  allocation: AllocationResult;
  testFeasibilities: TestFeasibilityResult[];
  creativeAnalyses: Map<string, CreativeAnalysis>;
}

function finalizeNarrativeOutput(
  item: NarrativeBatchInput,
  parsed: z.infer<typeof NarrativeLlmOutputSchema>
): GroundedNarrativeResult {
  const allowedIds = collectAllowedSourceIds(item.bundle);
  const detRefs = buildDeterministicEvidenceRefs(item.bundle, item.candidates, item.allocation);

  const refMap = new Map<string, EvidenceRef>();
  for (const r of detRefs) refMap.set(r.source_id, r);
  for (const r of parsed.evidence_refs) {
    if (allowedIds.has(r.source_id)) refMap.set(r.source_id, r);
  }
  const finalRefs = [...refMap.values()];

  const sanitizedCreative = parsed.creative_recommendations.map((cr) => {
    const { source_id, ...rest } = cr;
    return {
      ...rest,
      ad_variant_id:
        cr.ad_variant_id && allowedIds.has(cr.ad_variant_id) ? cr.ad_variant_id : null,
      ...(source_id && allowedIds.has(source_id) ? { source_id } : {}),
    };
  });

  const finalComparisons: ComparisonItem[] = parsed.comparisons.map((cmp) => {
    if (cmp.status === 'analyzed') {
      const validId =
        cmp.comparison_id && allowedIds.has(cmp.comparison_id) ? cmp.comparison_id : null;
      return {
        status: 'analyzed' as const,
        comparison_id: validId,
        arms: cmp.arms,
        varied: cmp.varied,
        held_fixed: cmp.held_fixed,
        ...(cmp.finding !== undefined ? { finding: cmp.finding } : {}),
      };
    }
    const f = item.testFeasibilities[0];
    if (!f) {
      return {
        status: 'proposed' as const,
        comparison_id: null,
        arms: cmp.arms,
        varied: cmp.varied,
        held_fixed: cmp.held_fixed,
        ...(cmp.decision_rule !== undefined ? { decision_rule: cmp.decision_rule } : {}),
      };
    }
    return {
      status: 'proposed' as const,
      comparison_id: null,
      arms: cmp.arms,
      varied: cmp.varied,
      held_fixed: cmp.held_fixed,
      ...(cmp.decision_rule !== undefined ? { decision_rule: cmp.decision_rule } : {}),
      estimated_cost_usd: f.estimated_cost_usd,
      available_for_test_usd: f.available_for_test_usd,
      fits_budget: f.fits_budget,
      ...(f.fits_deadline !== undefined ? { fits_deadline: f.fits_deadline } : {}),
    };
  });

  return {
    creative_recommendations: sanitizedCreative,
    comparisons: finalComparisons,
    evidence_refs: finalRefs,
    rationale: parsed.rationale,
  };
}

export async function writeGroundedNarrativeBatch(
  items: NarrativeBatchInput[],
  llm: LlmClient | null,
  batchSize = 4,
  cache?: DiskCache
): Promise<Map<string, GroundedNarrativeResult>> {
  const results = new Map<string, GroundedNarrativeResult>();
  if (!llm) {
    for (const item of items) {
      results.set(
        item.bundle.request.case_id,
        await writeGroundedNarrative(
          item.bundle,
          item.rules,
          item.candidates,
          item.allocation,
          item.testFeasibilities,
          item.creativeAnalyses,
          null
        )
      );
    }
    return results;
  }

  const systemPrompt = [
    'You are a senior marketing analytics writer.',
    'STRICT GROUNDING RULES:',
    '1. All allocations, budgets, metrics, and pass/fail checks are ALREADY computed. NEVER alter any number or invent any ID.',
    '2. Every source_id in evidence_refs or creative_recommendations MUST come from that case\'s allowed_source_ids.',
    '3. Keep rationale concise (2-4 sentences) answering the exact user question with verified figures.',
    '4. When asks_creative_recommendation is true (unless gated by an unmet condition like "only if settled count of zero"), you MUST populate creative_recommendations with at least one grounded creative/copy/video change citing a real ad_variant_id and source_id; otherwise return [].',
    '5. For completed A/B tests, include status="analyzed" with exact comparison_id and arms. For proposed tests, include status="proposed", comparison_id=null, and precomputed feasibility fields. If neither applies, return [].',
    '6. Return ONLY a JSON object mapping each case_id string to:',
    '{',
    '  "creative_recommendations": [{"ad_variant_id": "ad_XX" | null, "element": "string", "proposed_change": "string", "reference": "optional", "reason": "optional", "source_id": "optional"}],',
    '  "comparisons": [{"status": "analyzed" | "proposed", "comparison_id": "ab-test_XX" | null, "arms": ["string"], "varied": ["string"], "held_fixed": ["string"], "finding": "for analyzed", "decision_rule": "for proposed", "estimated_cost_usd": number, "available_for_test_usd": number, "fits_budget": boolean}],',
    '  "evidence_refs": [{"source_id": "allowed_source_id", "detail": "concise claim supported"}],',
    '  "rationale": "2-4 sentence explanation"',
    '}',
  ].join('\n');

  const uncachedItems: Array<{ item: NarrativeBatchInput; sig: string }> = [];
  for (const it of items) {
    const sig = JSON.stringify({
      cid: it.bundle.request.case_id,
      alloc: it.allocation.allocations,
      unalloc: it.allocation.unallocated_budget_usd,
      rules: it.rules,
      creatives: [...it.creativeAnalyses.keys()],
    });
    const cached = cache?.get<GroundedNarrativeResult>('narr_v1', sig);
    if (cached) {
      llm.usage.record(
        'narrative_writer',
        { provider: llm.provider, model: llm.model, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 },
        true
      );
      results.set(it.bundle.request.case_id, cached);
    } else {
      uncachedItems.push({ item: it, sig });
    }
  }

  for (let i = 0; i < uncachedItems.length; i += batchSize) {
    const batchPairs = uncachedItems.slice(i, i + batchSize);
    const slice = batchPairs.map((p) => p.item);
    const sigByCase = new Map(batchPairs.map((p) => [p.item.bundle.request.case_id, p.sig]));
    console.log(`[narrative] batch ${Math.floor(i / batchSize) + 1}/${Math.ceil(uncachedItems.length / batchSize)} (${slice.map((s) => s.bundle.request.case_id).join(', ')})`);
    const payload = slice.map((it) => {
      const allowedIds = collectAllowedSourceIds(it.bundle);
      const detAnalyzed = buildDeterministicAnalyzedComparisons(it.bundle);
      return {
        case_id: it.bundle.request.case_id,
        question: it.bundle.request.question,
        as_of: it.bundle.request.as_of,
        decision_deadline: it.bundle.request.decision_deadline,
        budget_usd: it.bundle.request.budget_usd,
        objective: it.bundle.request.objective,
        secondary_rule: `${it.bundle.request.secondary_metric} ${it.bundle.request.secondary_operator} ${it.bundle.request.secondary_limit_pct}%`,
        asks_creative_recommendation: mustIncludeCreativeRecommendation(it.bundle, it.candidates),
        asks_test_proposal: it.rules.asks_test_proposal,
        deterministic_allocations: it.allocation.allocations,
        unallocated_budget_usd: it.allocation.unallocated_budget_usd,
        candidate_metrics: it.candidates.map((c) => ({
          ad_variant_id: c.ad_variant_id,
          scope_id: c.scope.scope_id,
          region: c.scope.region ?? c.scope.country,
          primary: c.decision_metric.primary,
          secondary: c.decision_metric.secondary,
          ineligible: c.ineligibility_reasons,
          ad_copy: it.bundle.ads.byId.get(c.ad_variant_id)?.ad_copy ?? null,
          cta: it.bundle.ads.byId.get(c.ad_variant_id)?.cta ?? null,
        })),
        ineligible_scopes: it.bundle.scopes.ineligibleScopes.map((s) => ({
          scope_id: s.scope_id,
          region: s.region ?? s.country,
        })),
        analyzed_ab_tests: detAnalyzed,
        test_feasibility: it.testFeasibilities,
        video_segments: [...it.bundle.videoSegments.entries()].map(([delId, segs]) => ({
          delivery_id: delId,
          segments: segs.map((s) => ({
            id: s.segment_report_id,
            range: `${(s.segment_start_ms / 1000).toFixed(1)}s-${(s.segment_end_ms / 1000).toFixed(1)}s`,
            starts: s.playbacks_at_start,
            ends: s.playbacks_at_end,
            cta_clicks: s.cta_clicks,
          })),
        })),
        creative_analyses: [...it.creativeAnalyses.values()],
        peer_benchmarks: it.bundle.peerBenchmarks.map((pb) => ({
          scope_id: pb.delivery.scope.scope_id,
          ad_id: pb.delivery.ad_id,
          brand: pb.ad?.brand,
          copy: pb.ad?.ad_copy,
          spend_usd: pb.delivery.spend_usd,
          outcomes: pb.performance?.latestPrimaryOutcome?.count ?? null,
        })),
        allowed_source_ids: [...allowedIds],
      };
    });

    try {
      const res = await llm.generate({
        purpose: 'narrative_writer_batch',
        systemPrompt,
        userPrompt: JSON.stringify({ cases: payload }),
        temperature: 0,
        jsonMode: true,
      });
      const rawMap = z.record(NarrativeLlmOutputSchema).parse(parseJsonClean(res.text));
      for (const it of slice) {
        const cid = it.bundle.request.case_id;
        const needCr = mustIncludeCreativeRecommendation(it.bundle, it.candidates);
        let out: GroundedNarrativeResult;
        if (rawMap[cid] && (!needCr || rawMap[cid].creative_recommendations.length > 0)) {
          out = finalizeNarrativeOutput(it, rawMap[cid]);
        } else {
          out = await writeGroundedNarrative(
            it.bundle,
            it.rules,
            it.candidates,
            it.allocation,
            it.testFeasibilities,
            it.creativeAnalyses,
            llm
          );
        }
        cache?.set('narr_v1', sigByCase.get(cid)!, out);
        results.set(cid, out);
      }
    } catch (err) {
      console.warn(`[narrative] batch fallback (${slice.map((s) => s.bundle.request.case_id).join(',')}):`, (err as Error).message.slice(0, 180));
      for (const it of slice) {
        const cid = it.bundle.request.case_id;
        const out = await writeGroundedNarrative(
          it.bundle,
          it.rules,
          it.candidates,
          it.allocation,
          it.testFeasibilities,
          it.creativeAnalyses,
          llm
        );
        cache?.set('narr_v1', sigByCase.get(cid)!, out);
        results.set(cid, out);
      }
    }
  }

  return results;
}
