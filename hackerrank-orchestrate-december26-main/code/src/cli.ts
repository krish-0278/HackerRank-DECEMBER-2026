import fs from 'node:fs';
import path from 'node:path';
import { openDatasetConnections } from './db/connections.js';
import { loadRequestsCsv } from './db/loaders.js';
import { OutputRow, runBatchPipeline } from './engine/pipeline.js';
import { createLlmClient, LlmClient, resolveLlmConfigFromEnv } from './llm/client.js';
import { DiskCache } from './utils/cache.js';
import { writeOutputCsv } from './utils/csv_writer.js';

interface CliArgs {
  samples: boolean;
  offline: boolean;
  limit: number | null;
  outPath: string | null;
}

function parseArgs(argv: string[]): CliArgs {
  let samples = false;
  let offline = false;
  let limit: number | null = null;
  let outPath: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--samples') samples = true;
    else if (a === '--offline') offline = true;
    else if (a === '--limit' && argv[i + 1]) limit = Number(argv[++i]);
    else if (a === '--out' && argv[i + 1]) outPath = argv[++i];
  }
  return { samples, offline, limit, outPath };
}

function loadDotEnvIfPresent(paths: string[]): void {
  for (const p of paths) {
    if (!fs.existsSync(p)) continue;
    const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (key && val && !process.env[key]) {
        process.env[key] = val;
      }
    }
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const db = openDatasetConnections();
  const repoRoot = path.resolve(db.datasetDir, '..');
  const codeRoot = path.resolve(repoRoot, 'code');

  loadDotEnvIfPresent([path.join(codeRoot, '.env'), path.join(repoRoot, '.env')]);

  const inputCsv = path.join(
    db.datasetDir,
    args.samples ? 'sample_marketing_requests.csv' : 'marketing_requests.csv'
  );
  let requests = loadRequestsCsv(inputCsv);
  if (args.limit !== null && args.limit > 0) {
    requests = requests.slice(0, args.limit);
  }

  const llmConfig = resolveLlmConfigFromEnv();
  let llm: LlmClient | null = null;
  if (llmConfig) {
    llm = createLlmClient(llmConfig);
  } else if (!args.offline) {
    throw new Error(
      'No LLM API key found in environment (set GEMINI_API_KEY or OPENAI_API_KEY), or pass --offline for deterministic-only dev testing.'
    );
  }

  const cache = new DiskCache(path.join(codeRoot, '.cache'));
  const traceDir = args.samples
    ? path.join(codeRoot, '.cache', 'sample_traces')
    : path.join(codeRoot, 'traces');

  const results: OutputRow[] = await runBatchPipeline(
    db,
    requests,
    llm,
    cache,
    traceDir
  );

  const defaultOut = path.join(
    repoRoot,
    args.samples ? 'sample_generated_output.csv' : 'output.csv'
  );
  const targetOut = args.outPath ? path.resolve(args.outPath) : defaultOut;
  writeOutputCsv(targetOut, results);

  if (llm && !args.samples && args.limit === null) {
    const evalDir = path.join(codeRoot, 'evaluation');
    fs.mkdirSync(evalDir, { recursive: true });
    fs.writeFileSync(
      path.join(evalDir, 'usage_report.md'),
      llm.usage.formatUsageReportMarkdown(results.length),
      'utf8'
    );
  }

  console.log(`Generated ${results.length} rows -> ${targetOut}`);
  if (llm) {
    const totals = llm.usage.getTotals();
    console.log(
      `LLM usage: calls=${totals.calls}, in=${totals.inputTokens}, out=${totals.outputTokens}, est_cost=$${totals.estimatedCostUsd.toFixed(6)}`
    );
  } else {
    console.log('Mode: --offline (deterministic engine only, 0 LLM calls)');
  }

  db.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
