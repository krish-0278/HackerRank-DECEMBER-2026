import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'csv-parse/sync';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DatasetConnections, openDatasetConnections } from '../src/db/connections.js';
import { loadRequestsCsv } from '../src/db/loaders.js';
import { allocateBudget } from '../src/engine/allocator.js';
import { computeCandidateMetrics, evaluateSecondaryCheck, round2 } from '../src/engine/metrics.js';
import { addUtcDays, computeTestFeasibility } from '../src/engine/test_feasibility.js';
import { pairKey, ResolvedAdLimits } from '../src/retrieval/limits.js';
import { DeliveryPerformance } from '../src/retrieval/performance.js';
import { retrieveCaseEvidence } from '../src/retrieval/index.js';
import { CaseScope, MarketingRequest } from '../src/types.js';

let db: DatasetConnections;
let sampleReqs: MarketingRequest[];
let sampleOutByCase: Map<string, Record<string, string>>;

beforeAll(() => {
  db = openDatasetConnections();
  sampleReqs = loadRequestsCsv(path.join(db.datasetDir, 'sample_marketing_requests.csv'));
  const rawOut = fs.readFileSync(path.join(db.datasetDir, 'sample_output.csv'), 'utf8');
  const parsedOut = parse(rawOut, { columns: true, skip_empty_lines: true }) as Array<
    Record<string, string>
  >;
  sampleOutByCase = new Map(parsedOut.map((r) => [r.case_id, r]));
});

afterAll(() => {
  db.close();
});

function makeBaseReq(overrides: Partial<MarketingRequest> = {}): MarketingRequest {
  return {
    case_id: 'case_test',
    campaign_id: 'campaign_test',
    question: 'Test question',
    as_of: '2026-06-10',
    decision_deadline: '2026-06-15',
    budget_usd: 100,
    objective: 'cost_per_outcome',
    success_event: 'test_event',
    outcome_value_usd: null,
    incentive_cost_usd: null,
    secondary_metric: 'return_rate',
    secondary_operator: '<=',
    secondary_limit_pct: 10,
    ...overrides,
  };
}

function makeScope(overrides: Partial<CaseScope> = {}): CaseScope {
  return {
    scope_id: 'scope_t1',
    case_id: 'case_test',
    country: 'US',
    region: 'Boston',
    audience: 'test',
    platform: 'Facebook',
    channel: 'facebook_feed',
    device: 'mobile',
    os: 'iOS',
    language: 'en-US',
    age_band: '18+',
    eligible: 1,
    max_spend_usd: 100,
    ...overrides,
  };
}

const emptyLimits: ResolvedAdLimits = {
  visibleRows: [],
  activeByPair: new Map(),
  futureEffectiveRows: [],
};

