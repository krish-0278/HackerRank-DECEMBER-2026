import { DatasetConnections } from '../db/connections.js';
import {
  DeliveryRecord,
  OutcomeReport,
  SecondaryReport,
} from '../types.js';

export interface DeliveryPerformance {
  delivery: DeliveryRecord;
  /** Latest outcome report <= as_of matching successEvent (stage='outcome') */
  latestPrimaryOutcome: OutcomeReport | null;
  /** All outcome_reports <= as_of for this delivery (both funnel and outcome stages) */
  allVisibleOutcomes: OutcomeReport[];
  /** Latest secondary report <= as_of matching secondaryMetric */
  latestSecondary: SecondaryReport | null;
  /** All secondary_reports <= as_of for this delivery */
  allVisibleSecondary: SecondaryReport[];
  /** True if measurement_definition on latestPrimaryOutcome warns of provisional/duplicate/partial data */
  hasProvisionalPrimaryCaveat: boolean;
}

const PROVISIONAL_DEF_RE =
  /provisional|partial|old dashboard|migration reconciliation pending|qualification review still open|only the first six hours|repeated household submissions|final day is incomplete|placeholder/i;

export function isProvisionalDefinition(def: string | null): boolean {
  if (!def) return false;
  // Signed replacements / final reconciliations are valid!
  if (/signed|final unique qualifying|reconciled unique/i.test(def)) {
    return false;
  }
  return PROVISIONAL_DEF_RE.test(def);
}

export function getPerformanceForScopes(
  db: DatasetConnections,
  scopeIds: string[],
  asOf: string,
  successEvent: string,
  secondaryMetric: string
): DeliveryPerformance[] {
  if (scopeIds.length === 0) return [];

  const scPlaceholders = scopeIds.map(() => '?').join(',');
  const deliveries = db.deliveryReport
    .prepare(
      `SELECT delivery_id, scope_id, delivery_date, impressions, clicks, interactions, video_starts, spend_usd, ad_id
       FROM delivery_report
       WHERE scope_id IN (${scPlaceholders}) AND delivery_date <= ?
       ORDER BY delivery_id`
    )
    .all(...scopeIds, asOf) as DeliveryRecord[];

  if (deliveries.length === 0) return [];
  const delIds = deliveries.map((d) => d.delivery_id);
  const delPlaceholders = delIds.map(() => '?').join(',');

  const outcomeRows = db.outcomeReports
    .prepare(
      `SELECT report_id, delivery_id, event, stage, count, reported_on, settles_on, measurement_definition
       FROM outcome_reports
       WHERE delivery_id IN (${delPlaceholders}) AND reported_on <= ?
       ORDER BY reported_on DESC, report_id DESC`
    )
    .all(...delIds, asOf) as OutcomeReport[];

  const secRows = db.secondaryReports
    .prepare(
      `SELECT report_id, delivery_id, metric, numerator, denominator, window_days, reported_on, settles_on
       FROM secondary_reports
       WHERE delivery_id IN (${delPlaceholders}) AND reported_on <= ?
       ORDER BY reported_on DESC, report_id DESC`
    )
    .all(...delIds, asOf) as SecondaryReport[];

  const outsByDel = new Map<string, OutcomeReport[]>();
  for (const o of outcomeRows) {
    const arr = outsByDel.get(o.delivery_id) ?? [];
    arr.push(o);
    outsByDel.set(o.delivery_id, arr);
  }

  const secsByDel = new Map<string, SecondaryReport[]>();
  for (const s of secRows) {
    const arr = secsByDel.get(s.delivery_id) ?? [];
    arr.push(s);
    secsByDel.set(s.delivery_id, arr);
  }

  return deliveries.map((delivery) => {
    const allVisibleOutcomes = outsByDel.get(delivery.delivery_id) ?? [];
    const allVisibleSecondary = secsByDel.get(delivery.delivery_id) ?? [];

    const matchingOutcomes = allVisibleOutcomes.filter(
      (o) => o.stage === 'outcome' && o.event === successEvent
    );
    const latestPrimaryOutcome = matchingOutcomes[0] ?? null;

    const matchingSecondary = allVisibleSecondary.filter(
      (s) => s.metric === secondaryMetric
    );
    const latestSecondary = matchingSecondary[0] ?? null;

    return {
      delivery,
      latestPrimaryOutcome,
      allVisibleOutcomes,
      latestSecondary,
      allVisibleSecondary,
      hasProvisionalPrimaryCaveat: isProvisionalDefinition(
        latestPrimaryOutcome?.measurement_definition ?? null
      ),
    };
  });
}
