#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

export const PRESETS = {
  modelseed: {
    baseUrl: 'https://api.modelseed.dev/v1',
    envKey: 'MODELSEED_API_KEY',
    protocol: 'openai',
    models: ['deepseek-v4-1-flash', 'glm-5.3-flash', 'qwen3.8-flash', 'gpt-6.2-sol'],
  },
  openrouter: {
    baseUrl: 'https://openrouter.ai/api/v1',
    envKey: 'OPENROUTER_API_KEY',
    protocol: 'openai',
    models: ['deepseek/deepseek-chat', 'qwen/qwen-2.5-72b-instruct'],
  },
  openai: {
    baseUrl: 'https://api.openai.com/v1',
    envKey: 'OPENAI_API_KEY',
    protocol: 'openai',
    models: ['gpt-4o-mini'],
  },
  deepseek: {
    baseUrl: 'https://api.deepseek.com/v1',
    envKey: 'DEEPSEEK_API_KEY',
    protocol: 'openai',
    models: ['deepseek-chat'],
  },
  anthropic: {
    baseUrl: 'https://api.anthropic.com',
    envKey: 'ANTHROPIC_API_KEY',
    protocol: 'anthropic',
    models: ['claude-sonnet-4-5'],
  },
  ollama: {
    baseUrl: 'http://127.0.0.1:11434/v1',
    envKey: 'OLLAMA_API_KEY',
    protocol: 'openai',
    models: ['llama3.2'],
  },
};

export const DEFAULT_PROMPT =
  'Extract vendor, date, and amount_usd as strict minified JSON only (no markdown): ' +
  '"Invoice #409 from Orbit Cloud Ltd dated 2026-11-24 for USD 148.50."';

export function isLocalhostUrl(url) {
  try {
    const { hostname } = new URL(url);
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
  } catch {
    return false;
  }
}

export function sameOrigin(a, b) {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/**
 * Nearest-rank percentile over a numeric array (e.g., p=50, p=95).
 */
export function percentile(values, p) {
  const nums = values.filter(v => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (!nums.length) return null;
  if (nums.length === 1) return nums[0];
  const rank = Math.ceil((Math.max(0, Math.min(100, p)) / 100) * nums.length);
  const idx = Math.max(0, Math.min(nums.length - 1, rank - 1));
  return nums[idx];
}

/**
 * Resolve API key strictly scoped to the target host so keys from one provider
 * are never leaked to an unrelated --base-url or --preset.
 */
export function resolveApiKey({ presetName = 'modelseed', baseUrl, cliApiKey, env = process.env }) {
  const preset = PRESETS[presetName];
  if (!preset) {
    throw new Error(`Unknown --preset "${presetName}". Valid presets: ${Object.keys(PRESETS).join(', ')}`);
  }
  const targetUrl = baseUrl || preset.baseUrl;
  if (cliApiKey) return { apiKey: cliApiKey, source: '--api-key', targetUrl, preset };

  // When --base-url overrides the preset host to a different origin, never fall back
  // to any preset's environment variable — require explicit --api-key.
  if (baseUrl && !sameOrigin(baseUrl, preset.baseUrl)) {
    return { apiKey: '', source: 'none (custom --base-url)', targetUrl, preset };
  }

  const fromPresetEnv = env[preset.envKey] || '';
  return {
    apiKey: fromPresetEnv,
    source: fromPresetEnv ? preset.envKey : 'none',
    targetUrl,
    preset,
  };
}

export function loadRatesFile(filePath) {
  const raw = readFileSync(filePath, 'utf8');
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Rates file must be a JSON object mapping model IDs to { "in": <usd_per_1m>, "out": <usd_per_1m>, "cache_read"?: <usd_per_1m> }.');
  }
  return parsed;
}

export function validateStrictJson(text) {
  const cleaned = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  try {
    const parsed = JSON.parse(cleaned);
    return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed));
  } catch {
    return false;
  }
}

/**
 * Extract cached token counts across OpenAI, DeepSeek, OpenRouter, and Anthropic usage formats.
 */
