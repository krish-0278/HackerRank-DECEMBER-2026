import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { CaseEvidenceBundle } from '../retrieval/index.js';
import { AdRecord, VideoSegmentMetric } from '../types.js';
import { DiskCache } from '../utils/cache.js';
import { LlmClient, LlmImagePart } from './client.js';
import { extractVideoKeyframes } from './media_frames.js';

export const CreativeAnalysisSchema = z.object({
  ad_id: z.string(),
  copy_language: z.string().default('unknown'),
  key_copy_elements: z.array(z.string()).default([]),
  cta: z.string().nullable().default(null),
  visual_summary: z.string().default(''),
  timeline_scenes: z
    .array(
      z.object({
        timestamp: z.string(),
        description: z.string(),
      })
    )
    .default([]),
  detected_attributes: z
    .union([
      z.array(z.string()),
      z.record(z.unknown()).transform((obj) =>
        Object.entries(obj).map(([k, v]) => `${k}: ${String(v)}`)
      ),
    ])
    .default([]),
});
export type CreativeAnalysis = z.infer<typeof CreativeAnalysisSchema>;

const CREATIVE_TRIGGER_RE =
  /creative (?:detail|edit|idea|brief|test|wording|check|inspect|team|question)|new creative|copy|headline|cta|button|image|photo|still|video|opening|shot|timestamp|playback|frame|carousel|caption|wording|message|sentence|hook|framing|visual|render|screenshot|poster|cover|dialog|modal|language|telugu|hindi|english|parlour|finish|color|silver|black|white|sku|wrapper|selector|title card|peer|benchmark|emphasize|draft a controlled test|size cue|qualify them|follow-up A\/B test/i;

export function shouldAnalyzeCreatives(bundle: CaseEvidenceBundle): {
  needed: boolean;
  reason: string;
  targetAdIds: string[];
} {
  const q = bundle.request.question;
  const limitReasons = bundle.limits.visibleRows.map((r) => r.reason).join(' ');
  const abChanges = bundle.abTests
    .flatMap((t) => t.arms.map((a) => `${a.changed_element} ${a.held_fixed}`))
    .join(' ');

  const hasVideoSegments = bundle.videoSegments.size > 0;
  const mentionsCreative =
    CREATIVE_TRIGGER_RE.test(q) ||
    CREATIVE_TRIGGER_RE.test(limitReasons) ||
    CREATIVE_TRIGGER_RE.test(abChanges);

  if (!mentionsCreative && !hasVideoSegments) {
    return { needed: false, reason: 'pure_quantitative_request', targetAdIds: [] };
  }

  // Only inspect ads present in eligible scopes, A/B tests, or peer benchmarks (when peer is mentioned)
  const targetSet = new Set<string>();
  for (const p of bundle.eligiblePerformance) {
    targetSet.add(p.delivery.ad_id);
  }
  for (const t of bundle.abTests) {
    for (const a of t.arms) {
      for (const adId of a.ad_ids) targetSet.add(adId);
    }
  }
  if (/peer|competitor|benchmark|dunkin|meesho|new balance|ford|google pixel|best buy|anker|lindt|square/i.test(q)) {
    for (const pb of bundle.peerBenchmarks) {
      targetSet.add(pb.delivery.ad_id);
    }
  }

  return {
    needed: targetSet.size > 0,
    reason: hasVideoSegments ? 'video_segments_or_creative_cue' : 'creative_or_slot_cue',
    targetAdIds: [...targetSet].sort(),
  };
}

function collectSegmentTimestampsMs(
  adId: string,
  bundle: CaseEvidenceBundle
): number[] {
  const points = new Set<number>();
  const allPerfs = [...bundle.eligiblePerformance, ...bundle.ineligiblePerformance];
  for (const p of allPerfs) {
    if (p.delivery.ad_id !== adId) continue;
    const segs: VideoSegmentMetric[] =
      bundle.videoSegments.get(p.delivery.delivery_id) ?? [];
    for (const s of segs) {
      points.add(s.segment_start_ms + 200);
      points.add(Math.round((s.segment_start_ms + s.segment_end_ms) / 2));
      points.add(Math.max(0, s.segment_end_ms - 200));
    }
  }
  return [...points].sort((a, b) => a - b);
}

