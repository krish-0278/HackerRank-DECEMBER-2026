import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DatasetConnections, openDatasetConnections } from '../src/db/connections.js';
import { loadAllRequestsMap } from '../src/db/loaders.js';
import {
  getAbTestsForDeliveries,
  getAdLimitsForScopes,
  getAdsForCampaign,
  getCampaignBrief,
  getCaseScopes,
  getPeerScopesForCampaign,
  getPerformanceForScopes,
  getVideoSegmentsForDeliveries,
  loadCampaignBriefs,
  pairKey,
  retrieveCaseEvidence,
} from '../src/retrieval/index.js';
import { MarketingRequest } from '../src/types.js';

let db: DatasetConnections;
let requests: Map<string, MarketingRequest>;

beforeAll(() => {
  db = openDatasetConnections();
  requests = loadAllRequestsMap(db.datasetDir);
});

afterAll(() => {
  db.close();
});

describe('brief retrieval', () => {
  it('loads all 30 campaign briefs and finds brief by campaign_id', () => {
    const all = loadCampaignBriefs(db.datasetDir);
    expect(all.size).toBe(30);
    const starbucks = getCampaignBrief(db.datasetDir, 'campaign_03');
    expect(starbucks.filename).toBe('starbucks.md');
    expect(starbucks.raw_markdown).toContain('campaign_03');
  });

  it('throws on unknown campaign_id', () => {
    expect(() => getCampaignBrief(db.datasetDir, 'campaign_999')).toThrow();
  });
});

describe('scopes retrieval', () => {
  it('separates eligible and ineligible scopes within a case', () => {
    const res = getCaseScopes(db, 'case_02');
    expect(res.allScopes.length).toBe(4);
    expect(res.eligibleScopes.map((s) => s.scope_id).sort()).toEqual(['scope_40', 'scope_54']);
    expect(res.ineligibleScopes.map((s) => s.scope_id).sort()).toEqual(['scope_35', 'scope_64']);
  });

  it('retrieves peer benchmark scopes (case_id IS NULL) for campaign_19', () => {
    const req = requests.get('case_33')!;
    const peers = getPeerScopesForCampaign(db, req.campaign_id, req.as_of);
    expect(peers.length).toBeGreaterThan(0);
    expect(peers.every((p) => p.scope.case_id === null)).toBe(true);
    expect(peers.some((p) => p.ad_id === 'ad_88')).toBe(true);
  });
});

describe('ad_limits retrieval (as_of and effective_on traps)', () => {
  it('picks latest active limit <= as_of and excludes future effective_on/reported_on rows', () => {
    const req = requests.get('case_50')!;
    expect(req.as_of).toBe('2026-01-27');
    const resolved = getAdLimitsForScopes(db, ['scope_287'], req.as_of);
    const active = resolved.activeByPair.get(pairKey('scope_287', 'ad_01'));
    expect(active).toBeDefined();
    expect(active!.limit_id).toBe('ad-limit_10'); // effective 2026-01-26, max_spend=47
    expect(active!.max_spend_usd).toBe(47);
    // ad-limit_11 has reported_on=2026-01-28 > as_of=2026-01-27, so must NOT be in visibleRows
    expect(resolved.visibleRows.some((r) => r.limit_id === 'ad-limit_11')).toBe(false);
  });

  it('keeps reported_on <= as_of < effective_on out of activeByPair', () => {
    // Check a case where effective_on > as_of while reported_on <= as_of
    const row = db.adLimits
      .prepare(
        `SELECT limit_id, scope_id, ad_id, effective_on, reported_on FROM ad_limits WHERE effective_on > reported_on LIMIT 1`
      )
      .get() as { limit_id: string; scope_id: string; ad_id: string; effective_on: string; reported_on: string } | undefined;
    if (row) {
      const resolved = getAdLimitsForScopes(db, [row.scope_id], row.reported_on);
      expect(resolved.futureEffectiveRows.some((r) => r.limit_id === row.limit_id)).toBe(true);
      const active = resolved.activeByPair.get(pairKey(row.scope_id, row.ad_id));
      expect(active?.limit_id).not.toBe(row.limit_id);
    }
  });
});