export function extractUsageMetrics(usage = {}) {
  if (!usage || typeof usage !== 'object') {
    return { promptTokens: 0, completionTokens: 0, cachedTokens: 0, cacheCreationTokens: 0, reportedCostUsd: null };
  }
  const promptTokens = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0);
  const completionTokens = Number(usage.completion_tokens ?? usage.output_tokens ?? 0);
  const cachedTokens = Number(
    usage.prompt_tokens_details?.cached_tokens
      ?? usage.prompt_cache_hit_tokens
      ?? usage.cache_read_input_tokens
      ?? 0,
  );
  const cacheCreationTokens = Number(usage.cache_creation_input_tokens ?? 0);
  const reportedCostUsd = typeof usage.cost === 'number' ? usage.cost : null;
  return { promptTokens, completionTokens, cachedTokens, cacheCreationTokens, reportedCostUsd };
}

export function estimateCostUsd(model, promptTokens, completionTokens, rates = null, cachedTokens = 0) {
  if (!rates || typeof rates !== 'object') return null;
  const rate = rates[model];
  if (!rate || typeof rate.in !== 'number' || typeof rate.out !== 'number') return null;
  const effectiveCached = Math.max(0, Math.min(promptTokens, cachedTokens || 0));
  const uncachedPrompt = Math.max(0, promptTokens - effectiveCached);
  const cacheReadRate = typeof rate.cache_read === 'number' ? rate.cache_read : rate.in;
  const total = (uncachedPrompt * rate.in + effectiveCached * cacheReadRate + completionTokens * rate.out) / 1_000_000;
  return Number(total.toFixed(6));
}

/**
 * Generate a deterministic ~1,500-token reusable technical reference prefix so prompt caching
 * exceeds the 1,024-token activation threshold on OpenAI, DeepSeek, Anthropic, Qwen, GLM, and Kimi.
 */
export function buildCacheAuditPrefix(repeatBlocks = 28) {
  const header = [
    'You are an automated gateway verification assistant. Follow all instructions strictly.',
    'Below is a deterministic specification table used to test prefix prompt-caching behavior across API gateways.',
  ];
  const blocks = [];
  for (let i = 1; i <= repeatBlocks; i++) {
    const code = String(i).padStart(3, '0');
    blocks.push(
      `[SPEC-${code}] Route policy entry ${code}: region=eu-north-${(i % 4) + 1}, ` +
      `protocol=https-tls13, retries=${(i % 3) + 1}, timeout_ms=${15000 + i * 250}, ` +
      `cache_key_scope=prefix_exact_match, fallback_allowed=false, schema=strict_json_v1, ` +
      `notes="Deterministic specification block ${code} for repeatable gateway cache-hit auditing without mutating system tokens."`,
    );
  }
  return [...header, ...blocks].join('\n');
}

