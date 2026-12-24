import {
  AdLimitRecord,
  CaseScope,
  DecisionMetricItem,
  MarketingRequest,
  MetricStatus,
} from '../types.js';
import { pairKey, ResolvedAdLimits } from '../retrieval/limits.js';
import { DeliveryPerformance, isProvisionalDefinition } from '../retrieval/performance.js';

export function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export interface UnitValueSpec {
  value_usd: number;
  effective_on?: string;
}

export interface MetricsOptions {
  /** Per-ad unit contribution overrides parsed from request question */
  unitValueByAd?: Map<string, UnitValueSpec>;
}

export interface CandidateEvaluation {
  ad_variant_id: string;
  scope: CaseScope;
  delivery_ids: string[];
  outcome_report_ids: string[];
  secondary_report_ids: string[];
  ad_limit: AdLimitRecord | null;
  spend_usd: number;
  qualifying_outcomes: number | null;
  secondary_numerator: number | null;
  secondary_denominator: number | null;
  decision_metric: DecisionMetricItem;
  /** Ranking score for greedy allocation (higher is better), null if not fundable */
  ranking_score: number | null;
  /** Effective unit value used for net_value objective, if applicable */
  effective_unit_value_usd: number | null;
  /** Effective incentive cost per outcome, if applicable */
  incentive_cost_usd: number;
  /** Reason(s) this candidate cannot be funded, if any */
  ineligibility_reasons: string[];
}

export function evaluateSecondaryCheck(
  numerator: number | null,
  denominator: number | null,
  operator: '<=' | '>=',
  limitPct: number
): { valuePct: number | null; status: MetricStatus; meetsLimit: boolean | null } {
  if (denominator === null || denominator <= 0) {
    return { valuePct: null, status: 'unavailable', meetsLimit: null };
  }
  if (numerator === null) {
    return { valuePct: null, status: 'pending', meetsLimit: null };
  }
  const rawPct = (numerator / denominator) * 100;
  const valuePct = round2(rawPct);
  const meetsLimit =
    operator === '<='
      ? rawPct <= limitPct + 1e-9
      : rawPct >= limitPct - 1e-9;
  return { valuePct, status: 'confirmed', meetsLimit };
}