describe('deterministic metrics & edge cases', () => {
  it('handles zero denominator without NaN/Infinity and blocks funding', () => {
    const check = evaluateSecondaryCheck(0, 0, '<=', 10);
    expect(check).toEqual({ valuePct: null, status: 'unavailable', meetsLimit: null });

    const req = makeBaseReq();
    const scope = makeScope();
    const perf: DeliveryPerformance = {
      delivery: {
        delivery_id: 'd1',
        scope_id: 'scope_t1',
        delivery_date: '2026-06-01',
        impressions: 1000,
        clicks: 50,
        interactions: 60,
        video_starts: null,
        spend_usd: 50,
        ad_id: 'ad_1',
      },
      latestPrimaryOutcome: {
        report_id: 'or_1',
        delivery_id: 'd1',
        event: 'test_event',
        stage: 'outcome',
        count: 10,
        reported_on: '2026-06-05',
        settles_on: null,
        measurement_definition: null,
      },
      allVisibleOutcomes: [],
      latestSecondary: {
        report_id: 'sr_1',
        delivery_id: 'd1',
        metric: 'return_rate',
        numerator: 0,
        denominator: 0,
        window_days: 7,
        reported_on: '2026-06-05',
        settles_on: null,
      },
      allVisibleSecondary: [],
      hasProvisionalPrimaryCaveat: false,
    };

    const evals = computeCandidateMetrics(req, [scope], [perf], emptyLimits);
    expect(evals[0].decision_metric.secondary.status).toBe('unavailable');
    expect(evals[0].decision_metric.secondary.value).toBeNull();
    expect(evals[0].decision_metric.secondary.meets_limit).toBeNull();

    const alloc = allocateBudget(req, [scope], evals);
    expect(alloc.allocations).toEqual([]);
    expect(alloc.unallocated_budget_usd).toBe(100);
  });

  it('handles missing reports and zero outcomes cleanly', () => {
    const req = makeBaseReq();
    const scope = makeScope();
    const perfZero: DeliveryPerformance = {
      delivery: {
        delivery_id: 'd1',
        scope_id: 'scope_t1',
        delivery_date: '2026-06-01',
        impressions: 500,
        clicks: 20,
        interactions: 25,
        video_starts: null,
        spend_usd: 40,
        ad_id: 'ad_zero',
      },
      latestPrimaryOutcome: {
        report_id: 'or_1',
        delivery_id: 'd1',
        event: 'test_event',
        stage: 'outcome',
        count: 0,
        reported_on: '2026-06-05',
        settles_on: null,
        measurement_definition: null,
      },
      allVisibleOutcomes: [],
      latestSecondary: null,
      allVisibleSecondary: [],
      hasProvisionalPrimaryCaveat: false,
    };

    const evals = computeCandidateMetrics(req, [scope], [perfZero], emptyLimits);
    expect(evals[0].decision_metric.primary.status).toBe('unavailable');
    expect(evals[0].decision_metric.primary.value).toBeNull();
    expect(evals[0].decision_metric.secondary.status).toBe('unavailable');
    const alloc = allocateBudget(req, [scope], evals);
    expect(alloc.allocations).toEqual([]);
    expect(alloc.unallocated_budget_usd).toBe(100);
  });

  it('blocks provisional measurement_definition snapshots and future effective_on unit values', () => {
    const req = makeBaseReq({
      objective: 'net_value',
      as_of: '2026-12-10',
    });
    const scope = makeScope();
    const perf: DeliveryPerformance = {
      delivery: {
        delivery_id: 'd1',
        scope_id: 'scope_t1',
        delivery_date: '2026-12-01',
        impressions: 1000,
        clicks: 50,
        interactions: 60,
        video_starts: null,
        spend_usd: 50,
        ad_id: 'ad_1',
      },
      latestPrimaryOutcome: {
        report_id: 'or_1',
        delivery_id: 'd1',
        event: 'test_event',
        stage: 'outcome',
        count: 20,
        reported_on: '2026-12-05',
        settles_on: null,
        measurement_definition: 'Provisional browser-session completions. Previews may appear more than once.',
      },
      allVisibleOutcomes: [],
      latestSecondary: {
        report_id: 'sr_1',
        delivery_id: 'd1',
        metric: 'return_rate',
        numerator: 1,
        denominator: 20,
        window_days: 7,
        reported_on: '2026-12-05',
        settles_on: null,
      },
      allVisibleSecondary: [],
      hasProvisionalPrimaryCaveat: true,
    };

    const evals = computeCandidateMetrics(req, [scope], [perf], emptyLimits, {
      unitValueByAd: new Map([['ad_1', { value_usd: 25, effective_on: '2026-12-15' }]]),
    });
    expect(evals[0].decision_metric.primary.status).toBe('pending');
    expect(evals[0].decision_metric.primary.value).toBeNull();
    const alloc = allocateBudget(req, [scope], evals);
    expect(alloc.allocations).toEqual([]);
    expect(alloc.unallocated_budget_usd).toBe(100);
  });

  it('enforces remaining_capacity=0, creative exclusions, and single_block net_value projection', () => {
    const req = makeBaseReq({
      objective: 'net_value',
      budget_usd: 120,
      incentive_cost_usd: 1,
    });
    const scope = makeScope({ max_spend_usd: 120 });
    const makePerf = (adId: string, spend: number, outs: number, num: number, den: number): DeliveryPerformance => ({
      delivery: {
        delivery_id: `del_${adId}`,
        scope_id: 'scope_t1',
        delivery_date: '2026-06-01',
        impressions: 1000,
        clicks: 50,
        interactions: 50,
        video_starts: null,
        spend_usd: spend,
        ad_id: adId,
      },
      latestPrimaryOutcome: {
        report_id: `or_${adId}`,
        delivery_id: `del_${adId}`,
        event: 'test_event',
        stage: 'outcome',
        count: outs,
        reported_on: '2026-06-05',
        settles_on: null,
        measurement_definition: null,
      },
      allVisibleOutcomes: [],
      latestSecondary: {
        report_id: `sr_${adId}`,
        delivery_id: `del_${adId}`,
        metric: 'return_rate',
        numerator: num,
        denominator: den,
        window_days: 7,
        reported_on: '2026-06-05',
        settles_on: null,
      },
      allVisibleSecondary: [],
      hasProvisionalPrimaryCaveat: false,
    });

    const perfs = [
      makePerf('ad_capped', 50, 20, 1, 20),
      makePerf('ad_excluded', 50, 18, 1, 20),
      makePerf('ad_winner', 50, 10, 1, 20), // 120/50 * 10 = 24 projected; 24*(10-1)-120 = 96 net
      makePerf('ad_loser', 50, 5, 1, 20),   // 120/50 * 5 = 12 projected; 12*(10-1)-120 = -12 (unprofitable)
    ];

    const limits: ResolvedAdLimits = {
      visibleRows: [],
      futureEffectiveRows: [],
      activeByPair: new Map([
        [
          pairKey('scope_t1', 'ad_capped'),
          {
            limit_id: 'lim_1',
            scope_id: 'scope_t1',
            ad_id: 'ad_capped',
            max_spend_usd: 120,
            remaining_capacity: 0,
            effective_on: '2026-06-05',
            reported_on: '2026-06-05',
            reason: 'Out of capacity',
          },
        ],
      ]),
    };

    const evals = computeCandidateMetrics(req, [scope], perfs, limits, {
      unitValueByAd: new Map([
        ['ad_capped', { value_usd: 10 }],
        ['ad_excluded', { value_usd: 10 }],
        ['ad_winner', { value_usd: 10 }],
        ['ad_loser', { value_usd: 10 }],
      ]),
    });

    const alloc = allocateBudget(req, [scope], evals, {
      mode: 'single_block',
      excludedPairs: new Set([pairKey('scope_t1', 'ad_excluded')]),
      blockQuotes: [
        { ad_id: 'ad_winner', scope_id: 'scope_t1', quote_usd: 120, whole_outcome_projection: true },
        { ad_id: 'ad_loser', scope_id: 'scope_t1', quote_usd: 120, whole_outcome_projection: true },
      ],
      requirePositiveNetValue: true,
    });

    expect(alloc.allocations).toEqual([
      { ad_variant_id: 'ad_winner', scope: { scope_id: 'scope_t1' }, allocation_usd: 120 },
    ]);
    expect(alloc.selected_candidates[0].projected_outcomes).toBe(24);
    expect(alloc.selected_candidates[0].projected_net_value).toBe(96);
    expect(alloc.unallocated_budget_usd).toBe(0);
  });

  it('enforces shared_caps across multiple ads and scopes (case_82 style)', () => {
    const req = makeBaseReq({ budget_usd: 125 });
    const sc1 = makeScope({ scope_id: 'sc1', max_spend_usd: 125 });
    const sc2 = makeScope({ scope_id: 'sc2', max_spend_usd: 125 });
    const makeP = (adId: string, scopeId: string, outs: number): DeliveryPerformance => ({
      delivery: {
        delivery_id: `del_${adId}`,
        scope_id: scopeId,
        delivery_date: '2026-06-01',
        impressions: 1000,
        clicks: 50,
        interactions: 50,
        video_starts: null,
        spend_usd: 100,
        ad_id: adId,
      },
      latestPrimaryOutcome: {
        report_id: `or_${adId}`,
        delivery_id: `del_${adId}`,
        event: 'test_event',
        stage: 'outcome',
        count: outs,
        reported_on: '2026-06-05',
        settles_on: null,
        measurement_definition: null,
      },
      allVisibleOutcomes: [],
      latestSecondary: {
        report_id: `sr_${adId}`,
        delivery_id: `del_${adId}`,
        metric: 'return_rate',
        numerator: 1,
        denominator: 50,
        window_days: 7,
        reported_on: '2026-06-05',
        settles_on: null,
      },
      allVisibleSecondary: [],
      hasProvisionalPrimaryCaveat: false,
    });
    const limits: ResolvedAdLimits = {
      visibleRows: [],
      futureEffectiveRows: [],
      activeByPair: new Map([
        [pairKey('sc1', 'ad_a'), { limit_id: 'l1', scope_id: 'sc1', ad_id: 'ad_a', max_spend_usd: 72, remaining_capacity: null, effective_on: '2026-06-05', reported_on: '2026-06-05', reason: '' }],
        [pairKey('sc2', 'ad_b'), { limit_id: 'l2', scope_id: 'sc2', ad_id: 'ad_b', max_spend_usd: 53, remaining_capacity: null, effective_on: '2026-06-05', reported_on: '2026-06-05', reason: '' }],
      ]),
    };
    const evals = computeCandidateMetrics(req, [sc1, sc2], [makeP('ad_a', 'sc1', 20), makeP('ad_b', 'sc2', 10)], limits);
    const alloc = allocateBudget(req, [sc1, sc2], evals, {
      sharedCaps: [{ ad_ids: ['ad_a', 'ad_b'], max_spend_usd: 110 }],
    });
    expect(alloc.allocations).toEqual([
      { ad_variant_id: 'ad_a', scope: { scope_id: 'sc1' }, allocation_usd: 72 },
      { ad_variant_id: 'ad_b', scope: { scope_id: 'sc2' }, allocation_usd: 38 },
    ]);
    expect(alloc.unallocated_budget_usd).toBe(15);
  });
});