async function sendOpenAiRequest({ baseUrl, apiKey, model, messages, maxTokens = 400, fetcher = fetch }) {
  const endpoint = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const t0 = performance.now();
  let ttftMs = null;
  let lastChunkMs = null;
  let streamChunks = 0;
  let content = '';
  let returnedModel = null;
  let systemFingerprint = null;
  let usage = { promptTokens: 0, completionTokens: 0, cachedTokens: 0, cacheCreationTokens: 0, reportedCostUsd: null };

  const headers = { 'Content-Type': 'application/json', Accept: 'text/event-stream' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const resp = await fetcher(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: maxTokens,
      temperature: 0,
      messages,
    }),
    signal: AbortSignal.timeout(45000),
  });

  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    return { ok: false, status: resp.status, error: body.slice(0, 160) };
  }

  const ct = (resp.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('application/json')) {
    const payload = await resp.json();
    content = String(payload?.choices?.[0]?.message?.content || '').trim();
    returnedModel = payload?.model || null;
    systemFingerprint = payload?.system_fingerprint || null;
    usage = extractUsageMetrics(payload?.usage);
    ttftMs = Math.max(1, Math.round(performance.now() - t0));
    lastChunkMs = ttftMs;
    streamChunks = content ? 1 : 0;
  } else {
    const reader = resp.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const raw = trimmed.slice(5).trim();
        if (!raw || raw === '[DONE]') continue;
        try {
          const chunk = JSON.parse(raw);
          if (chunk?.model && !returnedModel) returnedModel = chunk.model;
          if (chunk?.system_fingerprint && !systemFingerprint) systemFingerprint = chunk.system_fingerprint;
          const delta = chunk?.choices?.[0]?.delta?.content;
          if (typeof delta === 'string' && delta.length > 0) {
            const nowMs = Math.max(1, Math.round(performance.now() - t0));
            if (ttftMs === null) ttftMs = nowMs;
            lastChunkMs = nowMs;
            streamChunks++;
            content += delta;
          }
          if (chunk?.usage) {
            const u = extractUsageMetrics(chunk.usage);
            usage = {
              promptTokens: u.promptTokens || usage.promptTokens,
              completionTokens: u.completionTokens || usage.completionTokens,
              cachedTokens: u.cachedTokens || usage.cachedTokens,
              cacheCreationTokens: u.cacheCreationTokens || usage.cacheCreationTokens,
              reportedCostUsd: u.reportedCostUsd != null ? u.reportedCostUsd : usage.reportedCostUsd,
            };
          }
        } catch { /* ignore partial chunk */ }
      }
    }
  }

  const totalMs = Math.max(1, Math.round(performance.now() - t0));
  if (ttftMs === null) ttftMs = totalMs;
  if (lastChunkMs === null) lastChunkMs = totalMs;
  const usageSource = usage.completionTokens > 0 ? 'upstream' : 'estimated';
  if (!usage.completionTokens) usage.completionTokens = Math.max(1, Math.ceil(content.length / 3.5));

  return {
    ok: true,
    ttft_ms: ttftMs,
    total_ms: totalMs,
    stream_chunks: streamChunks,
    stream_span_ms: Math.max(0, lastChunkMs - ttftMs),
    returned_model: returnedModel,
    system_fingerprint: systemFingerprint,
    usage_source: usageSource,
    content,
    ...usage,
  };
}

