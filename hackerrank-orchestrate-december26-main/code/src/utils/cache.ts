import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export class DiskCache {
  readonly cacheDir: string;

  constructor(cacheDir: string) {
    this.cacheDir = cacheDir;
    fs.mkdirSync(this.cacheDir, { recursive: true });
  }

  private filePath(namespace: string, key: string): string {
    const safeNs = namespace.replace(/[^a-zA-Z0-9_-]/g, '_');
    const hash = crypto.createHash('sha256').update(key).digest('hex').slice(0, 24);
    const dir = path.join(this.cacheDir, safeNs);
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, `${hash}.json`);
  }

  get<T>(namespace: string, key: string): T | undefined {
    const p = this.filePath(namespace, key);
    if (!fs.existsSync(p)) return undefined;
    try {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as { key: string; value: T };
      if (parsed.key === key) return parsed.value;
      return undefined;
    } catch {
      return undefined;
    }
  }

  set<T>(namespace: string, key: string, value: T): void {
    const p = this.filePath(namespace, key);
    fs.writeFileSync(p, JSON.stringify({ key, value }, null, 2), 'utf8');
  }
}
