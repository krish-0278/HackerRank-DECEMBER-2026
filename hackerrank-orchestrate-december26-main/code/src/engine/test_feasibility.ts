import { round2 } from './metrics.js';

export interface ProposedTestSpec {
  arm_media_cost_usd: number;
  setup_fee_usd?: number;
  slot_start_date?: string; // YYYY-MM-DD (day 0)
  min_recipients_per_arm?: number;
  available_recipients_per_arm?: number;
  daily_capacity_per_arm?: number;
  review_days?: number;
  decision_deadline?: string; // YYYY-MM-DD
}

export interface TestFeasibilityResult {
  estimated_cost_usd: number;
  available_for_test_usd: number;
  fits_budget: boolean;
  budget_margin_usd: number;
  fits_capacity?: boolean;
  delivery_days?: number;
  result_date?: string;
  fits_deadline?: boolean;
}

export function addUtcDays(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

export function computeTestFeasibility(
  spec: ProposedTestSpec,
  unallocatedBudgetUsd: number
): TestFeasibilityResult {
  const setupFee = spec.setup_fee_usd ?? 0;
  const estimatedCost = round2(2 * spec.arm_media_cost_usd + setupFee);
  const available = round2(unallocatedBudgetUsd);
  const budgetMargin = round2(available - estimatedCost);
  const fitsBudget = available + 1e-9 >= estimatedCost;

  const result: TestFeasibilityResult = {
    estimated_cost_usd: estimatedCost,
    available_for_test_usd: available,
    fits_budget: fitsBudget,
    budget_margin_usd: budgetMargin,
  };

  let fitsCapacity = true;
  if (
    spec.min_recipients_per_arm !== undefined &&
    spec.available_recipients_per_arm !== undefined
  ) {
    fitsCapacity = spec.available_recipients_per_arm >= spec.min_recipients_per_arm;
    result.fits_capacity = fitsCapacity;
  }

  if (
    spec.slot_start_date &&
    spec.min_recipients_per_arm !== undefined &&
    spec.daily_capacity_per_arm !== undefined &&
    spec.daily_capacity_per_arm > 0
  ) {
    const deliveryDays = Math.ceil(
      spec.min_recipients_per_arm / spec.daily_capacity_per_arm
    );
    const reviewDays = spec.review_days ?? 0;
    const resultDate = addUtcDays(spec.slot_start_date, deliveryDays + reviewDays);
    result.delivery_days = deliveryDays;
    result.result_date = resultDate;
    if (spec.decision_deadline) {
      result.fits_deadline =
        fitsCapacity && resultDate <= spec.decision_deadline;
    }
  }

  return result;
}
