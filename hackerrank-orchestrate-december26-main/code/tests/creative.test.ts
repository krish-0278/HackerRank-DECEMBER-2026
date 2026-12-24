import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DatasetConnections, openDatasetConnections } from '../src/db/connections.js';
import { loadAllRequestsMap } from '../src/db/loaders.js';
import { LlmClient, LlmMessageRequest, LlmResponse, UsageTracker } from '../src/llm/client.js';
import {
  analyzeAdCreative,
  analyzeCaseCreativesIfNeeded,
  shouldAnalyzeCreatives,
  verifySlotCreativeEligibility,
} from '../src/llm/creative_analyzer.js';
import { extractVideoKeyframes, formatTimestampSec } from '../src/llm/media_frames.js';
import { retrieveCaseEvidence } from '../src/retrieval/index.js';
import { MarketingRequest } from '../src/types.js';
import { DiskCache } from '../src/utils/cache.js';

let db: DatasetConnections;
let requests: Map<string, MarketingRequest>;
let tmpCacheDir: string;

beforeAll(() => {
  db = openDatasetConnections();
  requests = loadAllRequestsMap(db.datasetDir);
  tmpCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-cache-test-'));
});

afterAll(() => {
  db.close();
  fs.rmSync(tmpCacheDir, { recursive: true, force: true });
});

function makeMockLlm(): { client: LlmClient; calls: LlmMessageRequest[] } {
  const usage = new UsageTracker();
  const calls: LlmMessageRequest[] = [];
  const client: LlmClient = {
    provider: 'gemini',
    model: 'gemini-2.5-flash',
    usage,
    async generate(req: LlmMessageRequest): Promise<LlmResponse> {
      calls.push(req);
      const adMatch = req.userPrompt.match(/Ad ID:\s*(\S+)/);
      const adId = adMatch?.[1] ?? 'unknown';
      const timeline = (req.images ?? [])
        .filter((i) => i.label?.startsWith('Video frame at '))
        .map((i) => ({
          timestamp: i.label!.replace('Video frame at ', ''),
          description: `Observed frame (${i.label})`,
        }));
      const res: LlmResponse = {
        text: JSON.stringify({
          ad_id: adId,
          copy_language: 'en',
          key_copy_elements: ['mocked copy element'],
          cta: 'Install Now',
          visual_summary: `Inspected ${req.images?.length ?? 0} media frame(s)`,
          timeline_scenes: timeline,
          detected_attributes: ['mocked'],
        }),
        provider: 'gemini',
        model: 'gemini-2.5-flash',
        inputTokens: 150 + (req.images?.length ?? 0) * 100,
        outputTokens: 60,
        estimatedCostUsd: 0.0002,
      };
      usage.record(req.purpose, res, false);
      return res;
    },
  };
  return { client, calls };
}

describe('ffmpeg video keyframe extraction', () => {
  it('extracts JPEG keyframes and timestamps from a real dataset .mp4 video', async () => {
    const ad13 = db.ads
      .prepare(`SELECT media_path FROM ads WHERE ad_id = 'ad_13'`)
      .get() as { media_path: string };
    const videoFile = path.join(db.datasetDir, ad13.media_path);
    expect(fs.existsSync(videoFile)).toBe(true);

    const extracted = await extractVideoKeyframes(videoFile, [3200, 4500], 6);
    expect(extracted.durationSec).toBeGreaterThan(3);
    expect(extracted.frames.length).toBeGreaterThanOrEqual(4);
    expect(extracted.frames.length).toBeLessThanOrEqual(6);
    for (const f of extracted.frames) {
      expect(f.base64Data.length).toBeGreaterThan(100);
      expect(f.timestampLabel).toMatch(/^\d{2}:\d{2}(\.\d)?$/);
    }
    expect(formatTimestampSec(3.2)).toBe('00:03.2');
  });
});

