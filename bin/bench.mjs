#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

export const PRESETS = {
  modelseed: {
    baseUrl: 'https://api.modelseed.dev/v1',
    envKey: 'MODELSEED_API_KEY',
    models: ['deepseek-v4-1-flash', 'glm-5.3-flash', 'qwen3.8-flash', 'gpt-6.2-sol', 'claude-opus-5-5-kiro'],
  },
  openrouter: {
    baseUrl: 'https://openrouter.ai/api/v1',
    envKey: 'OPENROUTER_API_KEY',
    models: ['deepseek/deepseek-chat', 'qwen/qwen-2.5-72b-instruct'],
  },
  openai: {
    baseUrl: 'https://api.openai.com/v1',
    envKey: 'OPENAI_API_KEY',
    models: ['gpt-4o-mini'],
  },
  ollama: {
    baseUrl: 'http://127.0.0.1:11434/v1',
    envKey: 'OLLAMA_API_KEY',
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
    throw new Error('Rates file must be a JSON object mapping model IDs to { "in": <usd_per_1m>, "out": <usd_per_1m> }.');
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

export function estimateCostUsd(model, promptTokens, completionTokens, rates = null) {
  if (!rates || typeof rates !== 'object') return null;
  const rate = rates[model];
  if (!rate || typeof rate.in !== 'number' || typeof rate.out !== 'number') return null;
  return Number(((promptTokens * rate.in + completionTokens * rate.out) / 1_000_000).toFixed(6));
}

export async function benchmarkModel({
  baseUrl,
  apiKey,
  model,
  prompt = DEFAULT_PROMPT,
  maxTokens = 400,
  rates = null,
  fetcher = fetch,
}) {
  const endpoint = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const t0 = performance.now();
  let ttftMs = null;
  let content = '';
  let promptTokens = 0;
  let completionTokens = 0;
  let reportedCostUsd = null;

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
      messages: [{ role: 'user', content: prompt }],
    }),
    signal: AbortSignal.timeout(45000),
  });

  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    return { model, ok: false, status: resp.status, error: body.slice(0, 140) };
  }

  const ct = (resp.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('application/json')) {
    const payload = await resp.json();
    content = String(payload?.choices?.[0]?.message?.content || '').trim();
    promptTokens = Number(payload?.usage?.prompt_tokens || 0);
    completionTokens = Number(payload?.usage?.completion_tokens || 0);
    if (typeof payload?.usage?.cost === 'number') reportedCostUsd = payload.usage.cost;
    ttftMs = Math.max(1, Math.round(performance.now() - t0));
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
          const delta = chunk?.choices?.[0]?.delta?.content;
          if (typeof delta === 'string' && delta.length > 0) {
            if (ttftMs === null) ttftMs = Math.max(1, Math.round(performance.now() - t0));
            content += delta;
          }
          if (chunk?.usage) {
            promptTokens = Number(chunk.usage.prompt_tokens || promptTokens);
            completionTokens = Number(chunk.usage.completion_tokens || completionTokens);
            if (typeof chunk.usage.cost === 'number') reportedCostUsd = chunk.usage.cost;
          }
        } catch { /* ignore partial chunk */ }
      }
    }
  }

  const totalMs = Math.max(1, Math.round(performance.now() - t0));
  if (ttftMs === null) ttftMs = totalMs;
  if (!completionTokens) completionTokens = Math.max(1, Math.ceil(content.length / 3.5));
  const genMs = totalMs - ttftMs;
  const tps = Number((completionTokens / ((genMs >= 200 ? genMs : totalMs) / 1000)).toFixed(1));
  const jsonOk = validateStrictJson(content);
  const costUsd = reportedCostUsd != null
    ? Number(reportedCostUsd.toFixed(6))
    : estimateCostUsd(model, promptTokens, completionTokens, rates);

  return {
    model,
    ok: true,
    ttft_ms: ttftMs,
    total_ms: totalMs,
    tps,
    json_ok: jsonOk,
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    cost_usd: costUsd,
    cost_per_1k_usd: costUsd != null ? Number((costUsd * 1000).toFixed(3)) : null,
    sample: content.trim().slice(0, 120),
  };
}

