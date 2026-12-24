import pLimit from 'p-limit';

export type LlmProviderName = 'gemini' | 'openai';

export interface LlmConfig {
  provider: LlmProviderName;
  model: string;
  apiKey: string;
  concurrency?: number;
  maxRpm?: number;
}

export interface LlmImagePart {
  mimeType: 'image/jpeg' | 'image/png';
  base64Data: string;
  label?: string;
}

export interface LlmMessageRequest {
  purpose: string;
  systemPrompt: string;
  userPrompt: string;
  images?: LlmImagePart[];
  temperature?: number;
  jsonMode?: boolean;
}

export interface LlmResponse {
  text: string;
  provider: LlmProviderName;
  model: string;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
}

export interface UsageBucket {
  provider: LlmProviderName;
  model: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
}

// Per-1M token pricing (USD)
const MODEL_PRICING_PER_M: Record<string, { input: number; output: number }> = {
  'gemini-3.5-flash': { input: 0.3, output: 2.5 },
  'gemini-3.5-flash-lite': { input: 0.1, output: 0.4 },
  'gemini-3.1-flash-lite': { input: 0.1, output: 0.4 },
  'gemini-3.1-flash-lite-preview': { input: 0.1, output: 0.4 },
  'gemini-2.5-flash': { input: 0.3, output: 2.5 },
  'gemini-2.5-flash-lite': { input: 0.1, output: 0.4 },
  'gemini-2.5-pro': { input: 1.25, output: 10.0 },
  'gpt-4o-mini': { input: 0.15, output: 0.6 },
  'gpt-4o': { input: 2.5, output: 10.0 },
};

export function estimateCostUsd(
  model: string,
  inputTokens: number,
  outputTokens: number
): number {
  const rates = MODEL_PRICING_PER_M[model] ?? { input: 0.3, output: 2.5 };
  return (inputTokens * rates.input + outputTokens * rates.output) / 1_000_000;
}

export class UsageTracker {
  private readonly buckets = new Map<string, UsageBucket>();
  private readonly events: Array<{
    timestamp: string;
    purpose: string;
    provider: LlmProviderName;
    model: string;
    inputTokens: number;
    outputTokens: number;
    estimatedCostUsd: number;
    cached: boolean;
  }> = [];

  record(
    purpose: string,
    res: Pick<LlmResponse, 'provider' | 'model' | 'inputTokens' | 'outputTokens' | 'estimatedCostUsd'>,
    cached = false
  ): void {
    this.events.push({
      timestamp: new Date().toISOString(),
      purpose,
      provider: res.provider,
      model: res.model,
      inputTokens: res.inputTokens,
      outputTokens: res.outputTokens,
      estimatedCostUsd: res.estimatedCostUsd,
      cached,
    });
    if (cached) return;

    const k = `${res.provider}:${res.model}`;
    const prev = this.buckets.get(k) ?? {
      provider: res.provider,
      model: res.model,
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      estimatedCostUsd: 0,
    };
    prev.calls += 1;
    prev.inputTokens += res.inputTokens;
    prev.outputTokens += res.outputTokens;
    prev.estimatedCostUsd += res.estimatedCostUsd;
    this.buckets.set(k, prev);
  }

  getBuckets(): UsageBucket[] {
    return [...this.buckets.values()];
  }

  getTotals() {
    let calls = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let estimatedCostUsd = 0;
    for (const b of this.buckets.values()) {
      calls += b.calls;
      inputTokens += b.inputTokens;
      outputTokens += b.outputTokens;
      estimatedCostUsd += b.estimatedCostUsd;
    }
    return {
      calls,
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      estimatedCostUsd,
    };
  }

  getEvents() {
    return [...this.events];
  }

