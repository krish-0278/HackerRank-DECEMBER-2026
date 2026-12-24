import { DatasetConnections } from '../db/connections.js';
import { CaseScope } from '../types.js';

export interface CaseScopesResult {
  allScopes: CaseScope[];
  eligibleScopes: CaseScope[];
  ineligibleScopes: CaseScope[];
}

export function getCaseScopes(
  db: DatasetConnections,
  caseId: string
): CaseScopesResult {
  const rows = db.caseScopes
    .prepare(
      `SELECT scope_id, case_id, country, region, audience, platform, channel, device, os, language, age_band, eligible, max_spend_usd
       FROM case_scopes
       WHERE case_id = ?
       ORDER BY scope_id`
    )
    .all(caseId) as CaseScope[];

  return {
    allScopes: rows,
    eligibleScopes: rows.filter((s) => s.eligible === 1),
    ineligibleScopes: rows.filter((s) => s.eligible !== 1),
  };
}

export interface PeerScopeDelivery {
  scope: CaseScope;
  delivery_id: string;
  ad_id: string;
  delivery_date: string;
  spend_usd: number;
}

export function getPeerScopesForCampaign(
  db: DatasetConnections,
  campaignId: string,
  asOf: string
): PeerScopeDelivery[] {
  const peerAds = db.ads
    .prepare(
      `SELECT ad_id FROM ads WHERE campaign_id = ? AND ad_source = 'peer'`
    )
    .all(campaignId) as Array<{ ad_id: string }>;

  if (peerAds.length === 0) return [];
  const adIds = peerAds.map((a) => a.ad_id);
  const placeholders = adIds.map(() => '?').join(',');

  const deliveries = db.deliveryReport
    .prepare(
      `SELECT delivery_id, scope_id, delivery_date, spend_usd, ad_id
       FROM delivery_report
       WHERE ad_id IN (${placeholders}) AND delivery_date <= ?
       ORDER BY delivery_id`
    )
    .all(...adIds, asOf) as Array<{
    delivery_id: string;
    scope_id: string;
    delivery_date: string;
    spend_usd: number;
    ad_id: string;
  }>;

  if (deliveries.length === 0) return [];
  const scopeIds = [...new Set(deliveries.map((d) => d.scope_id))];
  const scPlaceholders = scopeIds.map(() => '?').join(',');

  const scopes = db.caseScopes
    .prepare(
      `SELECT scope_id, case_id, country, region, audience, platform, channel, device, os, language, age_band, eligible, max_spend_usd
       FROM case_scopes
       WHERE scope_id IN (${scPlaceholders}) AND case_id IS NULL`
    )
    .all(...scopeIds) as CaseScope[];

  const scopeById = new Map(scopes.map((s) => [s.scope_id, s]));
  const result: PeerScopeDelivery[] = [];
  for (const d of deliveries) {
    const scope = scopeById.get(d.scope_id);
    if (scope) {
      result.push({
        scope,
        delivery_id: d.delivery_id,
        ad_id: d.ad_id,
        delivery_date: d.delivery_date,
        spend_usd: d.spend_usd,
      });
    }
  }
  return result;
}