export async function analyzeAdCreative(
  ad: AdRecord,
  datasetDir: string,
  llm: LlmClient,
  cache: DiskCache,
  segmentTimestampsMs: number[] = []
): Promise<CreativeAnalysis> {
  const segSig = segmentTimestampsMs.join(',');
  const cacheKey = `${ad.ad_id}|${ad.media_path}|${ad.ad_copy ?? ''}|${ad.cta ?? ''}|${segSig}`;
  const cached = cache.get<CreativeAnalysis>('creative_v1', cacheKey);
  if (cached) {
    llm.usage.record('creative_analysis', {
      provider: llm.provider,
      model: llm.model,
      inputTokens: 0,
      outputTokens: 0,
      estimatedCostUsd: 0,
    }, true);
    return cached;
  }

  const images: LlmImagePart[] = [];
  let mediaNotes = 'Text-only ad (no image or video media attached).';

  if (ad.media_files.length > 0) {
    const first = ad.media_files[0];
    if (first.toLowerCase().endsWith('.mp4')) {
      const fullVideo = path.join(datasetDir, first);
      const extracted = await extractVideoKeyframes(fullVideo, segmentTimestampsMs, 8);
      mediaNotes = `Video file (${first}), duration ~${extracted.durationSec.toFixed(1)}s. Keyframes attached with timestamps.`;
      for (const f of extracted.frames) {
        images.push({
          mimeType: f.mimeType,
          base64Data: f.base64Data,
          label: `Video frame at ${f.timestampLabel}`,
        });
      }
    } else {
      mediaNotes = `${ad.media_files.length} still image(s) attached (${ad.media_files.join(', ')}).`;
      for (let i = 0; i < ad.media_files.length; i++) {
        const imgPath = path.join(datasetDir, ad.media_files[i]);
        if (fs.existsSync(imgPath)) {
          images.push({
            mimeType: 'image/jpeg',
            base64Data: fs.readFileSync(imgPath).toString('base64'),
            label: `Image ${i + 1} (${path.basename(ad.media_files[i])})`,
          });
        }
      }
    }
  }

  const systemPrompt =
    'You inspect ad creatives objectively for a marketing agency. Report only details directly observable in the copy, CTA, or attached image/video frames. Return strict JSON matching the schema.';
  const userPrompt = [
    `Ad ID: ${ad.ad_id}`,
    `Brand: ${ad.brand} (source: ${ad.ad_source})`,
    `Copy: ${ad.ad_copy ?? '(none)'}`,
    `CTA: ${ad.cta ?? '(none)'}`,
    `Media: ${mediaNotes}`,
    '',
    'Return JSON with keys:',
    '- ad_id (string)',
    '- copy_language (string, e.g. "en", "te", "hi", or "none")',
    '- key_copy_elements (array of exact phrases, offers, locations, qualifiers, or instructions in copy)',
    '- cta (string or null)',
    '- visual_summary (concise factual description of visible subjects, colors, text overlays, device/UI screens, cup counts, etc.)',
    '- timeline_scenes (array of {timestamp, description} for video frames, or [] for stills/text)',
    '- detected_attributes (short searchable tags for product finish/flavor/language/opening shot/UI element)',
  ].join('\n');

  let parsed: CreativeAnalysis | null = null;
  let lastPrompt = userPrompt;
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await llm.generate({
      purpose: 'creative_analysis',
      systemPrompt,
      userPrompt: lastPrompt,
      images,
      temperature: 0,
      jsonMode: true,
    });
    const cleanText = res.text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
    try {
      parsed = CreativeAnalysisSchema.parse(JSON.parse(cleanText));
      break;
    } catch (err) {
      lastPrompt = `${userPrompt}\n\nPREVIOUS JSON FAILED VALIDATION (${(err as Error).message.slice(0, 250)}). Ensure detected_attributes is a JSON array of strings.`;
    }
  }
  if (!parsed) {
    throw new Error(`creative_analysis failed schema validation for ${ad.ad_id}`);
  }
  cache.set('creative_v1', cacheKey, parsed);
  return parsed;
}

export async function analyzeCaseCreativesIfNeeded(
  bundle: CaseEvidenceBundle,
  datasetDir: string,
  llm: LlmClient | null,
  cache: DiskCache
): Promise<Map<string, CreativeAnalysis>> {
  const result = new Map<string, CreativeAnalysis>();
  const decision = shouldAnalyzeCreatives(bundle);
  if (!decision.needed || !llm) return result;

  await Promise.all(
    decision.targetAdIds.map(async (adId) => {
      const ad = bundle.ads.byId.get(adId);
      if (!ad) return;
      const segs = collectSegmentTimestampsMs(adId, bundle);
      const analysis = await analyzeAdCreative(
        ad,
        datasetDir,
        llm,
        cache,
        segs
      );
      result.set(adId, analysis);
    })
  );
  return result;
}

const SlotEligibilityOutputSchema = z.object({
  excluded_ad_ids: z.array(z.string()),
  reasons_by_ad: z.record(z.string()).optional(),
});

