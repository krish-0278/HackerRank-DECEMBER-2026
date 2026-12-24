import fs from 'node:fs';
import path from 'node:path';
import { DatasetConnections } from '../db/connections.js';
import { AdRecord, VideoSegmentMetric } from '../types.js';

interface RawAdRow {
  ad_id: string;
  campaign_id: string;
  ad_copy: string | null;
  cta: string | null;
  media_path: string;
  ad_source: 'campaign' | 'peer';
  brand: string;
}

export function splitMediaPaths(mediaPath: string, datasetDir: string): string[] {
  if (!mediaPath || !mediaPath.trim()) return [];
  return mediaPath
    .split(/\r?\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((rel) => {
      const full = path.resolve(datasetDir, rel);
      return fs.existsSync(full) ? rel : rel;
    });
}

export function getAdsForCampaign(
  db: DatasetConnections,
  campaignId: string
): { campaignAds: AdRecord[]; peerAds: AdRecord[]; byId: Map<string, AdRecord> } {
  const rows = db.ads
    .prepare(
      `SELECT ad_id, campaign_id, ad_copy, cta, media_path, ad_source, brand
       FROM ads
       WHERE campaign_id = ?
       ORDER BY ad_id`
    )
    .all(campaignId) as RawAdRow[];

  const mapped: AdRecord[] = rows.map((r) => ({
    ...r,
    media_files: splitMediaPaths(r.media_path, db.datasetDir),
  }));

  return {
    campaignAds: mapped.filter((a) => a.ad_source === 'campaign'),
    peerAds: mapped.filter((a) => a.ad_source === 'peer'),
    byId: new Map(mapped.map((a) => [a.ad_id, a])),
  };
}

export function getVideoSegmentsForDeliveries(
  db: DatasetConnections,
  deliveryIds: string[],
  asOf: string
): Map<string, VideoSegmentMetric[]> {
  const map = new Map<string, VideoSegmentMetric[]>();
  if (deliveryIds.length === 0) return map;

  const placeholders = deliveryIds.map(() => '?').join(',');
  const rows = db.videoSegmentMetrics
    .prepare(
      `SELECT segment_report_id, delivery_id, segment_start_ms, segment_end_ms, playbacks_at_start, playbacks_at_end, cta_clicks, reported_on
       FROM video_segment_metrics
       WHERE delivery_id IN (${placeholders}) AND reported_on <= ?
       ORDER BY delivery_id, segment_start_ms ASC`
    )
    .all(...deliveryIds, asOf) as VideoSegmentMetric[];

  for (const r of rows) {
    const arr = map.get(r.delivery_id) ?? [];
    arr.push(r);
    map.set(r.delivery_id, arr);
  }
  return map;
}