async function sendAnthropicRequest({ baseUrl, apiKey, model, systemText, userText, maxTokens = 400, cacheSystem = false, fetcher = fetch }) {
  const cleanBase = baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
  const endpoint = `${cleanBase}/v1/messages`;
  const t0 = performance.now();
  let ttftMs = null;
  let lastChunkMs = null;
  let streamChunks = 0;
  let content = '';
  let returnedModel = null;
  let promptTokens = 0;
  let completionTokens = 0;
  let cachedTokens = 0;
  let cacheCreationTokens = 0;

  const headers = {
    'Content-Type': 'application/json',
    'anthropic-version': '2023-06-01',
    Accept: 'text/event-stream',
  };
  if (apiKey) headers['x-api-key'] = apiKey;

  const bodyObj = {
    model,
    max_tokens: maxTokens,
    temperature: 0,
    stream: true,
    messages: [{ role: 'user', content: userText }],
  };
  if (systemText) {
    bodyObj.system = cacheSystem
      ? [{ type: 'text', text: systemText, cache_control: { type: 'ephemeral' } }]
      : systemText;
  }

  const resp = await fetcher(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(bodyObj),
    signal: AbortSignal.timeout(45000),
  });

  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    return { ok: false, status: resp.status, error: body.slice(0, 160) };
  }

  const ct = (resp.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('application/json')) {
    const payload = await resp.json();
    returnedModel = payload?.model || null;
    content = (payload?.content || []).filter(b => b?.type === 'text').map(b => b.text).join('');
    const u = extractUsageMetrics(payload?.usage);
    promptTokens = u.promptTokens + u.cachedTokens + u.cacheCreationTokens;
    completionTokens = u.completionTokens;
    cachedTokens = u.cachedTokens;
    cacheCreationTokens = u.cacheCreationTokens;
    ttftMs = Math.max(1, Math.round(performance.now() - t0));
    lastChunkMs = ttftMs;
    streamChunks = content ? 1 : 0;
  } else {
    const reader = resp.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let baseInput = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const raw = trimmed.slice(5).trim();
        if (!raw) continue;
        try {
          const ev = JSON.parse(raw);
          if (ev?.type === 'message_start' && ev?.message) {
            returnedModel = ev.message.model || returnedModel;
            const u = extractUsageMetrics(ev.message.usage);
            baseInput = u.promptTokens;
            cachedTokens = u.cachedTokens;
            cacheCreationTokens = u.cacheCreationTokens;
            promptTokens = baseInput + cachedTokens + cacheCreationTokens;
          } else if (ev?.type === 'content_block_delta' && typeof ev?.delta?.text === 'string' && ev.delta.text.length > 0) {
            const nowMs = Math.max(1, Math.round(performance.now() - t0));
            if (ttftMs === null) ttftMs = nowMs;
            lastChunkMs = nowMs;
            streamChunks++;
            content += ev.delta.text;
          } else if (ev?.type === 'message_delta' && ev?.usage) {
            const u = extractUsageMetrics(ev.usage);
            if (u.completionTokens) completionTokens = u.completionTokens;
            if (u.cachedTokens) cachedTokens = u.cachedTokens;
            if (u.cacheCreationTokens) cacheCreationTokens = u.cacheCreationTokens;
            if (u.promptTokens) baseInput = u.promptTokens;
            promptTokens = baseInput + cachedTokens + cacheCreationTokens;
          }
        } catch { /* ignore partial chunk */ }
      }
    }
  }

  const totalMs = Math.max(1, Math.round(performance.now() - t0));
  if (ttftMs === null) ttftMs = totalMs;
  if (lastChunkMs === null) lastChunkMs = totalMs;
  const usageSource = completionTokens > 0 ? 'upstream' : 'estimated';
  if (!completionTokens) completionTokens = Math.max(1, Math.ceil(content.length / 3.5));

  return {
    ok: true,
    ttft_ms: ttftMs,
    total_ms: totalMs,
    stream_chunks: streamChunks,
    stream_span_ms: Math.max(0, lastChunkMs - ttftMs),
    returned_model: returnedModel,
    system_fingerprint: null,
    usage_source: usageSource,
    content,
    promptTokens,
    completionTokens,
    cachedTokens,
    cacheCreationTokens,
    reportedCostUsd: null,
  };
}

export async function benchmarkModel({
  baseUrl,
  apiKey,
  model,
  protocol = 'openai',
  prompt = DEFAULT_PROMPT,
  maxTokens = 400,
  rates = null,
  fetcher = fetch,
}) {
  const res = protocol === 'anthropic'
    ? await sendAnthropicRequest({ baseUrl, apiKey, model, userText: prompt, maxTokens, fetcher })
    : await sendOpenAiRequest({ baseUrl, apiKey, model, messages: [{ role: 'user', content: prompt }], maxTokens, fetcher });

  if (!res.ok) return { model, ok: false, status: res.status, error: res.error };

  const genMs = res.total_ms - res.ttft_ms;
  const tps = Number((res.completionTokens / ((genMs >= 200 ? genMs : res.total_ms) / 1000)).toFixed(1));
  const jsonOk = validateStrictJson(res.content);
  const costUsd = res.reportedCostUsd != null
    ? Number(res.reportedCostUsd.toFixed(6))
    : estimateCostUsd(model, res.promptTokens, res.completionTokens, rates, res.cachedTokens);

  return {
    model,
    returned_model: res.returned_model,
    ok: true,
    ttft_ms: res.ttft_ms,
    total_ms: res.total_ms,
    tps,
    stream_chunks: res.stream_chunks,
    usage_source: res.usage_source,
    json_ok: jsonOk,
    prompt_tokens: res.promptTokens,
    cached_tokens: res.cachedTokens,
    completion_tokens: res.completionTokens,
    cost_usd: costUsd,
    cost_per_1k_usd: costUsd != null ? Number((costUsd * 1000).toFixed(3)) : null,
    sample: res.content.trim().slice(0, 120),
  };
}

