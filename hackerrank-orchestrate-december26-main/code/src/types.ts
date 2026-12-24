import { z } from 'zod';

export const ObjectiveSchema = z.enum([
  'cost_per_outcome',
  'net_value',
  'max_confirmed_outcomes',
]);
export type Objective = z.infer<typeof ObjectiveSchema>;

export const SecondaryOperatorSchema = z.enum(['<=', '>=']);
export type SecondaryOperator = z.infer<typeof SecondaryOperatorSchema>;

export interface MarketingRequest {
  case_id: string;
  campaign_id: string;
  question: string;
  as_of: string;
  decision_deadline: string;
  budget_usd: number;
  objective: Objective;
  success_event: string;
  outcome_value_usd: number | null;
  incentive_cost_usd: number | null;
  secondary_metric: string;
  secondary_operator: SecondaryOperator;
  secondary_limit_pct: number;
}

export interface CampaignBrief {
  campaign_id: string;
  filename: string;
  title: string;
  raw_markdown: string;
}

export interface CaseScope {
  scope_id: string;
  case_id: string | null;
  country: string;
  region: string | null;
  audience: string;
  platform: string;
  channel: string;
  device: string | null;
  os: string | null;
  language: string | null;
  age_band: string | null;
  eligible: number | null;
  max_spend_usd: number | null;
}

export interface AdRecord {
  ad_id: string;
  campaign_id: string;
  ad_copy: string | null;
  cta: string | null;
  media_path: string;
  media_files: string[];
  ad_source: 'campaign' | 'peer';
  brand: string;
}

export interface DeliveryRecord {
  delivery_id: string;
  scope_id: string;
  delivery_date: string;
  impressions: number;
  clicks: number;
  interactions: number | null;
  video_starts: number | null;
  spend_usd: number;
  ad_id: string;
}

export interface OutcomeReport {
  report_id: string;
  delivery_id: string;
  event: string;
  stage: 'funnel' | 'outcome';
  count: number | null;
  reported_on: string;
  settles_on: string | null;
  measurement_definition: string | null;
}

export interface SecondaryReport {
  report_id: string;
  delivery_id: string;
  metric: string;
  numerator: number | null;
  denominator: number;
  window_days: number;
  reported_on: string;
  settles_on: string | null;
}

export interface AdLimitRecord {
  limit_id: string;
  scope_id: string;
  ad_id: string;
  max_spend_usd: number | null;
  remaining_capacity: number | null;
  effective_on: string;
  reported_on: string;
  reason: string;
}

export interface AbTestRow {
  comparison_id: string;
  arm_id: string;
  delivery_id: string;
  assignment_method: string;
  changed_element: string;
  held_fixed: string;
  reported_on: string;
}

export interface VideoSegmentMetric {
  segment_report_id: string;
  delivery_id: string;
  segment_start_ms: number;
  segment_end_ms: number;
  playbacks_at_start: number;
  playbacks_at_end: number;
  cta_clicks: number | null;
  reported_on: string;
}

// Output CSV JSON Schemas (Step 5/7 will validate full output rows with these)
export const AllocationItemSchema = z.object({
  ad_variant_id: z.string(),
  scope: z.object({ scope_id: z.string() }),
  allocation_usd: z.number().nonnegative(),
});
export type AllocationItem = z.infer<typeof AllocationItemSchema>;

export const MetricStatusSchema = z.enum([
  'confirmed',
  'pending',
  'unavailable',
  'partial_window',
  'projected',
]);
export type MetricStatus = z.infer<typeof MetricStatusSchema>;

export const DecisionMetricItemSchema = z.object({
  ad_variant_id: z.string(),
  scope: z.object({ scope_id: z.string() }),
  spend_usd: z.number().optional(),
  qualifying_outcomes: z.number().nullable().optional(),
  primary: z.object({
    name: z.string(),
    value: z.number().nullable(),
    unit: z.string(),
    status: MetricStatusSchema,
  }),
  secondary: z.object({
    name: z.string(),
    value: z.number().nullable(),
    unit: z.string(),
    status: MetricStatusSchema,
    operator: SecondaryOperatorSchema,
    limit: z.number(),
    meets_limit: z.boolean().nullable(),
    numerator: z.number().nullable().optional(),
    denominator: z.number().optional(),
  }),
});
export type DecisionMetricItem = z.infer<typeof DecisionMetricItemSchema>;

export const CreativeRecommendationSchema = z.object({
  ad_variant_id: z.string().nullable(),
  element: z.string(),
  proposed_change: z.string(),
  reference: z.string().nullish().transform((v) => v ?? undefined),
  reason: z.string().nullish().transform((v) => v ?? undefined),
  source_id: z.string().nullish().transform((v) => v ?? undefined),
});
export type CreativeRecommendation = z.infer<typeof CreativeRecommendationSchema>;

export const ComparisonItemSchema = z.object({
  status: z.enum(['analyzed', 'proposed']),
  comparison_id: z.string().nullable(),
  arms: z.array(z.string()),
  varied: z.array(z.string()),
  held_fixed: z.array(z.string()),
  finding: z.string().nullish().transform((v) => v ?? undefined),
  decision_rule: z.string().nullish().transform((v) => v ?? undefined),
  estimated_cost_usd: z.number().nullish().transform((v) => v ?? undefined),
  available_for_test_usd: z.number().nullish().transform((v) => v ?? undefined),
  fits_budget: z.boolean().nullish().transform((v) => v ?? undefined),
  fits_deadline: z.boolean().nullish().transform((v) => v ?? undefined),
});
export type ComparisonItem = z.infer<typeof ComparisonItemSchema>;

export const EvidenceRefSchema = z.object({
  source_id: z.string(),
  detail: z.string(),
});
export type EvidenceRef = z.infer<typeof EvidenceRefSchema>;