describe('performance retrieval (as_of cutoff & snapshots)', () => {
  it('enforces as_of cutoff on pending vs settled secondary reports (case_01)', () => {
    const req = requests.get('case_01')!;
    const perfs = getPerformanceForScopes(
      db,
      ['scope_29'],
      req.as_of,
      req.success_event,
      req.secondary_metric
    );
    const d04 = perfs.find((p) => p.delivery.delivery_id === 'delivery_04')!;
    // secondary-report_04 (2026-06-05, null) is visible; secondary-report_05 (2026-06-08, 0) is after as_of
    expect(d04.latestSecondary?.report_id).toBe('secondary-report_04');
    expect(d04.latestSecondary?.numerator).toBeNull();
    expect(d04.latestSecondary?.settles_on).toBe('2026-06-08');
  });

  it('ignores outcome snapshot published after as_of (case_59) and uses reconciled snapshot before as_of (case_161)', () => {
    const req59 = requests.get('case_59')!;
    const scopes59 = getCaseScopes(db, 'case_59');
    const perfs59 = getPerformanceForScopes(
      db,
      scopes59.allScopes.map((s) => s.scope_id),
      req59.as_of,
      req59.success_event,
      req59.secondary_metric
    );
    const d831 = perfs59.find((p) => p.delivery.delivery_id === 'delivery_831')!;
    expect(d831.latestPrimaryOutcome?.report_id).toBe('outcome-report_1666');
    expect(d831.latestPrimaryOutcome?.count).toBe(220);

    const req161 = requests.get('case_161')!;
    const scopes161 = getCaseScopes(db, 'case_161');
    const perfs161 = getPerformanceForScopes(
      db,
      scopes161.allScopes.map((s) => s.scope_id),
      req161.as_of,
      req161.success_event,
      req161.secondary_metric
    );
    const d649 = perfs161.find((p) => p.delivery.delivery_id === 'delivery_649')!;
    expect(d649.latestPrimaryOutcome?.report_id).toBe('outcome-report_5217');
    expect(d649.latestPrimaryOutcome?.count).toBe(83);
  });
});

describe('ab_tests retrieval', () => {
  it('loads 2-arm comparison ab-test_01 for case_01', () => {
    const req = requests.get('case_01')!;
    const bundle = retrieveCaseEvidence(db, req);
    expect(bundle.abTests.length).toBe(1);
    const ab = bundle.abTests[0];
    expect(ab.comparison_id).toBe('ab-test_01');
    expect(ab.arms.length).toBe(2);
    expect(ab.arms[0].pooled_outcomes).toBe(12);
    expect(ab.arms[1].pooled_outcomes).toBe(8);
  });

  it('pools multi-delivery arm in ab-test_412 (case_412)', () => {
    const req = requests.get('case_412')!;
    const scopes = getCaseScopes(db, 'case_412');
    const perfs = getPerformanceForScopes(
      db,
      scopes.allScopes.map((s) => s.scope_id),
      req.as_of,
      req.success_event,
      req.secondary_metric
    );
    const abs = getAbTestsForDeliveries(db, perfs, req.as_of);
    const ab412 = abs.find((a) => a.comparison_id === 'ab-test_412')!;
    expect(ab412).toBeDefined();
    const arm2 = ab412.arms.find((a) => a.arm_id === 'arm_02')!;
    expect(arm2.delivery_ids).toEqual(['delivery_536', 'delivery_537']);
    expect(arm2.pooled_outcomes).toBe(48 + 144);
    expect(arm2.total_spend_usd).toBeCloseTo(528.08 + 352.08, 2);
    expect(arm2.pooled_sec_numerator).toBe(64);
    expect(arm2.pooled_sec_denominator).toBe(720);
  });
});

describe('creatives & video_segment_metrics retrieval', () => {
  it('splits newline-separated carousel media paths and verifies files exist on disk', () => {
    const ads = getAdsForCampaign(db, 'campaign_07');
    const ad36 = ads.byId.get('ad_36')!;
    expect(ad36.media_files.length).toBe(8);
    for (const rel of ad36.media_files) {
      expect(fs.existsSync(path.join(db.datasetDir, rel))).toBe(true);
    }
  });

  it('retrieves ordered video_segment_metrics filtered by as_of', () => {
    const req = requests.get('case_34')!;
    const segs = getVideoSegmentsForDeliveries(db, ['delivery_520'], req.as_of);
    const d520 = segs.get('delivery_520')!;
    expect(d520.length).toBeGreaterThan(0);
    for (let i = 1; i < d520.length; i++) {
      expect(d520[i].segment_start_ms).toBeGreaterThanOrEqual(d520[i - 1].segment_start_ms);
    }
  });
});
