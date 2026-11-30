import test from 'node:test';
import assert from 'node:assert/strict';
import {
  benchmarkModel,
  estimateCostUsd,
  renderMarkdownTable,
  resolveApiKey,
  validateStrictJson,
} from '../bin/bench.mjs';

test('validates strict JSON responses including fenced JSON', () => {
  assert.equal(validateStrictJson('{"vendor":"Orbit","amount_usd":148.5}'), true);
  assert.equal(validateStrictJson('```json\n{"ok":true}\n```'), true);
  assert.equal(validateStrictJson('Sure! Here is your data: vendor Orbit'), false);
});

test('never falls back to other providers env keys and blocks key leakage to custom --base-url', () => {
  const env = {
    MODELSEED_API_KEY: 'ms-secret',
    OPENAI_API_KEY: 'oa-secret',
    OPENROUTER_API_KEY: '',
  };

  // Selecting openrouter must NOT leak MODELSEED_API_KEY or OPENAI_API_KEY
  const orRes = resolveApiKey({ presetName: 'openrouter', env });
  assert.equal(orRes.apiKey, '');

  // Passing a third-party --base-url must NEVER read MODELSEED_API_KEY or OPENAI_API_KEY
  const customRes = resolveApiKey({
    presetName: 'modelseed',
    baseUrl: 'https://third-party.example/v1',
    env,
  });
  assert.equal(customRes.apiKey, '');

  // Explicit --api-key works for third-party --base-url
  const explicitRes = resolveApiKey({
    presetName: 'modelseed',
    baseUrl: 'https://third-party.example/v1',
    cliApiKey: 'custom-explicit-key',
    env,
  });
  assert.equal(explicitRes.apiKey, 'custom-explicit-key');

  // Matching preset host reads ONLY that preset's env key
  const msRes = resolveApiKey({ presetName: 'modelseed', env });
  assert.equal(msRes.apiKey, 'ms-secret');
  const oaRes = resolveApiKey({ presetName: 'openai', env });
  assert.equal(oaRes.apiKey, 'oa-secret');

  // Unknown preset throws instead of silently falling back to modelseed
  assert.throws(() => resolveApiKey({ presetName: 'nonexistent', env }), /Unknown --preset/);
});

test('computes USD cost only from explicit rate table or upstream usage.cost (no stale built-in prices)', () => {
  assert.equal(estimateCostUsd('deepseek-v4-1-flash', 1000, 1000), null);
  const rates = { 'deepseek-v4-1-flash': { in: 0.082, out: 0.329 } };
  assert.equal(estimateCostUsd('deepseek-v4-1-flash', 1000, 1000, rates), 0.000411);
  assert.equal(estimateCostUsd('unknown-model', 100, 100, rates), null);
});

test('benchmarks streaming OpenAI SSE endpoint, uses upstream usage.cost when present, and renders markdown table', async () => {
  const mockFetcher = async () => new Response(
    [
      'data: {"choices":[{"delta":{"content":"{\\"vendor\\":\\"Orbit\\",\\"amount_usd\\":148.5}"}}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":50,"completion_tokens":20,"cost":0.000012}}\n\n',
      'data: [DONE]\n\n',
    ].join(''),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  );

  const row = await benchmarkModel({
    baseUrl: 'https://api.modelseed.dev/v1',
    apiKey: 'sk-test',
    model: 'deepseek-v4-1-flash',
    fetcher: mockFetcher,
  });

  assert.equal(row.ok, true);
  assert.equal(row.json_ok, true);
  assert.equal(row.prompt_tokens, 50);
  assert.equal(row.completion_tokens, 20);
  assert.equal(row.cost_usd, 0.000012);

  const md = renderMarkdownTable([row]);
  assert.match(md, /\| `deepseek-v4-1-flash` \| OK \|/);
  assert.match(md, /PASS/);
  assert.match(md, /\$0\.012/);
});
