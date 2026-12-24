import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import ffmpegStatic from 'ffmpeg-static';

const execFileAsync = promisify(execFile);

export interface ExtractedFrame {
  timestampSec: number;
  timestampLabel: string;
  mimeType: 'image/jpeg';
  base64Data: string;
}

export interface VideoExtractionResult {
  durationSec: number;
  frames: ExtractedFrame[];
}

export function formatTimestampSec(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  const mm = String(m).padStart(2, '0');
  const ss = Number.isInteger(s)
    ? String(s).padStart(2, '0')
    : s.toFixed(1).padStart(4, '0');
  return `${mm}:${ss}`;
}

function getFfmpegPath(): string {
  const bin = ffmpegStatic as unknown as string | null;
  if (!bin || !fs.existsSync(bin)) {
    throw new Error('ffmpeg-static binary not found');
  }
  return bin;
}

export async function probeVideoDurationSec(videoPath: string): Promise<number> {
  const ffmpeg = getFfmpegPath();
  try {
    await execFileAsync(ffmpeg, ['-i', videoPath]);
  } catch (err: unknown) {
    // ffmpeg -i without output exits non-zero and prints stream metadata to stderr
    const stderr = (err as { stderr?: string }).stderr ?? '';
    const m = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
    if (m) {
      return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
    }
  }
  return 15;
}

export async function extractVideoKeyframes(
  videoPath: string,
  segmentBoundariesMs: number[] = [],
  maxFrames = 8
): Promise<VideoExtractionResult> {
  const ffmpeg = getFfmpegPath();
  const durationSec = await probeVideoDurationSec(videoPath);

  // Build candidate timestamps: regular grid + exact segment boundaries (midpoints)
  const rawTimestamps = new Set<number>([0.2, 1.5, 3.0]);
  const step = Math.max(1.5, durationSec / Math.max(3, maxFrames - 2));
  for (let t = 0.5; t < durationSec - 0.1; t += step) {
    rawTimestamps.add(Math.round(t * 10) / 10);
  }
  for (const ms of segmentBoundariesMs) {
    const sec = Math.max(0.1, Math.min(durationSec - 0.1, ms / 1000));
    rawTimestamps.add(Math.round(sec * 10) / 10);
  }

  const timestamps = [...rawTimestamps]
    .filter((t) => t >= 0 && t < durationSec)
    .sort((a, b) => a - b)
    .slice(0, maxFrames);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-frames-'));
  const frames: ExtractedFrame[] = [];
  try {
    for (let i = 0; i < timestamps.length; i++) {
      const ts = timestamps[i];
      const outPath = path.join(tmpDir, `frame_${i}.jpg`);
      await execFileAsync(ffmpeg, [
        '-ss',
        ts.toFixed(2),
        '-i',
        videoPath,
        '-frames:v',
        '1',
        '-q:v',
        '4',
        '-y',
        outPath,
      ]);
      if (fs.existsSync(outPath)) {
        const buf = fs.readFileSync(outPath);
        frames.push({
          timestampSec: ts,
          timestampLabel: formatTimestampSec(ts),
          mimeType: 'image/jpeg',
          base64Data: buf.toString('base64'),
        });
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  return { durationSec, frames };
}
