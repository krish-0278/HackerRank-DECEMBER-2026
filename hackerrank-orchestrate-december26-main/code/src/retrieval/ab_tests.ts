import { DatasetConnections } from '../db/connections.js';
import { AbTestRow } from '../types.js';
import { DeliveryPerformance } from './performance.js';

export interface AbTestArmSummary {
  arm_id: string;
  delivery_ids: string[];
  ad_ids: string[];
  scope_ids: string[];
  assignment_method: string;
  changed_element: string;
  held_fixed: string;
  total_spend_usd: number;
  /** Sum of settled primary outcomes across all deliveries in arm, or null if any delivery is pending/missing */
  pooled_outcomes: number | null;
  outcome_report_ids: string[];
  /** Pooled secondary numerator/denominator across settled deliveries, or null if any delivery is pending/missing */
  pooled_sec_numerator: number | null;
  pooled_sec_denominator: number | null;
  secondary_report_ids: string[];
  pending_settles_on: string[];
}

export interface AbComparisonSummary {
  comparison_id: string;
  reported_on: string;
  arms: AbTestArmSummary[];
}

export function getAbTestsForDeliveries(
  db: DatasetConnections,
  performances: DeliveryPerformance[],
  asOf: string
): AbComparisonSummary[] {
  if (performances.length === 0) return [];

  const perfByDel = new Map(performances.map((p) => [p.delivery.delivery_id, p]));
  const delIds = [...perfByDel.keys()];
  const placeholders = delIds.map(() => '?').join(',');

  const rows = db.abTests
    .prepare(
      `SELECT comparison_id, arm_id, delivery_id, assignment_method, changed_element, held_fixed, reported_on
       FROM ab_tests
       WHERE delivery_id IN (${placeholders}) AND reported_on <= ?
       ORDER BY comparison_id, arm_id, delivery_id`
    )
    .all(...delIds, asOf) as AbTestRow[];

  if (rows.length === 0) return [];

  // If a comparison spans deliveries, fetch ALL rows for those comparison_ids <= as_of
  const compIds = [...new Set(rows.map((r) => r.comparison_id))];
  const compPlaceholders = compIds.map(() => '?').join(',');
  const fullCompRows = db.abTests
    .prepare(
      `SELECT comparison_id, arm_id, delivery_id, assignment_method, changed_element, held_fixed, reported_on
       FROM ab_tests
       WHERE comparison_id IN (${compPlaceholders}) AND reported_on <= ?
       ORDER BY comparison_id, arm_id, delivery_id`
    )
    .all(...compIds, asOf) as AbTestRow[];

  const byComp = new Map<string, AbTestRow[]>();
  for (const r of fullCompRows) {
    const arr = byComp.get(r.comparison_id) ?? [];
    arr.push(r);
    byComp.set(r.comparison_id, arr);
  }

  const summaries: AbComparisonSummary[] = [];
  for (const [comparison_id, compRows] of byComp) {
    const byArm = new Map<string, AbTestRow[]>();
    for (const r of compRows) {
      const arr = byArm.get(r.arm_id) ?? [];
      arr.push(r);
      byArm.set(r.arm_id, arr);
    }

    const arms: AbTestArmSummary[] = [];
    for (const [arm_id, armRows] of byArm) {
      let totalSpend = 0;
      let outcomeSum = 0;
      let outcomePending = false;
      let secNumSum = 0;
      let secDenSum = 0;
      let secPending = false;
      const outcomeReportIds: string[] = [];
      const secondaryReportIds: string[] = [];
      const pendingSettles: string[] = [];
      const adIds = new Set<string>();
      const scopeIds = new Set<string>();

      for (const ar of armRows) {
        const perf = perfByDel.get(ar.delivery_id);
        if (!perf) {
          outcomePending = true;
          secPending = true;
          continue;
        }
        totalSpend += perf.delivery.spend_usd;
        adIds.add(perf.delivery.ad_id);
        scopeIds.add(perf.delivery.scope_id);

        if (perf.latestPrimaryOutcome && perf.latestPrimaryOutcome.count !== null) {
          outcomeSum += perf.latestPrimaryOutcome.count;
          outcomeReportIds.push(perf.latestPrimaryOutcome.report_id);
        } else {
          outcomePending = true;
          if (perf.latestPrimaryOutcome?.settles_on) {
            pendingSettles.push(perf.latestPrimaryOutcome.settles_on);
          }
        }

        if (perf.latestSecondary && perf.latestSecondary.numerator !== null) {
          secNumSum += perf.latestSecondary.numerator;
          secDenSum += perf.latestSecondary.denominator;
          secondaryReportIds.push(perf.latestSecondary.report_id);
        } else {
          secPending = true;
          if (perf.latestSecondary?.settles_on) {
            pendingSettles.push(perf.latestSecondary.settles_on);
          }
        }
      }

      arms.push({
        arm_id,
        delivery_ids: armRows.map((r) => r.delivery_id),
        ad_ids: [...adIds],
        scope_ids: [...scopeIds],
        assignment_method: armRows[0].assignment_method,
        changed_element: armRows[0].changed_element,
        held_fixed: armRows[0].held_fixed,
        total_spend_usd: Math.round(totalSpend * 100) / 100,
        pooled_outcomes: outcomePending ? null : outcomeSum,
        outcome_report_ids: outcomeReportIds,
        pooled_sec_numerator: secPending ? null : secNumSum,
        pooled_sec_denominator: secPending ? null : secDenSum,
        secondary_report_ids: secondaryReportIds,
        pending_settles_on: [...new Set(pendingSettles)],
      });
    }

    summaries.push({
      comparison_id,
      reported_on: compRows[0].reported_on,
      arms,
    });
  }

  return summaries;
}