  formatUsageReportMarkdown(requestCount: number): string {
    const totals = this.getTotals();
    const cachedHits = this.events.filter((e) => e.cached).length;
    const avgTokens = requestCount > 0 ? Math.round(totals.totalTokens / requestCount) : 0;
    const avgCost = requestCount > 0 ? totals.estimatedCostUsd / requestCount : 0;

    const lines = [
      '# Token Usage and Cost Report',
      '',
      `Requests in run: **${requestCount}**`,
      '',
      '## Per-Model Breakdown',
      '',
      '| Provider | Model | Calls | Input Tokens | Output Tokens | Total Tokens | Estimated Cost (USD) |',
      '| --- | --- | ---: | ---: | ---: | ---: | ---: |',
    ];
    for (const b of this.getBuckets()) {
      lines.push(
        `| ${b.provider} | ${b.model} | ${b.calls} | ${b.inputTokens} | ${b.outputTokens} | ${b.inputTokens + b.outputTokens} | $${b.estimatedCostUsd.toFixed(6)} |`
      );
    }
    lines.push(
      '',
      '## Overall Totals',
      '',
      `- **Total model calls:** ${totals.calls}`,
      ...(cachedHits > 0 ? [`- **Cached lookups reused from disk cache:** ${cachedHits}`] : []),
      `- **Total input tokens:** ${totals.inputTokens}`,
      `- **Total output tokens:** ${totals.outputTokens}`,
      `- **Total tokens:** ${totals.totalTokens}`,
      `- **Average tokens per request:** ${avgTokens}`,
      `- **Estimated total cost:** $${totals.estimatedCostUsd.toFixed(6)}`,
      `- **Estimated cost per request:** $${avgCost.toFixed(6)}`,
      ''
    );
    return lines.join('\n');
  }
}

export interface LlmClient {
  readonly provider: LlmProviderName;
  readonly model: string;
  readonly usage: UsageTracker;
  generate(req: LlmMessageRequest): Promise<LlmResponse>;
}

export function resolveLlmConfigFromEnv(): LlmConfig | null {
  const geminiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '';
  const openaiKey = process.env.OPENAI_API_KEY || '';
  const preferred = process.env.LLM_PROVIDER as LlmProviderName | undefined;

  if (preferred === 'openai' && openaiKey) {
    return {
      provider: 'openai',
      model: process.env.LLM_MODEL || 'gpt-4o-mini',
      apiKey: openaiKey,
      concurrency: Number(process.env.LLM_CONCURRENCY || 6),
      maxRpm: process.env.LLM_RPM ? Number(process.env.LLM_RPM) : undefined,
    };
  }
  if (geminiKey) {
    return {
      provider: 'gemini',
      model: process.env.LLM_MODEL || 'gemini-3.5-flash-lite',
      apiKey: geminiKey,
      concurrency: Number(process.env.LLM_CONCURRENCY || 6),
      maxRpm: process.env.LLM_RPM ? Number(process.env.LLM_RPM) : undefined,
    };
  }
  if (openaiKey) {
    return {
      provider: 'openai',
      model: process.env.LLM_MODEL || 'gpt-4o-mini',
      apiKey: openaiKey,
      concurrency: Number(process.env.LLM_CONCURRENCY || 6),
      maxRpm: process.env.LLM_RPM ? Number(process.env.LLM_RPM) : undefined,
    };
  }
  return null;
}

function parseRetryDelayMs(errMsg: string, attempt: number): number {
  const secMatch = errMsg.match(/retry in\s+(\d+(?:\.\d+)?)s/i) || errMsg.match(/"retryDelay":\s*"(\d+(?:\.\d+)?)s"/i);
  if (secMatch) {
    return Math.ceil(Number(secMatch[1]) * 1000) + 1000;
  }
  if (/\b429\b|\b503\b|RESOURCE_EXHAUSTED|rate[- ]?limit/i.test(errMsg)) {
    return Math.min(65_000, 10_000 * (attempt + 1));
  }
  return 800 * Math.pow(2, attempt);
}

