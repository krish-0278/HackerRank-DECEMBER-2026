import { DatasetConnections } from '../db/connections.js';
import { AdRecord, CampaignBrief, MarketingRequest, VideoSegmentMetric } from '../types.js';
import { AbComparisonSummary, getAbTestsForDeliveries } from './ab_tests.js';
import { getCampaignBrief } from './brief.js';
import { getAdsForCampaign, getVideoSegmentsForDeliveries } from './creatives.js';
import { getAdLimitsForScopes, ResolvedAdLimits } from './limits.js';
import { DeliveryPerformance, getPerformanceForScopes } from './performance.js';
import { CaseScopesResult, getCaseScopes, getPeerScopesForCampaign, PeerScopeDelivery } from './scopes.js';

export interface PeerEvidenceBundle {
  delivery: PeerScopeDelivery;
  ad: AdRecord | undefined;
  performance: DeliveryPerformance | undefined;
}

export interface CaseEvidenceBundle {
  request: MarketingRequest;
  brief: CampaignBrief;
  scopes: CaseScopesResult;
  ads: {
    campaignAds: AdRecord[];
    peerAds: AdRecord[];
    byId: Map<string, AdRecord>;
  };
  limits: ResolvedAdLimits;
  eligiblePerformance: DeliveryPerformance[];
  ineligiblePerformance: DeliveryPerformance[];
  abTests: AbComparisonSummary[];
  videoSegments: Map<string, VideoSegmentMetric[]>;
  peerBenchmarks: PeerEvidenceBundle[];
}

export function retrieveCaseEvidence(
  db: DatasetConnections,
  request: MarketingRequest
): CaseEvidenceBundle {
  const brief = getCampaignBrief(db.datasetDir, request.campaign_id);
  const scopes = getCaseScopes(db, request.case_id);
  const ads = getAdsForCampaign(db, request.campaign_id);

  const allScopeIds = scopes.allScopes.map((s) => s.scope_id);
  const eligScopeIds = scopes.eligibleScopes.map((s) => s.scope_id);
  const ineligScopeIds = scopes.ineligibleScopes.map((s) => s.scope_id);

  const limits = getAdLimitsForScopes(db, allScopeIds, request.as_of);
  const eligiblePerformance = getPerformanceForScopes(
    db,
    eligScopeIds,
    request.as_of,
    request.success_event,
    request.secondary_metric
  );
  const ineligiblePerformance = getPerformanceForScopes(
    db,
    ineligScopeIds,
    request.as_of,
    request.success_event,
    request.secondary_metric
  );

  const allPerf = [...eligiblePerformance, ...ineligiblePerformance];
  const abTests = getAbTestsForDeliveries(db, allPerf, request.as_of);
  const videoSegments = getVideoSegmentsForDeliveries(
    db,
    allPerf.map((p) => p.delivery.delivery_id),
    request.as_of
  );

  const peerDeliveries = getPeerScopesForCampaign(
    db,
    request.campaign_id,
    request.as_of
  );
  const peerScopeIds = [...new Set(peerDeliveries.map((p) => p.scope.scope_id))];
  const peerPerfList = getPerformanceForScopes(
    db,
    peerScopeIds,
    request.as_of,
    request.success_event,
    request.secondary_metric
  );
  const peerPerfByDel = new Map(peerPerfList.map((p) => [p.delivery.delivery_id, p]));
  const peerBenchmarks: PeerEvidenceBundle[] = peerDeliveries.map((pd) => ({
    delivery: pd,
    ad: ads.byId.get(pd.ad_id),
    performance: peerPerfByDel.get(pd.delivery_id),
  }));

  return {
    request,
    brief,
    scopes,
    ads,
    limits,
    eligiblePerformance,
    ineligiblePerformance,
    abTests,
    videoSegments,
    peerBenchmarks,
  };
}

export * from './brief.js';
export * from './scopes.js';
export * from './limits.js';
export * from './performance.js';
export * from './ab_tests.js';
export * from './creatives.js';