describe('test feasibility calculator', () => {
  it('computes budget fit and UTC delivery+review deadline fit accurately', () => {
    expect(addUtcDays('2026-02-22', 4)).toBe('2026-02-26');

    const res = computeTestFeasibility(
      {
        arm_media_cost_usd: 22,
        setup_fee_usd: 6,
        slot_start_date: '2026-01-28',
        min_recipients_per_arm: 15,
        available_recipients_per_arm: 34,
        daily_capacity_per_arm: 18,
        review_days: 2,
        decision_deadline: '2026-02-01',
      },
      60
    );

    expect(res.estimated_cost_usd).toBe(50);
    expect(res.fits_budget).toBe(true);
    expect(res.budget_margin_usd).toBe(10);
    expect(res.delivery_days).toBe(1); // ceil(15/18)
    expect(res.result_date).toBe('2026-01-31'); // Jan 28 + 1 + 2
    expect(res.fits_deadline).toBe(true);

    // Capacity shortfall fails deadline/feasibility
    const badCap = computeTestFeasibility(
      {
        arm_media_cost_usd: 11,
        slot_start_date: '2026-02-22',
        min_recipients_per_arm: 16,
        available_recipients_per_arm: 13,
        daily_capacity_per_arm: 16,
        review_days: 2,
        decision_deadline: '2026-02-28',
      },
      50
    );
    expect(badCap.fits_capacity).toBe(false);
    expect(badCap.fits_deadline).toBe(false);
  });
});