/**
 * Run N measured streaming requests per model (with optional discarded warmup) and
 * aggregate p50 / p95 latency, throughput, strict-JSON pass rate, and usage provenance.
 */
export async function benchmarkModelMulti({
  baseUrl,
  apiKey,
  model,
  protocol = 'openai',
  prompt = DEFAULT_PROMPT,
  maxTokens = 400,
  rates = null,
  runs = 5,
  warmup = false,
  fetcher = fetch,
}) {
  if (warmup) {
    await benchmarkModel({ baseUrl, apiKey, model, protocol, prompt, maxTokens, rates, fetcher });
  }

  const samples = [];
  for (let i = 0; i < runs; i++) {
    samples.push(await benchmarkModel({ baseUrl, apiKey, model, protocol, prompt, maxTokens, rates, fetcher }));
  }

  const okRuns = samples.filter(s => s.ok);
  const successRatePct = Number(((okRuns.length / runs) * 100).toFixed(1));
  if (!okRuns.length) {
    const firstErr = samples[0] || {};
    return {
      model,
      ok: false,
      runs_requested: runs,
      runs_ok: 0,
      success_rate_pct: 0,
      status: firstErr.status,
      error: firstErr.error,
    };
  }

  const sources = new Set(okRuns.map(r => r.usage_source));
  const usageSource = sources.size === 1 ? [...sources][0] : 'mixed';
  const jsonPassed = okRuns.filter(r => r.json_ok).length;
  const costValues = okRuns.map(r => r.cost_usd).filter(v => typeof v === 'number');
  const avgCostUsd = costValues.length
    ? Number((costValues.reduce((a, b) => a + b, 0) / costValues.length).toFixed(6))
    : null;

  return {
    model,
    returned_model: okRuns.find(r => r.returned_model)?.returned_model || null,
    ok: true,
    warmup,
    runs_requested: runs,
    runs_ok: okRuns.length,
    success_rate_pct: successRatePct,
    ttft_p50_ms: percentile(okRuns.map(r => r.ttft_ms), 50),
    ttft_p95_ms: percentile(okRuns.map(r => r.ttft_ms), 95),
    total_p50_ms: percentile(okRuns.map(r => r.total_ms), 50),
    total_p95_ms: percentile(okRuns.map(r => r.total_ms), 95),
    tps_p50: percentile(okRuns.map(r => r.tps), 50),
    tps_p95: percentile(okRuns.map(r => r.tps), 95),
    json_passed: jsonPassed,
    json_pass_rate: `${jsonPassed}/${okRuns.length}`,
    usage_source: usageSource,
    cost_usd_avg: avgCostUsd,
    cost_per_1k_usd: avgCostUsd != null ? Number((avgCostUsd * 1000).toFixed(3)) : null,
  };
}

/**
 * Audit whether a gateway genuinely passes through and reports prompt caching (and true streaming)
 * by sending two back-to-back requests sharing an identical ~1,500-token system prefix.
 */