describe('selective creative analysis gating & caching', () => {
  it('triggers only when creative/video/slot cues exist and skips pure quantitative cases', () => {
    for (const cid of ['case_01', 'case_32', 'case_33', 'case_34', 'case_636']) {
      const bundle = retrieveCaseEvidence(db, requests.get(cid)!);
      const gate = shouldAnalyzeCreatives(bundle);
      expect(gate.needed, `${cid} should trigger`).toBe(true);
      expect(gate.targetAdIds.length).toBeGreaterThan(0);
    }

    for (const cid of ['case_02', 'case_03', 'case_06']) {
      const bundle = retrieveCaseEvidence(db, requests.get(cid)!);
      const gate = shouldAnalyzeCreatives(bundle);
      expect(gate.needed, `${cid} should NOT trigger`).toBe(false);
    }
  });

  it('caches creative analysis across text, carousel jpg, and mp4 video and logs usage', async () => {
    const cache = new DiskCache(tmpCacheDir);
    const { client, calls } = makeMockLlm();

    // 1. case_01 involves ad_12 (text-only) and ad_13 (mp4 video)
    const bundle01 = retrieveCaseEvidence(db, requests.get('case_01')!);
    const firstRun = await analyzeCaseCreativesIfNeeded(
      bundle01,
      db.datasetDir,
      client,
      cache
    );
    expect(firstRun.size).toBe(2);
    expect(firstRun.get('ad_12')?.visual_summary).toContain('0 media frame');
    expect(firstRun.get('ad_13')?.timeline_scenes.length).toBeGreaterThan(0);
    expect(calls.length).toBe(2);

    // Second run on same case hits cache: 0 new LLM calls, usage calls stay at 2
    const secondRun = await analyzeCaseCreativesIfNeeded(
      bundle01,
      db.datasetDir,
      client,
      cache
    );
    expect(secondRun.size).toBe(2);
    expect(calls.length).toBe(2);
    expect(client.usage.getTotals().calls).toBe(2);
    expect(client.usage.getEvents().filter((e) => e.cached).length).toBe(2);

    // 2. Carousel image ad (ad_36 has 8 jpg files)
    const ad36 = db.ads
      .prepare(`SELECT * FROM ads WHERE ad_id = 'ad_36'`)
      .get() as {
      ad_id: string;
      campaign_id: string;
      ad_copy: string | null;
      cta: string | null;
      media_path: string;
      ad_source: 'campaign' | 'peer';
      brand: string;
    };
    const carouselRes = await analyzeAdCreative(
      { ...ad36, media_files: ad36.media_path.split(/\r?\n/) },
      db.datasetDir,
      client,
      cache
    );
    expect(carouselRes.visual_summary).toContain('8 media frame');
    expect(calls.length).toBe(3);

    const md = client.usage.formatUsageReportMarkdown(3);
    expect(md).toContain('gemini-2.5-flash');
    expect(md).toContain('Total model calls:');
  });

  it('enforces slot creative eligibility (video duration limit & language requirement)', async () => {
    const cache = new DiskCache(tmpCacheDir);
    // case_34 has delivery_520 (ad_13 in scope_125) with video_segment_metrics > 4000ms
    const bundle34 = retrieveCaseEvidence(db, requests.get('case_34')!);
    const slotRes = await verifySlotCreativeEligibility(
      bundle34,
      [
        {
          scope_id: 'scope_125',
          limit_id: 'ad-limit_test',
          requirement_summary: 'The publisher has sold a maximum 4-second video slot.',
        },
      ],
      new Map(),
      null,
      cache
    );
    expect(slotRes.excludedPairs.has('scope_125|ad_13')).toBe(true);

    // case_01 scope_110 has English ad_12 & ad_13; requiring Telugu body copy excludes both
    const bundle01 = retrieveCaseEvidence(db, requests.get('case_01')!);
    const langRes = await verifySlotCreativeEligibility(
      bundle01,
      [
        {
          scope_id: 'scope_110',
          limit_id: 'ad-limit_lang',
          requirement_summary: 'Inventory requires the offer explanation in Telugu body copy.',
        },
      ],
      new Map(),
      null,
      cache
    );
    expect(langRes.excludedPairs.has('scope_110|ad_12')).toBe(true);
    expect(langRes.excludedPairs.has('scope_110|ad_13')).toBe(true);
  });
});
