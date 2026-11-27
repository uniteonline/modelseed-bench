import test from 'node:test';
import assert from 'node:assert/strict';
import { benchmarkModel, estimateCostUsd, renderMarkdownTable, validateStrictJson } from '../bin/bench.mjs';

test('validates strict JSON responses including fenced JSON', () => {
  assert.equal(validateStrictJson('{"vendor":"Orbit","amount_usd":148.5}'), true);
  assert.equal(validateStrictJson('```json\n{"ok":true}\n```'), true);
  assert.equal(validateStrictJson('Sure! Here is your data: vendor Orbit'), false);
});

test('computes accurate USD cost for known models', () => {
  assert.equal(estimateCostUsd('deepseek-v4-1-flash', 1000, 1000), 0.000411);
  assert.equal(estimateCostUsd('unknown-model', 100, 100), null);
});

test('benchmarks streaming OpenAI SSE endpoint and renders markdown table', async () => {
  const mockFetcher = async () => new Response(
    [
      'data: {"choices":[{"delta":{"content":"{\\"vendor\\":\\"Orbit\\",\\"amount_usd\\":148.5}"}}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":50,"completion_tokens":20}}\n\n',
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
  assert.ok(row.cost_usd > 0);

  const md = renderMarkdownTable([row]);
  assert.match(md, /\| `deepseek-v4-1-flash` \| OK \|/);
  assert.match(md, /PASS/);
});