describe('end-to-end deterministic validation across all 37 samples', () => {
  it('matches 37/37 allocations, unallocated budgets, and decision_metrics counts/values', () => {
    expect(sampleReqs.length).toBe(37);

    for (const req of sampleReqs) {
      const expectedRow = sampleOutByCase.get(req.case_id)!;
      const expectedAllocs = JSON.parse(expectedRow.allocations_json) as Array<{
        ad_variant_id: string;
        scope: { scope_id: string };
        allocation_usd: number;
      }>;
      const expectedUnalloc = Number(expectedRow.unallocated_budget_usd);
      const expectedMetrics = JSON.parse(expectedRow.decision_metrics_json) as Array<{
        ad_variant_id: string;
        scope: { scope_id: string };
        primary: { value: number | null; status: string };
        secondary: { value: number | null; status: string; meets_limit: boolean | null };
      }>;

      const bundle = retrieveCaseEvidence(db, req);
      const evals = computeCandidateMetrics(
        req,
        bundle.scopes.eligibleScopes,
        bundle.eligiblePerformance,
        bundle.limits
      );
      const alloc = allocateBudget(req, bundle.scopes.eligibleScopes, evals);

      // 1. Allocations match 37/37
      const norm = (arr: typeof expectedAllocs) =>
        [...arr].sort((a, b) =>
          (a.scope.scope_id + a.ad_variant_id).localeCompare(
            b.scope.scope_id + b.ad_variant_id
          )
        );
      expect(norm(alloc.allocations), `${req.case_id} allocations`).toEqual(
        norm(expectedAllocs)
      );
      expect(alloc.unallocated_budget_usd, `${req.case_id} unallocated`).toBe(
        expectedUnalloc
      );
      const sumAlloc = alloc.allocations.reduce((s, a) => s + a.allocation_usd, 0);
      expect(round2(sumAlloc + alloc.unallocated_budget_usd)).toBe(req.budget_usd);

      // 2. Decision metrics match count, status, and values within 0.01
      expect(evals.length, `${req.case_id} metrics length`).toBe(expectedMetrics.length);
      for (const expM of expectedMetrics) {
        const got = evals.find(
          (e) =>
            e.ad_variant_id === expM.ad_variant_id &&
            e.scope.scope_id === expM.scope.scope_id
        );
        expect(got, `${req.case_id} missing metric ${expM.ad_variant_id}`).toBeDefined();
        expect(got!.decision_metric.primary.status).toBe(expM.primary.status);
        expect(got!.decision_metric.secondary.status).toBe(expM.secondary.status);
        expect(got!.decision_metric.secondary.meets_limit).toBe(
          expM.secondary.meets_limit
        );
        if (expM.primary.value !== null) {
          expect(
            Math.abs((got!.decision_metric.primary.value ?? 0) - expM.primary.value)
          ).toBeLessThanOrEqual(0.011);
        } else {
          expect(got!.decision_metric.primary.value).toBeNull();
        }
        if (expM.secondary.value !== null) {
          expect(
            Math.abs((got!.decision_metric.secondary.value ?? 0) - expM.secondary.value)
          ).toBeLessThanOrEqual(0.011);
        } else {
          expect(got!.decision_metric.secondary.value).toBeNull();
        }
      }
    }
  });
});
