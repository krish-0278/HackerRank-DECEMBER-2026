import { z } from 'zod';
import { CaseEvidenceBundle } from '../retrieval/index.js';
import { DiskCache } from '../utils/cache.js';
import { LlmClient } from './client.js';

export const ParsedRequestRulesSchema = z.object({
  allocation_mode: z.enum(['greedy', 'single_block']),
  require_positive_net_value: z.boolean(),
  unit_values: z.array(
    z.object({
      ad_id: z.string(),
      value_usd: z.number(),
      effective_on: z.string().nullable().optional(),
    })
  ),
  block_quotes: z.array(
    z.object({
      ad_id: z.string(),
      scope_id: z.string().nullable().optional(),
      quote_usd: z.number(),
      whole_outcome_projection: z.boolean(),
    })
  ),
  proposed_test_specs: z.array(
    z.object({
      label: z.string().nullable().optional(),
      arm_media_cost_usd: z.number(),
      setup_fee_usd: z.number().nullable().optional().transform((v) => v ?? 0),
      slot_start_date: z.string().nullable().optional(),
      min_recipients_per_arm: z.number().nullable().optional(),
      available_recipients_per_arm: z.number().nullable().optional(),
      daily_capacity_per_arm: z.number().nullable().optional(),
      review_days: z.number().nullable().optional(),
    })
  ),
  asks_creative_recommendation: z.boolean(),
  asks_test_proposal: z.boolean(),
  asks_peer_benchmark: z.boolean(),
  slot_creative_constraints: z.array(
    z.object({
      scope_id: z.string(),
      limit_id: z.string(),
      requirement_summary: z.string(),
    })
  ),
  shared_caps: z
    .array(
      z.object({
        ad_ids: z.array(z.string()),
        max_spend_usd: z.number(),
        effective_on: z.string().nullable().optional(),
      })
    )
    .optional()
    .default([]),
});
export type ParsedRequestRules = z.infer<typeof ParsedRequestRulesSchema>;

export function extractSharedCaps(
  question: string,
  asOf: string
): Array<{ ad_ids: string[]; max_spend_usd: number; effective_on?: string }> {
  const coversMatch = question.match(/shared cap covers\s+((?:ad_\d+(?:\s*(?:,|and)\s*)?)+)\s+together/i);
  if (!coversMatch) return [];
  const adIds = [...coversMatch[1].matchAll(/ad_\d+/gi)].map((m) => m[0]);
  if (adIds.length === 0) return [];

  const capMatches = [
    ...question.matchAll(
      /shared cap published and effective on\s+(\d{4}-\d{2}-\d{2})\s+(?:was|is)\s+\$(\d+(?:\.\d+)?)/gi
    ),
  ]
    .map((m) => ({ effective_on: m[1], max_spend_usd: Number(m[2]) }))
    .filter((c) => c.effective_on <= asOf)
    .sort((a, b) => b.effective_on.localeCompare(a.effective_on));

  if (capMatches.length === 0) return [];
  return [
    {
      ad_ids: adIds,
      max_spend_usd: capMatches[0].max_spend_usd,
      effective_on: capMatches[0].effective_on,
    },
  ];
}

export function extractDeterministicTestSpecs(
  question: string,
  visibleLimitReasons: string
): ParsedRequestRules['proposed_test_specs'] {
  const specs: ParsedRequestRules['proposed_test_specs'] = [];
  const combined = `${question}\n${visibleLimitReasons}`;
  const armCostMatch = combined.match(
    /\$(\d+(?:\.\d+)?)\s*(?:of\s+media\s*)?(?:-|\s)*(?:per|of media for each|for each)(?:\s|-)*arm/i
  );
  if (armCostMatch) {
    const setupMatch =
      combined.match(/setup(?:\s+fee)?\s+(?:is|of)\s+\$(\d+(?:\.\d+)?)/i) ||
      combined.match(/\$(\d+(?:\.\d+)?)\s+setup\s+fee/i);
    specs.push({
      label: 'request_test',
      arm_media_cost_usd: Number(armCostMatch[1]),
      setup_fee_usd: setupMatch ? Number(setupMatch[1]) : 0,
    });
  }
  return specs;
}