export async function auditPromptCache({
  baseUrl,
  apiKey,
  model,
  protocol = 'openai',
  rates = null,
  pauseMs = 500,
  prefixBlocks = 28,
  fetcher = fetch,
}) {
  const prefix = buildCacheAuditPrefix(prefixBlocks);
  const q1 = 'From [SPEC-001], return strict minified JSON only: {"turn":1,"spec":"SPEC-001","schema":"strict_json_v1"}';
  const q2 = 'From [SPEC-002], return strict minified JSON only: {"turn":2,"spec":"SPEC-002","schema":"strict_json_v1"}';

  const runTurn = (userText) => protocol === 'anthropic'
    ? sendAnthropicRequest({ baseUrl, apiKey, model, systemText: prefix, userText, maxTokens: 160, cacheSystem: true, fetcher })
    : sendOpenAiRequest({
      baseUrl,
      apiKey,
      model,
      messages: [
        { role: 'system', content: prefix },
        { role: 'user', content: userText },
      ],
      maxTokens: 160,
      fetcher,
    });

  const turn1 = await runTurn(q1);
  if (!turn1.ok) {
    return { model, protocol, ok: false, stage: 'turn1', status: turn1.status, error: turn1.error };
  }

  if (pauseMs > 0) await new Promise(r => setTimeout(r, pauseMs));

  const turn2 = await runTurn(q2);
  if (!turn2.ok) {
    return { model, protocol, ok: false, stage: 'turn2', status: turn2.status, error: turn2.error };
  }

  const cacheHitPct = turn2.promptTokens > 0
    ? Number(((turn2.cachedTokens / turn2.promptTokens) * 100).toFixed(1))
    : 0;
  const cacheVerdict = turn2.cachedTokens > 0 ? 'VERIFIED_HIT' : 'NO_CACHE_REPORTED';
  const maxChunks = Math.max(turn1.stream_chunks, turn2.stream_chunks);
  const streamingVerdict = maxChunks >= 3 ? 'REAL_STREAM' : 'BUFFERED_OR_SHORT';

  const turn1CostUsd = turn1.reportedCostUsd != null
    ? Number(turn1.reportedCostUsd.toFixed(6))
    : estimateCostUsd(model, turn1.promptTokens, turn1.completionTokens, rates, turn1.cachedTokens);
  const turn2CostUsd = turn2.reportedCostUsd != null
    ? Number(turn2.reportedCostUsd.toFixed(6))
    : estimateCostUsd(model, turn2.promptTokens, turn2.completionTokens, rates, turn2.cachedTokens);

  return {
    model,
    returned_model: turn2.returned_model || turn1.returned_model,
    protocol,
    ok: true,
    cache_verdict: cacheVerdict,
    cache_hit_pct: cacheHitPct,
    streaming_verdict: streamingVerdict,
    usage_source: turn2.usage_source,
    turn1: {
      ttft_ms: turn1.ttft_ms,
      total_ms: turn1.total_ms,
      stream_chunks: turn1.stream_chunks,
      prompt_tokens: turn1.promptTokens,
      cached_tokens: turn1.cachedTokens,
      cache_creation_tokens: turn1.cacheCreationTokens,
      completion_tokens: turn1.completionTokens,
      cost_usd: turn1CostUsd,
    },
    turn2: {
      ttft_ms: turn2.ttft_ms,
      total_ms: turn2.total_ms,
      stream_chunks: turn2.stream_chunks,
      prompt_tokens: turn2.promptTokens,
      cached_tokens: turn2.cachedTokens,
      cache_creation_tokens: turn2.cacheCreationTokens,
      completion_tokens: turn2.completionTokens,
      cost_usd: turn2CostUsd,
    },
  };
}

export function renderMarkdownTable(rows) {
  const header = '| Model | Status | TTFT | Total | TPS | Usage | Strict JSON | Cost / 1k reqs |';
  const sep = '| --- | --- | ---: | ---: | ---: | :---: | :---: | ---: |';
  const body = rows.map(r => {
    if (!r.ok) return `| \`${r.model}\` | ERR ${r.status || ''} | — | — | — | — | — | — |`;
    const usageLabel = r.usage_source || 'upstream';
    return `| \`${r.model}\` | OK | ${r.ttft_ms}ms | ${r.total_ms}ms | ${r.tps} | ${usageLabel} | ${r.json_ok ? 'PASS' : 'FAIL'} | ${r.cost_per_1k_usd != null ? '$' + r.cost_per_1k_usd : '—'} |`;
  });
  return [header, sep, ...body].join('\n');
}

export function renderMultiRunMarkdownTable(rows) {
  const header = '| Model | Success | TTFT p50 / p95 | Total p50 / p95 | TPS p50 | Usage | Strict JSON | Cost / 1k reqs |';
  const sep = '| --- | ---: | ---: | ---: | ---: | :---: | :---: | ---: |';
  const body = rows.map(r => {
    if (!r.ok) return `| \`${r.model}\` | 0/${r.runs_requested} (ERR ${r.status || ''}) | — | — | — | — | — | — |`;
    return `| \`${r.model}\` | ${r.runs_ok}/${r.runs_requested} (${r.success_rate_pct}%) | ${r.ttft_p50_ms}ms / ${r.ttft_p95_ms}ms | ${r.total_p50_ms}ms / ${r.total_p95_ms}ms | ${r.tps_p50} | ${r.usage_source} | ${r.json_pass_rate} | ${r.cost_per_1k_usd != null ? '$' + r.cost_per_1k_usd : '—'} |`;
  });
  return [header, sep, ...body].join('\n');
}