export function renderMarkdownTable(rows) {
  const header = '| Model | Status | TTFT | Total | TPS | Strict JSON | Cost / 1k reqs |';
  const sep = '| --- | --- | ---: | ---: | ---: | :---: | ---: |';
  const body = rows.map(r => {
    if (!r.ok) return `| \`${r.model}\` | ERR ${r.status || ''} | — | — | — | — | — |`;
    return `| \`${r.model}\` | OK | ${r.ttft_ms}ms | ${r.total_ms}ms | ${r.tps} | ${r.json_ok ? 'PASS' : 'FAIL'} | ${r.cost_per_1k_usd != null ? '$' + r.cost_per_1k_usd : '—'} |`;
  });
  return [header, sep, ...body].join('\n');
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
      json_ok: m.probe.json_ok,
      cost_per_1k_usd: m.probe.cost_usd != null ? Number((m.probe.cost_usd * 1000).toFixed(3)) : null,
    }));
  console.log(renderMarkdownTable(rows));
}

async function main() {
  const { values } = parseArgs({
    options: {
      preset: { type: 'string', default: 'modelseed' },
      'base-url': { type: 'string' },
      'api-key': { type: 'string' },
      rates: { type: 'string' },
      models: { type: 'string' },
      prompt: { type: 'string' },
      json: { type: 'boolean', default: false },
      live: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) {
    console.log(`modelseed-bench — Zero-dependency OpenAI-compatible LLM latency, JSON & cost benchmark

Usage:
  modelseed-bench --live                                        Show latest measured Modelseed telemetry snapshot (no key needed)
  modelseed-bench --preset modelseed                            Benchmark default models using MODELSEED_API_KEY
  modelseed-bench --base-url <url> --api-key <key> --models a,b Benchmark any custom OpenAI-compatible endpoint

Options:
  --preset <name>    modelseed | openrouter | openai | ollama (default: modelseed)
  --base-url <url>   Override OpenAI-compatible base URL (requires explicit --api-key unless localhost)
  --api-key <key>    Explicit API key (otherwise only the selected preset's own env var is read)
  --rates <file>     Optional JSON pricing table: { "<model>": { "in": <usd/1M>, "out": <usd/1M> } }
  --models <csv>     Comma-separated model IDs
  --prompt <text>    Custom prompt
  --json             Output raw JSON
  --live             Fetch live gateway telemetry from https://en.modelseed.dev/telemetry.json`);
    return;
  }

  if (values.live) {
    await showLiveSnapshot();
    return;
  }

  const { apiKey, targetUrl, preset } = resolveApiKey({
    presetName: values.preset,
    baseUrl: values['base-url'],
    cliApiKey: values['api-key'],
  });

  if (!apiKey && values.preset !== 'ollama' && !isLocalhostUrl(targetUrl)) {
    const hint = values['base-url'] && !sameOrigin(values['base-url'], preset.baseUrl)
      ? 'Custom --base-url requires explicit --api-key (preset env vars are never sent to third-party hosts).'
      : `Missing API key. Set ${preset.envKey} or pass --api-key (or run --live for public telemetry).`;
    console.error(hint);
    process.exit(1);
  }

  const rates = values.rates ? loadRatesFile(values.rates) : null;
  const models = values.models ? values.models.split(',').map(s => s.trim()).filter(Boolean) : preset.models;
  const prompt = values.prompt || DEFAULT_PROMPT;

  const results = [];
  for (const model of models) {
    results.push(await benchmarkModel({ baseUrl: targetUrl, apiKey, model, prompt, rates }));
  }

  if (values.json) console.log(JSON.stringify({ baseUrl: targetUrl, measured_at: new Date().toISOString(), results }, null, 2));
  else console.log(renderMarkdownTable(results));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => {
    console.error(err.message);
    process.exit(1);
  });
}