export function deterministicBaselineParse(bundle: CaseEvidenceBundle): ParsedRequestRules {
  const q = bundle.request.question;
  const visibleLimitReasons = bundle.limits.visibleRows
    .map((r) => `${r.limit_id}(${r.scope_id}): ${r.reason}`)
    .join('\n');

  const singleBlock =
    /at most one complete block|no partial blocks|full-budget alternatives|use at most one/i.test(q);
  const requirePositiveNet = /leave the budget unallocated if neither offers positive net value|positive net value/i.test(q);

  // Extract test prices from question or ad_limits.reason
  const proposedSpecs = extractDeterministicTestSpecs(q, visibleLimitReasons);

  const slotCreativeConstraints: ParsedRequestRules['slot_creative_constraints'] = [];
  for (const r of bundle.limits.visibleRows) {
    if (
      r.effective_on <= bundle.request.as_of &&
      /signed trafficking handoff|only cleared render|must be visible|legible|only the .* is allowed/i.test(
        r.reason
      )
    ) {
      slotCreativeConstraints.push({
        scope_id: r.scope_id,
        limit_id: r.limit_id,
        requirement_summary: r.reason,
      });
    }
  }

  const asksCreativeRecommendation =
    /propose .*test|draft a controlled test|recommend .*edit|new creative|opening[- ]shot|opening edit|test one line|testable sentence|make a .*version|follow-up.*test|specify a follow-up|sketch the .*test|delivery-message test/i.test(
      q
    );
  const asksTestProposal =
    bundle.abTests.length > 0 ||
    /propose .*test|future test|draft a controlled test|follow-up|testable sentence|test .*with a timestamp|test .*next|experiment/i.test(
      q
    );
  const asksPeerBenchmark =
    /peer|competitor|benchmark|dunkin|meesho|new balance|ford|google pixel|best buy|anker|lindt|square/i.test(
      q
    );

  // Simple per-ad unit value regex fallback when question states "$22 per qualifying unit for ad_09 and $25 for ad_11"
  const unitValues: ParsedRequestRules['unit_values'] = [];
  const effMatch = q.match(/effective on (\d{4}-\d{2}-\d{2})/i);
  const effectiveOn = effMatch?.[1] ?? null;
  const unitPairs = q.matchAll(/\$(\d+(?:\.\d+)?)\s*(?:per\s+qualifying\s+(?:unit|order)\s+)?for\s+(ad_\d+)/gi);
  for (const m of unitPairs) {
    unitValues.push({
      ad_id: m[2],
      value_usd: Number(m[1]),
      effective_on: effectiveOn,
    });
  }

  void visibleLimitReasons;

  return {
    allocation_mode: singleBlock ? 'single_block' : 'greedy',
    require_positive_net_value: requirePositiveNet,
    unit_values: unitValues,
    block_quotes: [],
    proposed_test_specs: proposedSpecs,
    asks_creative_recommendation: asksCreativeRecommendation,
    asks_test_proposal: asksTestProposal,
    asks_peer_benchmark: asksPeerBenchmark,
    slot_creative_constraints: slotCreativeConstraints,
    shared_caps: extractSharedCaps(q, bundle.request.as_of),
  };
}

function enrichParsedRules(
  bundle: CaseEvidenceBundle,
  parsed: ParsedRequestRules
): ParsedRequestRules {
  const detShared = extractSharedCaps(bundle.request.question, bundle.request.as_of);
  const visibleLimitReasons = bundle.limits.visibleRows.map((r) => r.reason).join('\n');
  const detTests = extractDeterministicTestSpecs(bundle.request.question, visibleLimitReasons);
  return {
    ...parsed,
    shared_caps: detShared.length > 0 ? detShared : (parsed.shared_caps ?? []),
    proposed_test_specs:
      parsed.proposed_test_specs.length > 0 ? parsed.proposed_test_specs : detTests,
  };
}

