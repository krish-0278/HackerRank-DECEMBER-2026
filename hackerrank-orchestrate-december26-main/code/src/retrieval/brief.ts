import fs from 'node:fs';
import path from 'node:path';
import { CampaignBrief } from '../types.js';

const briefCache = new Map<string, Map<string, CampaignBrief>>();

export function loadCampaignBriefs(datasetDir: string): Map<string, CampaignBrief> {
  const cached = briefCache.get(datasetDir);
  if (cached) return cached;

  const briefsDir = path.join(datasetDir, 'campaign_briefs');
  const map = new Map<string, CampaignBrief>();
  for (const filename of fs.readdirSync(briefsDir).sort()) {
    if (!filename.endsWith('.md')) continue;
    const raw = fs.readFileSync(path.join(briefsDir, filename), 'utf8');
    const idMatch = raw.match(/Campaign ID\*\*\s*`([^`]+)`/);
    if (!idMatch) continue;
    const titleLine = raw.split(/\r?\n/)[0]?.replace(/^#\s*/, '').trim() ?? filename;
    map.set(idMatch[1], {
      campaign_id: idMatch[1],
      filename,
      title: titleLine,
      raw_markdown: raw,
    });
  }
  briefCache.set(datasetDir, map);
  return map;
}

export function getCampaignBrief(datasetDir: string, campaignId: string): CampaignBrief {
  const briefs = loadCampaignBriefs(datasetDir);
  const brief = briefs.get(campaignId);
  if (!brief) {
    throw new Error(`Campaign brief not found for campaign_id=${campaignId}`);
  }
  return brief;
}