export function renderCacheAuditMarkdown(rows) {
  const header = '| Model | Echoed Model | Cache Audit | Hit % (Turn 2) | Prompt / Cached | TTFT T1 → T2 | Streaming |';
  const sep = '| --- | --- | :---: | ---: | ---: | ---: | :---: |';
  const body = rows.map(r => {
    if (!r.ok) return `| \`${r.model}\` | — | ERR ${r.status || ''} (${r.stage || ''}) | — | — | — | — |`;
    const echo = r.returned_model ? `\`${r.returned_model}\`` : '—';
    return `| \`${r.model}\` | ${echo} | **${r.cache_verdict}** | ${r.cache_hit_pct}% | ${r.turn2.prompt_tokens} / ${r.turn2.cached_tokens} | ${r.turn1.ttft_ms}ms → ${r.turn2.ttft_ms}ms | ${r.streaming_verdict} (${r.turn2.stream_chunks} chunks) |`;
  });
  return [header, sep, ...body].join('\n');
}

function safeHostLabel(url) {
  try {
    return new URL(url).host;
  } catch {
    return 'unknown-host';
  }
}

async function showLiveSnapshot() {
  const res = await fetch('https://en.modelseed.dev/telemetry.json', { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`Failed to fetch telemetry.json (HTTP ${res.status})`);
  const snap = await res.json();
  console.log(`Live Modelseed Gateway Snapshot (${snap.updated_at})`);
  console.log(`30d measured requests: ${snap.gateway_summary.relay_requests_30d} (${snap.gateway_summary.relay_success_rate_30d}% success)\n`);
  const rows = Object.values(snap.models)
    .filter(m => m.probe?.ok)
    .map(m => ({
      model: m.id,
      ok: true,
      ttft_ms: m.probe.ttft_ms,
      total_ms: m.probe.total_ms,
      tps: m.probe.tps,
      usage_source: 'upstream',
      json_ok: m.probe.json_ok,
      cost_per_1k_usd: m.probe.cost_usd != null ? Number((m.probe.cost_usd * 1000).toFixed(3)) : null,
    }));
  console.log(renderMarkdownTable(rows));
}

async function main() {
  const { values } = parseArgs({
    options: {
      preset: { type: 'string', default: 'modelseed' },
      protocol: { type: 'string' },
      'base-url': { type: 'string' },
      'api-key': { type: 'string' },
      rates: { type: 'string' },
      models: { type: 'string' },
      prompt: { type: 'string' },
      runs: { type: 'string', default: '1' },
      warmup: { type: 'boolean', default: false },
      'audit-cache': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      live: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) {
    console.log(`modelseed-bench — Zero-dependency LLM gateway latency (p50/p95), strict-JSON & prompt-cache auditor

Usage:
  modelseed-bench --live                                                Show latest measured Modelseed telemetry snapshot (no key needed)
  modelseed-bench --preset modelseed --runs 5 --warmup                  Multi-run statistical benchmark (p50/p95 TTFT, TPS, usage provenance)
  modelseed-bench --audit-cache --preset deepseek                       Verify whether a gateway reports real prompt-cache hits & streaming
  modelseed-bench --audit-cache --base-url <url> --api-key <key> --models m1  Audit any custom OpenAI-compatible or Anthropic gateway

Options:
  --preset <name>       modelseed | openrouter | openai | deepseek | anthropic | ollama (default: modelseed)
  --protocol <type>     openai | anthropic (defaults to preset protocol)
  --base-url <url>      Override gateway base URL (requires explicit --api-key unless localhost)
  --api-key <key>       Explicit API key (otherwise only the selected preset's own env var is read)
  --runs <N>            Measured streaming requests per model, 1..50 (default: 1; >1 reports p50/p95 stats)
  --warmup              Discard 1 warmup request per model before measuring (recommended with --runs)
  --audit-cache         Run 2-turn ~1.5k-token prefix prompt-cache & streaming integrity audit
  --rates <file>        Optional JSON pricing table: { "<model>": { "in": <usd/1M>, "out": <usd/1M>, "cache_read"?: <usd/1M> } }
  --models <csv>        Comma-separated model IDs
  --prompt <text>       Custom prompt (benchmark mode)
  --json                Output sanitized JSON report (hosts & metrics only, never keys)
  --live                Fetch live gateway telemetry from https://en.modelseed.dev/telemetry.json`);
    return;
  }

  if (values.live) {
    await showLiveSnapshot();
    return;
  }

  const runs = Number(values.runs);
  if (!Number.isInteger(runs) || runs < 1 || runs > 50) {
    throw new Error(`Invalid --runs "${values.runs}". Pass an integer between 1 and 50.`);
  }

  const { apiKey, targetUrl, preset } = resolveApiKey({
    presetName: values.preset,
    baseUrl: values['base-url'],
    cliApiKey: values['api-key'],
  });

  const protocol = values.protocol || preset.protocol || 'openai';
  if (protocol !== 'openai' && protocol !== 'anthropic') {
    throw new Error(`Unknown --protocol "${protocol}". Valid protocols: openai, anthropic`);
  }

  if (!apiKey && values.preset !== 'ollama' && !isLocalhostUrl(targetUrl)) {
    const hint = values['base-url'] && !sameOrigin(values['base-url'], preset.baseUrl)
      ? 'Custom --base-url requires explicit --api-key (preset env vars are never sent to third-party hosts).'
      : `Missing API key. Set ${preset.envKey} or pass --api-key (or run --live for public telemetry).`;
    console.error(hint);
    process.exit(1);
  }

  const rates = values.rates ? loadRatesFile(values.rates) : null;
  const models = values.models ? values.models.split(',').map(s => s.trim()).filter(Boolean) : preset.models;

  if (values['audit-cache']) {
    const results = [];
    for (const model of models) {
      results.push(await auditPromptCache({ baseUrl: targetUrl, apiKey, model, protocol, rates }));
    }
    if (values.json) {
      console.log(JSON.stringify({
        mode: 'audit-cache',
        host: safeHostLabel(targetUrl),
        protocol,
        measured_at: new Date().toISOString(),
        results,
      }, null, 2));
    } else {
      console.log(`Prompt-Cache & Streaming Audit — host: ${safeHostLabel(targetUrl)} (${protocol})\n`);
      console.log(renderCacheAuditMarkdown(results));
    }
    return;
  }

  const prompt = values.prompt || DEFAULT_PROMPT;
  const results = [];
  if (runs > 1 || values.warmup) {
    for (const model of models) {
      results.push(await benchmarkModelMulti({ baseUrl: targetUrl, apiKey, model, protocol, prompt, rates, runs, warmup: values.warmup }));
    }
    if (values.json) {
      console.log(JSON.stringify({
        mode: 'benchmark-multi',
        host: safeHostLabel(targetUrl),
        protocol,
        runs,
        warmup: values.warmup,
        measured_at: new Date().toISOString(),
        results,
      }, null, 2));
    } else {
      console.log(`Statistical Benchmark (${runs} runs${values.warmup ? ' + 1 warmup' : ''}) — host: ${safeHostLabel(targetUrl)} (${protocol})\n`);
      console.log(renderMultiRunMarkdownTable(results));
    }
    return;
  }

  for (const model of models) {
    results.push(await benchmarkModel({ baseUrl: targetUrl, apiKey, model, protocol, prompt, rates }));
  }

  if (values.json) {
    console.log(JSON.stringify({
      mode: 'benchmark',
      host: safeHostLabel(targetUrl),
      protocol,
      runs: 1,
      measured_at: new Date().toISOString(),
      results,
    }, null, 2));
  } else {
    console.log(renderMarkdownTable(results));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => {
    console.error(err.message);
    process.exit(1);
  });
}
