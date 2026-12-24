import { AllocationItem, CaseScope, MarketingRequest } from '../types.js';
import { pairKey } from '../retrieval/limits.js';
import { CandidateEvaluation, round2 } from './metrics.js';

export interface BlockQuoteOption {
  ad_id: string;
  scope_id?: string;
  quote_usd: number;
  whole_outcome_projection?: boolean;
}

export interface SharedCapRule {
  ad_ids: string[];
  max_spend_usd: number;
}

export interface AllocatorOptions {
  /** Pairs (scope_id|ad_id) excluded by creative/slot/policy verification */
  excludedPairs?: Set<string>;
  /** Shared spend caps covering multiple ads together */
  sharedCaps?: SharedCapRule[];
  /** 'greedy' (default) or 'single_block' (book at most one complete block) */
  mode?: 'greedy' | 'single_block';
  /** Quoted discrete blocks when mode === 'single_block' */
  blockQuotes?: BlockQuoteOption[];
  /** Require positive projected net value to allocate (for net_value single_block) */
  requirePositiveNetValue?: boolean;
}

export interface AllocationResult {
  allocations: AllocationItem[];
  unallocated_budget_usd: number;
  selected_candidates: Array<{
    candidate: CandidateEvaluation;
    allocation_usd: number;
    projected_outcomes?: number;
    projected_net_value?: number;
  }>;
  skipped_reasons: Array<{ ad_id: string; scope_id: string; reasons: string[] }>;
}

export function allocateBudget(
  request: MarketingRequest,
  eligibleScopes: CaseScope[],
  candidates: CandidateEvaluation[],
  options: AllocatorOptions = {}
): AllocationResult {
  const totalBudget = round2(Math.max(0, request.budget_usd));
  const excludedPairs = options.excludedPairs ?? new Set<string>();
  const mode = options.mode ?? 'greedy';

  const skipped_reasons: Array<{ ad_id: string; scope_id: string; reasons: string[] }> = [];
  const eligibleCandidates: CandidateEvaluation[] = [];

  for (const c of candidates) {
    const k = pairKey(c.scope.scope_id, c.ad_variant_id);
    if (excludedPairs.has(k)) {
      skipped_reasons.push({
        ad_id: c.ad_variant_id,
        scope_id: c.scope.scope_id,
        reasons: [...c.ineligibility_reasons, 'excluded_by_creative_or_slot_rule'],
      });
      continue;
    }
    if (c.ranking_score === null || c.ineligibility_reasons.length > 0) {
      skipped_reasons.push({
        ad_id: c.ad_variant_id,
        scope_id: c.scope.scope_id,
        reasons: c.ineligibility_reasons,
      });
      continue;
    }
    eligibleCandidates.push(c);
  }

  if (totalBudget <= 0 || eligibleCandidates.length === 0) {
    return {
      allocations: [],
      unallocated_budget_usd: totalBudget,
      selected_candidates: [],
      skipped_reasons,
    };
  }

  if (mode === 'single_block') {
    return allocateSingleBlock(
      request,
      totalBudget,
      eligibleCandidates,
      options,
      skipped_reasons
    );
  }

  // Default greedy mode
  const sorted = [...eligibleCandidates].sort((a, b) => {
    const diff = (b.ranking_score ?? -Infinity) - (a.ranking_score ?? -Infinity);
    if (Math.abs(diff) > 1e-12) return diff;
    return (
      a.scope.scope_id.localeCompare(b.scope.scope_id) ||
      a.ad_variant_id.localeCompare(b.ad_variant_id)
    );
  });

  const remScopeCap = new Map<string, number>();
  for (const s of eligibleScopes) {
    remScopeCap.set(s.scope_id, s.max_spend_usd ?? Infinity);
  }
  const sharedCapState = (options.sharedCaps ?? []).map((sc) => ({
    adSet: new Set(sc.ad_ids),
    rem: sc.max_spend_usd,
  }));

  let remBudget = totalBudget;
  const allocations: AllocationItem[] = [];
  const selected_candidates: AllocationResult['selected_candidates'] = [];

  for (const c of sorted) {
    if (remBudget <= 1e-9) break;
    const scRem = remScopeCap.get(c.scope.scope_id) ?? 0;
    const adCap = c.ad_limit?.max_spend_usd ?? Infinity;
    let sharedRem = Infinity;
    for (const sc of sharedCapState) {
      if (sc.adSet.has(c.ad_variant_id)) {
        sharedRem = Math.min(sharedRem, sc.rem);
      }
    }
    const amt = round2(Math.min(remBudget, scRem, adCap, sharedRem));
    if (amt > 0) {
      allocations.push({
        ad_variant_id: c.ad_variant_id,
        scope: { scope_id: c.scope.scope_id },
        allocation_usd: amt,
      });
      selected_candidates.push({ candidate: c, allocation_usd: amt });
      remBudget = round2(remBudget - amt);
      remScopeCap.set(
        c.scope.scope_id,
        scRem === Infinity ? Infinity : round2(scRem - amt)
      );
      for (const sc of sharedCapState) {
        if (sc.adSet.has(c.ad_variant_id)) {
          sc.rem = round2(Math.max(0, sc.rem - amt));
        }
      }
    }
  }

  const allocatedTotal = round2(
    allocations.reduce((s, a) => s + a.allocation_usd, 0)
  );
  const unallocated = round2(Math.max(0, totalBudget - allocatedTotal));

  return {
    allocations,
    unallocated_budget_usd: unallocated,
    selected_candidates,
    skipped_reasons,
  };
}