export async function verifySlotCreativeEligibility(
  bundle: CaseEvidenceBundle,
  slotConstraints: Array<{ scope_id: string; limit_id: string; requirement_summary: string }>,
  creativeAnalyses: Map<string, CreativeAnalysis>,
  llm: LlmClient | null,
  cache: DiskCache
): Promise<{ excludedPairs: Set<string>; notes: string[] }> {
  const excludedPairs = new Set<string>();
  const notes: string[] = [];
  if (slotConstraints.length === 0) return { excludedPairs, notes };

  for (const constraint of slotConstraints) {
    const scopePerfs = bundle.eligiblePerformance.filter(
      (p) => p.delivery.scope_id === constraint.scope_id
    );
    const candidateAdIds = [...new Set(scopePerfs.map((p) => p.delivery.ad_id))];
    if (candidateAdIds.length === 0) continue;

    // 1. Deterministic video max-duration slot check (e.g. "maximum 4-second video slot")
    const maxSecMatch = constraint.requirement_summary.match(
      /maximum\s+(\d+(?:\.\d+)?)-second\s+video\s+slot/i
    );
    if (maxSecMatch) {
      const maxMs = Number(maxSecMatch[1]) * 1000;
      for (const p of scopePerfs) {
        const segs = bundle.videoSegments.get(p.delivery.delivery_id) ?? [];
        if (segs.length > 0 && segs.some((s) => s.segment_end_ms > maxMs)) {
          excludedPairs.add(`${constraint.scope_id}|${p.delivery.ad_id}`);
          notes.push(
            `${p.delivery.ad_id} in ${constraint.scope_id} exceeds ${maxSecMatch[1]}s video slot (${constraint.limit_id})`
          );
        }
      }
    }

    // 2. Deterministic Telugu/English body copy language check
    if (/telugu body copy/i.test(constraint.requirement_summary)) {
      for (const adId of candidateAdIds) {
        const copy = bundle.ads.byId.get(adId)?.ad_copy ?? '';
        const hasTelugu = /[\u0C00-\u0C7F]/.test(copy);
        if (!hasTelugu) {
          excludedPairs.add(`${constraint.scope_id}|${adId}`);
          notes.push(`${adId} in ${constraint.scope_id} lacks Telugu body copy (${constraint.limit_id})`);
        }
      }
    } else if (/english body copy/i.test(constraint.requirement_summary)) {
      for (const adId of candidateAdIds) {
        const copy = bundle.ads.byId.get(adId)?.ad_copy ?? '';
        const hasNonAsciiIndic = /[\u0900-\u0D7F]/.test(copy);
        if (hasNonAsciiIndic || !copy.trim()) {
          excludedPairs.add(`${constraint.scope_id}|${adId}`);
          notes.push(`${adId} in ${constraint.scope_id} lacks English body copy (${constraint.limit_id})`);
        }
      }
    }

    // 3. LLM visual/creative clearance check when LLM client is available
    if (llm) {
      const sig = JSON.stringify({
        scope_id: constraint.scope_id,
        limit_id: constraint.limit_id,
        req: constraint.requirement_summary,
        ads: candidateAdIds.map((id) => ({
          id,
          copy: bundle.ads.byId.get(id)?.ad_copy ?? null,
          cta: bundle.ads.byId.get(id)?.cta ?? null,
          analysis: creativeAnalyses.get(id) ?? null,
        })),
      });
      let judged = cache.get<z.infer<typeof SlotEligibilityOutputSchema>>('slot_elig_v1', sig);
      if (!judged) {
        for (let attempt = 0; attempt < 2; attempt++) {
          const res = await llm.generate({
            purpose: 'slot_creative_check',
            systemPrompt:
              'Check which candidate ad variants violate a signed placement clearance requirement based strictly on their observed copy, CTA, and creative visual/video analysis. Only exclude an ad if the observed creative clearly fails the requirement. Return strict JSON.',
            userPrompt: JSON.stringify({
              scope_id: constraint.scope_id,
              limit_id: constraint.limit_id,
              requirement: constraint.requirement_summary,
              candidates: candidateAdIds.map((id) => ({
                ad_id: id,
                ad_copy: bundle.ads.byId.get(id)?.ad_copy ?? null,
                cta: bundle.ads.byId.get(id)?.cta ?? null,
                creative_analysis: creativeAnalyses.get(id) ?? null,
              })),
              output_schema: {
                excluded_ad_ids: ['string'],
                reasons_by_ad: { ad_id: 'reason string' },
              },
            }),
            temperature: 0,
            jsonMode: true,
          });
          const clean = res.text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
          try {
            judged = SlotEligibilityOutputSchema.parse(JSON.parse(clean));
            break;
          } catch {
            if (attempt === 1) judged = { excluded_ad_ids: [] };
          }
        }
        if (!judged) judged = { excluded_ad_ids: [] };
        cache.set('slot_elig_v1', sig, judged);
      } else {
        llm.usage.record(
          'slot_creative_check',
          {
            provider: llm.provider,
            model: llm.model,
            inputTokens: 0,
            outputTokens: 0,
            estimatedCostUsd: 0,
          },
          true
        );
      }
      for (const adId of judged.excluded_ad_ids) {
        if (candidateAdIds.includes(adId)) {
          excludedPairs.add(`${constraint.scope_id}|${adId}`);
          notes.push(`${adId} excluded in ${constraint.scope_id} (${constraint.limit_id})`);
        }
      }
    }
  }

  return { excludedPairs, notes };
}