export function computeCandidateMetrics(
  request: MarketingRequest,
  eligibleScopes: CaseScope[],
  eligiblePerformance: DeliveryPerformance[],
  limits: ResolvedAdLimits,
  options: MetricsOptions = {}
): CandidateEvaluation[] {
  const scopeById = new Map(eligibleScopes.map((s) => [s.scope_id, s]));

  // Group deliveries by (scope_id, ad_id) in insertion order
  const groups = new Map<string, DeliveryPerformance[]>();
  for (const perf of eligiblePerformance) {
    if (!scopeById.has(perf.delivery.scope_id)) continue;
    const k = pairKey(perf.delivery.scope_id, perf.delivery.ad_id);
    const arr = groups.get(k) ?? [];
    arr.push(perf);
    groups.set(k, arr);
  }

  const results: CandidateEvaluation[] = [];

  for (const [k, group] of groups) {
    const scope = scopeById.get(group[0].delivery.scope_id)!;
    const adId = group[0].delivery.ad_id;
    const adLimit = limits.activeByPair.get(k) ?? null;

    const deliveryIds = group.map((g) => g.delivery.delivery_id);
    const spendUsd = round2(group.reduce((s, g) => s + g.delivery.spend_usd, 0));

    // Aggregate primary outcomes across deliveries in the group
    let outcomeCountSum = 0;
    let outcomeMissing = false;
    let outcomePending = false;
    let outcomeProvisional = false;
    const outcomeReportIds: string[] = [];

    for (const g of group) {
      const o = g.latestPrimaryOutcome;
      if (!o) {
        outcomeMissing = true;
        continue;
      }
      outcomeReportIds.push(o.report_id);
      if (o.count === null) {
        outcomePending = true;
      } else {
        if (isProvisionalDefinition(o.measurement_definition)) {
          outcomeProvisional = true;
        }
        outcomeCountSum += o.count;
      }
    }

    let primaryStatus: MetricStatus = 'confirmed';
    let qualifyingOutcomes: number | null = outcomeCountSum;
    if (outcomePending) {
      primaryStatus = 'pending';
      qualifyingOutcomes = null;
    } else if (outcomeMissing) {
      primaryStatus = 'unavailable';
      qualifyingOutcomes = null;
    } else if (outcomeProvisional) {
      primaryStatus = 'partial_window';
    }

    // Aggregate secondary metric across deliveries in the group
    let secNumSum = 0;
    let secDenSum = 0;
    let secMissing = false;
    let secPending = false;
    let secZeroDen = false;
    const secondaryReportIds: string[] = [];

    for (const g of group) {
      const s = g.latestSecondary;
      if (!s) {
        secMissing = true;
        continue;
      }
      secondaryReportIds.push(s.report_id);
      if (s.denominator <= 0) {
        secZeroDen = true;
      }
      if (s.numerator === null) {
        secPending = true;
        secDenSum += s.denominator;
      } else {
        secNumSum += s.numerator;
        secDenSum += s.denominator;
      }
    }

    let secValue: number | null = null;
    let secStatus: MetricStatus = 'confirmed';
    let secMeetsLimit: boolean | null = null;
    let secNumOut: number | null = null;
    let secDenOut: number | null = null;

    if (secMissing || secZeroDen || secDenSum <= 0) {
      secStatus = 'unavailable';
      secNumOut = null;
      secDenOut = secMissing ? null : secDenSum;
    } else if (secPending) {
      secStatus = 'pending';
      secNumOut = null;
      secDenOut = secDenSum;
    } else {
      const check = evaluateSecondaryCheck(
        secNumSum,
        secDenSum,
        request.secondary_operator,
        request.secondary_limit_pct
      );
      secValue = check.valuePct;
      secStatus = check.status;
      secMeetsLimit = check.meetsLimit;
      secNumOut = secNumSum;
      secDenOut = secDenSum;
    }

    // Resolve unit value & incentive for net_value
    const incentiveCost = request.incentive_cost_usd ?? 0;
    let unitValue: number | null = request.outcome_value_usd;
    let unitValuePendingFuture = false;
    const override = options.unitValueByAd?.get(adId);
    if (override) {
      if (override.effective_on && override.effective_on > request.as_of) {
        unitValuePendingFuture = true;
      } else {
        unitValue = override.value_usd;
      }
    }

    // Compute primary metric value & ranking score
    let primaryValue: number | null = null;
    let primaryUnit = 'USD';
    let finalPrimaryStatus: MetricStatus = primaryStatus;
    let rankingScore: number | null = null;

    if (request.objective === 'cost_per_outcome') {
      primaryUnit = 'USD';
      if (primaryStatus === 'confirmed' || primaryStatus === 'partial_window') {
        if (qualifyingOutcomes !== null && qualifyingOutcomes > 0 && spendUsd > 0) {
          primaryValue = round2(spendUsd / qualifyingOutcomes);
          rankingScore = qualifyingOutcomes / spendUsd;
        } else {
          primaryValue = null;
          finalPrimaryStatus = 'unavailable';
        }
      }
    } else if (request.objective === 'max_confirmed_outcomes') {
      primaryUnit = 'outcomes';
      if (primaryStatus === 'confirmed' || primaryStatus === 'partial_window') {
        primaryValue = qualifyingOutcomes;
        if (qualifyingOutcomes !== null && qualifyingOutcomes > 0 && spendUsd > 0) {
          // Higher outcomes per dollar (equivalent to higher outcomes when spend is equal)
          rankingScore = qualifyingOutcomes / spendUsd;
        }
      }
    } else if (request.objective === 'net_value') {
      primaryUnit = 'USD';
      if (unitValue === null || unitValuePendingFuture) {
        primaryValue = null;
        finalPrimaryStatus = unitValuePendingFuture ? 'pending' : 'unavailable';
      } else if (
        (primaryStatus === 'confirmed' || primaryStatus === 'partial_window') &&
        qualifyingOutcomes !== null &&
        spendUsd > 0
      ) {
        const netContribution =
          qualifyingOutcomes * (unitValue - incentiveCost) - spendUsd;
        primaryValue = round2(netContribution);
        rankingScore = netContribution / spendUsd;
      }
    }

    const ineligibilityReasons: string[] = [];
    if (finalPrimaryStatus !== 'confirmed') {
      ineligibilityReasons.push(`primary_status=${finalPrimaryStatus}`);
    }
    if (qualifyingOutcomes === null || qualifyingOutcomes <= 0) {
      ineligibilityReasons.push('no_positive_qualifying_outcomes');
    }
    if (secMeetsLimit !== true) {
      ineligibilityReasons.push(
        secMeetsLimit === false ? 'failed_secondary_limit' : `secondary_status=${secStatus}`
      );
    }
    if (scope.max_spend_usd !== null && scope.max_spend_usd <= 0) {
      ineligibilityReasons.push('scope_max_spend_zero');
    }
    if (adLimit) {
      if (adLimit.max_spend_usd !== null && adLimit.max_spend_usd <= 0) {
        ineligibilityReasons.push(`ad_limit_zero(${adLimit.limit_id})`);
      }
      if (adLimit.remaining_capacity !== null && adLimit.remaining_capacity <= 0) {
        ineligibilityReasons.push(`ad_capacity_zero(${adLimit.limit_id})`);
      }
    }
    if (spendUsd <= 0) {
      ineligibilityReasons.push('zero_historical_spend');
    }

    if (ineligibilityReasons.length > 0) {
      rankingScore = null;
    }

    const decisionMetric: DecisionMetricItem = {
      ad_variant_id: adId,
      scope: { scope_id: scope.scope_id },
      spend_usd: spendUsd,
      qualifying_outcomes: qualifyingOutcomes,
      primary: {
        name: request.objective,
        value: primaryValue,
        unit: primaryUnit,
        status: finalPrimaryStatus,
      },
      secondary: {
        name: request.secondary_metric,
        value: secValue,
        unit: 'percent',
        status: secStatus,
        operator: request.secondary_operator,
        limit: request.secondary_limit_pct,
        meets_limit: secMeetsLimit,
        numerator: secNumOut,
        ...(secDenOut !== null ? { denominator: secDenOut } : {}),
      },
    };

    results.push({
      ad_variant_id: adId,
      scope,
      delivery_ids: deliveryIds,
      outcome_report_ids: outcomeReportIds,
      secondary_report_ids: secondaryReportIds,
      ad_limit: adLimit,
      spend_usd: spendUsd,
      qualifying_outcomes: qualifyingOutcomes,
      secondary_numerator: secNumOut,
      secondary_denominator: secDenOut,
      decision_metric: decisionMetric,
      ranking_score: rankingScore,
      effective_unit_value_usd: unitValuePendingFuture ? null : unitValue,
      incentive_cost_usd: incentiveCost,
      ineligibility_reasons: ineligibilityReasons,
    });
  }

  return results;
}
