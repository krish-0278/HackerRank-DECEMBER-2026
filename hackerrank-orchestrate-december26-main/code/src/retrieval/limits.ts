import { DatasetConnections } from '../db/connections.js';
import { AdLimitRecord } from '../types.js';

export interface ResolvedAdLimits {
  /** All rows published by as_of (`reported_on <= as_of`) */
  visibleRows: AdLimitRecord[];
  /** Rows both published AND effective by as_of (`reported_on <= as_of && effective_on <= as_of`) */
  activeByPair: Map<string, AdLimitRecord>;
  /** Rows published by as_of whose `effective_on > as_of` */
  futureEffectiveRows: AdLimitRecord[];
}

export function pairKey(scopeId: string, adId: string): string {
  return `${scopeId}|${adId}`;
}

export function getAdLimitsForScopes(
  db: DatasetConnections,
  scopeIds: string[],
  asOf: string
): ResolvedAdLimits {
  if (scopeIds.length === 0) {
    return {
      visibleRows: [],
      activeByPair: new Map(),
      futureEffectiveRows: [],
    };
  }

  const placeholders = scopeIds.map(() => '?').join(',');
  const visibleRows = db.adLimits
    .prepare(
      `SELECT limit_id, scope_id, ad_id, max_spend_usd, remaining_capacity, effective_on, reported_on, reason
       FROM ad_limits
       WHERE scope_id IN (${placeholders}) AND reported_on <= ?
       ORDER BY effective_on DESC, reported_on DESC, limit_id DESC`
    )
    .all(...scopeIds, asOf) as AdLimitRecord[];

  const activeByPair = new Map<string, AdLimitRecord>();
  const futureEffectiveRows: AdLimitRecord[] = [];

  for (const row of visibleRows) {
    if (row.effective_on <= asOf) {
      const k = pairKey(row.scope_id, row.ad_id);
      if (!activeByPair.has(k)) {
        activeByPair.set(k, row);
      }
    } else {
      futureEffectiveRows.push(row);
    }
  }

  return { visibleRows, activeByPair, futureEffectiveRows };
}