function allocateSingleBlock(
  request: MarketingRequest,
  totalBudget: number,
  eligibleCandidates: CandidateEvaluation[],
  options: AllocatorOptions,
  skipped_reasons: Array<{ ad_id: string; scope_id: string; reasons: string[] }>
): AllocationResult {
  const quotes = options.blockQuotes ?? [];
  let best: {
    candidate: CandidateEvaluation;
    quote_usd: number;
    score: number;
    projected_outcomes: number;
    projected_net_value?: number;
  } | null = null;

  for (const c of eligibleCandidates) {
    const matchingQuotes = quotes.filter(
      (q) =>
        q.ad_id === c.ad_variant_id &&
        (q.scope_id === undefined || q.scope_id === c.scope.scope_id)
    );
    const quoteList =
      matchingQuotes.length > 0
        ? matchingQuotes
        : [{ ad_id: c.ad_variant_id, scope_id: c.scope.scope_id, quote_usd: totalBudget, whole_outcome_projection: true }];

    for (const q of quoteList) {
      const scopeCap = c.scope.max_spend_usd ?? Infinity;
      const adCap = c.ad_limit?.max_spend_usd ?? Infinity;
      if (q.quote_usd <= 0 || q.quote_usd > totalBudget || q.quote_usd > scopeCap || q.quote_usd > adCap) {
        skipped_reasons.push({
          ad_id: c.ad_variant_id,
          scope_id: c.scope.scope_id,
          reasons: [`block_quote_${q.quote_usd}_exceeds_budget_or_cap`],
        });
        continue;
      }

      const histOut = c.qualifying_outcomes ?? 0;
      const rawProjected = (q.quote_usd / c.spend_usd) * histOut;
      const projectedOutcomes =
        q.whole_outcome_projection !== false
          ? Math.floor(rawProjected + 1e-9)
          : rawProjected;

      let blockScore = projectedOutcomes;
      let projectedNetValue: number | undefined;

      if (request.objective === 'net_value') {
        if (c.effective_unit_value_usd === null) {
          skipped_reasons.push({
            ad_id: c.ad_variant_id,
            scope_id: c.scope.scope_id,
            reasons: ['missing_effective_unit_value'],
          });
          continue;
        }
        const netMarginPerUnit = c.effective_unit_value_usd - c.incentive_cost_usd;
        projectedNetValue = round2(projectedOutcomes * netMarginPerUnit - q.quote_usd);
        if ((options.requirePositiveNetValue ?? true) && projectedNetValue <= 0) {
          skipped_reasons.push({
            ad_id: c.ad_variant_id,
            scope_id: c.scope.scope_id,
            reasons: [`non_positive_projected_net_value(${projectedNetValue})`],
          });
          continue;
        }
        blockScore = projectedNetValue;
      } else if (request.objective === 'cost_per_outcome') {
        blockScore = projectedOutcomes > 0 ? projectedOutcomes / q.quote_usd : -Infinity;
      }

      if (projectedOutcomes <= 0) {
        skipped_reasons.push({
          ad_id: c.ad_variant_id,
          scope_id: c.scope.scope_id,
          reasons: ['zero_projected_outcomes'],
        });
        continue;
      }

      if (
        !best ||
        blockScore > best.score + 1e-9 ||
        (Math.abs(blockScore - best.score) <= 1e-9 &&
          (c.scope.scope_id + c.ad_variant_id).localeCompare(
            best.candidate.scope.scope_id + best.candidate.ad_variant_id
          ) < 0)
      ) {
        best = {
          candidate: c,
          quote_usd: round2(q.quote_usd),
          score: blockScore,
          projected_outcomes: projectedOutcomes,
          projected_net_value: projectedNetValue,
        };
      }
    }
  }

  if (!best) {
    return {
      allocations: [],
      unallocated_budget_usd: totalBudget,
      selected_candidates: [],
      skipped_reasons,
    };
  }

  return {
    allocations: [
      {
        ad_variant_id: best.candidate.ad_variant_id,
        scope: { scope_id: best.candidate.scope.scope_id },
        allocation_usd: best.quote_usd,
      },
    ],
    unallocated_budget_usd: round2(totalBudget - best.quote_usd),
    selected_candidates: [
      {
        candidate: best.candidate,
        allocation_usd: best.quote_usd,
        projected_outcomes: best.projected_outcomes,
        projected_net_value: best.projected_net_value,
      },
    ],
    skipped_reasons,
  };
}