export function createLlmClient(config: LlmConfig, usage = new UsageTracker()): LlmClient {
  const limit = pLimit(config.maxRpm ? 1 : (config.concurrency ?? 6));
  const minIntervalMs = config.maxRpm && config.maxRpm > 0 ? Math.ceil(60_000 / config.maxRpm) : 0;
  let lastCallEndMs = 0;

  async function paceIfNeeded() {
    if (minIntervalMs <= 0) return;
    const elapsed = Date.now() - lastCallEndMs;
    if (elapsed < minIntervalMs) {
      await new Promise((r) => setTimeout(r, minIntervalMs - elapsed));
    }
  }

  async function callWithRetry(fn: () => Promise<LlmResponse>, retries = 6): Promise<LlmResponse> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        await paceIfNeeded();
        const res = await fn();
        lastCallEndMs = Date.now();
        return res;
      } catch (err) {
        lastCallEndMs = Date.now();
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        if (attempt < retries && /\b429\b|\b500\b|\b502\b|\b503\b|\b504\b|fetch failed|ECONNRESET/i.test(msg)) {
          const delayMs = parseRetryDelayMs(msg, attempt);
          await new Promise((r) => setTimeout(r, delayMs));
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  }

  return {
    provider: config.provider,
    model: config.model,
    usage,
    generate(req: LlmMessageRequest): Promise<LlmResponse> {
      return limit(() =>
        callWithRetry(async () => {
          const res =
            config.provider === 'gemini'
              ? await callGemini(config, req)
              : await callOpenAi(config, req);
          usage.record(req.purpose, res, false);
          return res;
        })
      );
    },
  };
}

async function callGemini(config: LlmConfig, req: LlmMessageRequest): Promise<LlmResponse> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.model)}:generateContent?key=${encodeURIComponent(config.apiKey)}`;
  const parts: Array<Record<string, unknown>> = [{ text: req.userPrompt }];
  for (const img of req.images ?? []) {
    if (img.label) parts.push({ text: img.label });
    parts.push({
      inline_data: {
        mime_type: img.mimeType,
        data: img.base64Data,
      },
    });
  }

  const body: Record<string, unknown> = {
    systemInstruction: { parts: [{ text: req.systemPrompt }] },
    contents: [{ role: 'user', parts }],
    generationConfig: {
      temperature: req.temperature ?? 0,
      ...(req.jsonMode ? { responseMimeType: 'application/json' } : {}),
    },
  };

  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Gemini API ${resp.status}: ${errText.slice(0, 1500)}`);
  }
  const data = (await resp.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
  };
  const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
  const inputTokens = data.usageMetadata?.promptTokenCount ?? 0;
  const outputTokens = data.usageMetadata?.candidatesTokenCount ?? 0;
  return {
    text,
    provider: 'gemini',
    model: config.model,
    inputTokens,
    outputTokens,
    estimatedCostUsd: estimateCostUsd(config.model, inputTokens, outputTokens),
  };
}

async function callOpenAi(config: LlmConfig, req: LlmMessageRequest): Promise<LlmResponse> {
  const content: Array<Record<string, unknown>> = [{ type: 'text', text: req.userPrompt }];
  for (const img of req.images ?? []) {
    if (img.label) content.push({ type: 'text', text: img.label });
    content.push({
      type: 'image_url',
      image_url: { url: `data:${img.mimeType};base64,${img.base64Data}`, detail: 'low' },
    });
  }

  const body: Record<string, unknown> = {
    model: config.model,
    temperature: req.temperature ?? 0,
    ...(req.jsonMode ? { response_format: { type: 'json_object' } } : {}),
    messages: [
      { role: 'system', content: req.systemPrompt },
      { role: 'user', content },
    ],
  };

  const resp = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`OpenAI API ${resp.status}: ${errText.slice(0, 400)}`);
  }
  const data = (await resp.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  const text = data.choices?.[0]?.message?.content ?? '';
  const inputTokens = data.usage?.prompt_tokens ?? 0;
  const outputTokens = data.usage?.completion_tokens ?? 0;
  return {
    text,
    provider: 'openai',
    model: config.model,
    inputTokens,
    outputTokens,
    estimatedCostUsd: estimateCostUsd(config.model, inputTokens, outputTokens),
  };
}