export async function parseRequestRules(
  bundle: CaseEvidenceBundle,
  llm: LlmClient | null,
  cache: DiskCache
): Promise<ParsedRequestRules> {
  const baseline = deterministicBaselineParse(bundle);
  if (!llm) return baseline;

  const sig = JSON.stringify({
    case_id: bundle.request.case_id,
    q: bundle.request.question,
    as_of: bundle.request.as_of,
    limits: bundle.limits.visibleRows.map((l) => [l.limit_id, l.effective_on, l.reason]),
  });
  const cached = cache.get<ParsedRequestRules>('req_parse_v1', sig);
  if (cached) {
    llm.usage.record(
      'request_parser',
      {
        provider: llm.provider,
        model: llm.model,
        inputTokens: 0,
        outputTokens: 0,
        estimatedCostUsd: 0,
      },
      true
    );
    return cached;
  }

  const adIds = bundle.ads.campaignAds.map((a) => a.ad_id).join(', ');
  const scopeIds = bundle.scopes.eligibleScopes.map((s) => `${s.scope_id}(${s.region ?? s.country})`).join(', ');
  const limitsText = bundle.limits.visibleRows
    .map((l) => `- ${l.limit_id} [scope=${l.scope_id}, ad=${l.ad_id}, eff=${l.effective_on}, max=${l.max_spend_usd}]: ${l.reason}`)
    .join('\n');

  const systemPrompt =
    'Extract structured commercial rules, unit value overrides, discrete block quotes, and proposed A/B test pricing/timing parameters from a marketing request and visible ad limits. Never invent IDs or numbers. Return strict JSON.';
  const userPrompt = [
    `Case: ${bundle.request.case_id}, as_of: ${bundle.request.as_of}, decision_deadline: ${bundle.request.decision_deadline}`,
    `Objective: ${bundle.request.objective}, budget_usd: ${bundle.request.budget_usd}, outcome_value_usd: ${bundle.request.outcome_value_usd ?? 'null'}, incentive_cost_usd: ${bundle.request.incentive_cost_usd ?? 'null'}`,
    `Eligible Scopes: ${scopeIds || 'none'}`,
    `Campaign Ad IDs: ${adIds}`,
    `Question: ${bundle.request.question}`,
    `Visible Ad Limits (reported_on <= as_of):\n${limitsText || '(none)'}`,
    '',
    'Return JSON with exact keys:',
    '{',
    '  "allocation_mode": "greedy" | "single_block",',
    '  "require_positive_net_value": boolean,',
    '  "unit_values": [{"ad_id": string, "value_usd": number, "effective_on": "YYYY-MM-DD" | null}],',
    '  "block_quotes": [{"ad_id": string, "scope_id": string | null, "quote_usd": number, "whole_outcome_projection": boolean}],',
    '  "proposed_test_specs": [{"label": string | null, "arm_media_cost_usd": number, "setup_fee_usd": number, "slot_start_date": "YYYY-MM-DD" | null, "min_recipients_per_arm": number | null, "available_recipients_per_arm": number | null, "daily_capacity_per_arm": number | null, "review_days": number | null}],',
    '  "asks_creative_recommendation": boolean,',
    '  "asks_test_proposal": boolean,',
    '  "asks_peer_benchmark": boolean,',
    '  "slot_creative_constraints": [{"scope_id": string, "limit_id": string, "requirement_summary": string}]',
    '}',
  ].join('\n');

  const res = await llm.generate({
    purpose: 'request_parser',
    systemPrompt,
    userPrompt,
    temperature: 0,
    jsonMode: true,
  });

  const cleanText = res.text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
  const parsed = enrichParsedRules(bundle, ParsedRequestRulesSchema.parse(JSON.parse(cleanText)));
  cache.set('req_parse_v1', sig, parsed);
  return parsed;
}

