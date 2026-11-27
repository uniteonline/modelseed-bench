#!/usr/bin/env node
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

export const MODEL_RATES_USD_PER_1M = {
  'deepseek-v4-1-flash': { in: 0.082, out: 0.329 },
  'deepseek-v4-pro': { in: 0.410, out: 1.231 },
  'glm-5.3-flash': { in: 0.100, out: 0.351 },
  'qwen3.8-flash': { in: 0.191, out: 0.644 },
  'qwen4-max': { in: 0.836, out: 2.509 },
  'gpt-6.2-sol': { in: 0.064, out: 0.321 },
  'claude-opus-5-5-kiro': { in: 0.295, out: 1.477 },
  'Doubao-Seed-2.1-pro': { in: 1.211, out: 6.055 },
};

export const DEFAULT_PROMPT =
  'Extract vendor, date, and amount_usd as strict minified JSON only (no markdown): ' +
  '"Invoice #409 from Orbit Cloud Ltd dated 2026-11-24 for USD 148.50."';

export function validateStrictJson(text) {
  const cleaned = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  try {
    const parsed = JSON.parse(cleaned);
    return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed));
  } catch {
    return false;
  }
}

export function estimateCostUsd(model, promptTokens, completionTokens) {
  const rate = MODEL_RATES_USD_PER_1M[model];
  if (!rate) return null;
  return Number(((promptTokens * rate.in + completionTokens * rate.out) / 1_000_000).toFixed(6));
}

export async function benchmarkModel({ baseUrl, apiKey, model, prompt = DEFAULT_PROMPT, maxTokens = 400, fetcher = fetch }) {
  const endpoint = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const t0 = performance.now();
  let ttftMs = null;
  let content = '';
  let promptTokens = 0;
  let completionTokens = 0;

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
  const costUsd = estimateCostUsd(model, promptTokens, completionTokens);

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
  modelseed-bench --live                           Show latest measured Modelseed gateway snapshot (no key needed)
  modelseed-bench --preset modelseed               Benchmark default models using MODELSEED_API_KEY
  modelseed-bench --base-url <url> --models a,b    Benchmark any OpenAI-compatible endpoint

Options:
  --preset <name>    modelseed | openrouter | openai | ollama (default: modelseed)
  --base-url <url>   Override OpenAI-compatible base URL
  --api-key <key>    Override API key (or set MODELSEED_API_KEY / OPENAI_API_KEY / OPENROUTER_API_KEY)
  --models <csv>     Comma-separated model IDs
  --prompt <text>    Custom prompt
  --json             Output raw JSON
  --live             Fetch public live gateway telemetry from https://en.modelseed.dev/telemetry.json`);
    return;
  }

  if (values.live) {
    await showLiveSnapshot();
    return;
  }

  const preset = PRESETS[values.preset] || PRESETS.modelseed;
  const baseUrl = values['base-url'] || preset.baseUrl;
  const apiKey = values['api-key'] || process.env[preset.envKey] || process.env.MODELSEED_API_KEY || process.env.OPENAI_API_KEY || '';
  if (!apiKey && values.preset !== 'ollama') {
    console.error(`Missing API key. Set ${preset.envKey} (get $1-$2 free welcome credits at https://en.modelseed.dev/) or run with --live.`);
    process.exit(1);
  }
  const models = values.models ? values.models.split(',').map(s => s.trim()).filter(Boolean) : preset.models;
  const prompt = values.prompt || DEFAULT_PROMPT;

  const results = [];
  for (const model of models) {
    results.push(await benchmarkModel({ baseUrl, apiKey, model, prompt }));
  }

  if (values.json) console.log(JSON.stringify({ baseUrl, measured_at: new Date().toISOString(), results }, null, 2));
  else console.log(renderMarkdownTable(results));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => {
    console.error(err.message);
    process.exit(1);
  });
}