export async function parseRequestRulesBatch(
  bundles: CaseEvidenceBundle[],
  llm: LlmClient | null,
  cache: DiskCache,
  batchSize = 15
): Promise<Map<string, ParsedRequestRules>> {
  const results = new Map<string, ParsedRequestRules>();
  if (!llm) {
    for (const b of bundles) results.set(b.request.case_id, deterministicBaselineParse(b));
    return results;
  }

  const uncached: Array<{ bundle: CaseEvidenceBundle; sig: string }> = [];
  for (const b of bundles) {
    const sig = JSON.stringify({
      case_id: b.request.case_id,
      q: b.request.question,
      as_of: b.request.as_of,
      limits: b.limits.visibleRows.map((l) => [l.limit_id, l.effective_on, l.reason]),
    });
    const cached = cache.get<ParsedRequestRules>('req_parse_v1', sig);
    if (cached) {
      llm.usage.record(
        'request_parser',
        { provider: llm.provider, model: llm.model, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 },
        true
      );
      results.set(b.request.case_id, enrichParsedRules(b, cached));
    } else {
      uncached.push({ bundle: b, sig });
    }
  }

  const systemPrompt =
    'Extract structured commercial rules, unit value overrides, discrete block quotes, and proposed A/B test pricing/timing parameters for each case_id. Never invent IDs or numbers. Return strict JSON mapping each case_id to its rule object.';

  for (let i = 0; i < uncached.length; i += batchSize) {
    const slice = uncached.slice(i, i + batchSize);
    const itemsPrompt = slice.map(({ bundle: b }) => ({
      case_id: b.request.case_id,
      as_of: b.request.as_of,
      decision_deadline: b.request.decision_deadline,
      objective: b.request.objective,
      budget_usd: b.request.budget_usd,
      outcome_value_usd: b.request.outcome_value_usd,
      incentive_cost_usd: b.request.incentive_cost_usd,
      eligible_scopes: b.scopes.eligibleScopes.map((s) => `${s.scope_id}(${s.region ?? s.country})`),
      campaign_ads: b.ads.campaignAds.map((a) => a.ad_id),
      question: b.request.question,
      visible_limits: b.limits.visibleRows.map((l) => ({
        limit_id: l.limit_id,
        scope_id: l.scope_id,
        ad_id: l.ad_id,
        effective_on: l.effective_on,
        max_spend_usd: l.max_spend_usd,
        reason: l.reason,
      })),
    }));

    const userPrompt = JSON.stringify({
      cases: itemsPrompt,
      output_schema_per_case_id: {
        allocation_mode: '"greedy" | "single_block"',
        require_positive_net_value: 'boolean',
        unit_values: [{ ad_id: 'string', value_usd: 'number', effective_on: 'YYYY-MM-DD | null' }],
        block_quotes: [{ ad_id: 'string', scope_id: 'string | null', quote_usd: 'number', whole_outcome_projection: 'boolean' }],
        proposed_test_specs: [
          {
            label: 'string | null',
            arm_media_cost_usd: 'number',
            setup_fee_usd: 'number',
            slot_start_date: 'YYYY-MM-DD | null',
            min_recipients_per_arm: 'number | null',
            available_recipients_per_arm: 'number | null',
            daily_capacity_per_arm: 'number | null',
            review_days: 'number | null',
          },
        ],
        asks_creative_recommendation: 'boolean',
        asks_test_proposal: 'boolean',
        asks_peer_benchmark: 'boolean',
        slot_creative_constraints: [{ scope_id: 'string', limit_id: 'string', requirement_summary: 'string' }],
      },
      instruction: 'Return a single JSON object whose top-level keys are the exact case_id strings.',
    });

    try {
      const res = await llm.generate({
        purpose: 'request_parser_batch',
        systemPrompt,
        userPrompt,
        temperature: 0,
        jsonMode: true,
      });
      const cleanText = res.text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
      const rawMap = z.record(ParsedRequestRulesSchema).parse(JSON.parse(cleanText));
      for (const item of slice) {
        const cid = item.bundle.request.case_id;
        if (rawMap[cid]) {
          const enriched = enrichParsedRules(item.bundle, rawMap[cid]);
          cache.set('req_parse_v1', item.sig, enriched);
          results.set(cid, enriched);
        } else {
          results.set(cid, await parseRequestRules(item.bundle, llm, cache));
        }
      }
    } catch {
      // Fallback per-case if batch fails validation
      for (const item of slice) {
        results.set(item.bundle.request.case_id, await parseRequestRules(item.bundle, llm, cache));
      }
    }
  }

  return results;
}
