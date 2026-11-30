import test from 'node:test';
import assert from 'node:assert/strict';
import {
  auditPromptCache,
  benchmarkModel,
  benchmarkModelMulti,
  buildCacheAuditPrefix,
  estimateCostUsd,
  extractUsageMetrics,
  percentile,
  renderCacheAuditMarkdown,
  renderMarkdownTable,
  renderMultiRunMarkdownTable,
  resolveApiKey,
  validateStrictJson,
} from '../bin/bench.mjs';

test('validates strict JSON responses including fenced JSON', () => {
  assert.equal(validateStrictJson('{"vendor":"Orbit","amount_usd":148.5}'), true);
  assert.equal(validateStrictJson('```json\n{"ok":true}\n```'), true);
  assert.equal(validateStrictJson('Sure! Here is your data: vendor Orbit'), false);
});

test('computes nearest-rank percentiles cleanly', () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([120], 95), 120);
  assert.equal(percentile([500, 100, 300, 200, 400], 50), 300);
  assert.equal(percentile([500, 100, 300, 200, 400], 95), 500);
});

test('never falls back to other providers env keys and blocks key leakage to custom --base-url', () => {
  const env = {
    MODELSEED_API_KEY: 'ms-secret',
    OPENAI_API_KEY: 'oa-secret',
    DEEPSEEK_API_KEY: 'ds-secret',
    ANTHROPIC_API_KEY: 'an-secret',
    OPENROUTER_API_KEY: '',
  };

  assert.equal(resolveApiKey({ presetName: 'openrouter', env }).apiKey, '');
  assert.equal(resolveApiKey({ presetName: 'modelseed', baseUrl: 'https://third-party.example/v1', env }).apiKey, '');
  assert.equal(resolveApiKey({ presetName: 'modelseed', baseUrl: 'https://third-party.example/v1', cliApiKey: 'custom-explicit-key', env }).apiKey, 'custom-explicit-key');
  assert.equal(resolveApiKey({ presetName: 'modelseed', env }).apiKey, 'ms-secret');
  assert.equal(resolveApiKey({ presetName: 'openai', env }).apiKey, 'oa-secret');
  assert.equal(resolveApiKey({ presetName: 'deepseek', env }).apiKey, 'ds-secret');
  assert.equal(resolveApiKey({ presetName: 'anthropic', env }).apiKey, 'an-secret');
  assert.throws(() => resolveApiKey({ presetName: 'nonexistent', env }), /Unknown --preset/);
});

test('computes USD cost only from explicit rate table (including optional cache_read rate)', () => {
  assert.equal(estimateCostUsd('deepseek-v4-1-flash', 1000, 1000), null);
  const rates = {
    'deepseek-v4-1-flash': { in: 0.082, out: 0.329, cache_read: 0.00164 },
  };
  assert.equal(estimateCostUsd('deepseek-v4-1-flash', 1000, 1000, rates), 0.000411);
  assert.equal(estimateCostUsd('deepseek-v4-1-flash', 1000, 1000, rates, 900), 0.000339);
  assert.equal(estimateCostUsd('unknown-model', 100, 100, rates), null);
});

test('extracts cache usage fields across OpenAI, DeepSeek, and Anthropic schemas', () => {
  assert.equal(extractUsageMetrics({ prompt_tokens: 1500, prompt_tokens_details: { cached_tokens: 1400 } }).cachedTokens, 1400);
  assert.equal(extractUsageMetrics({ prompt_tokens: 1500, prompt_cache_hit_tokens: 1280 }).cachedTokens, 1280);
  const anth = extractUsageMetrics({ input_tokens: 50, cache_read_input_tokens: 1450, cache_creation_input_tokens: 0, output_tokens: 25 });
  assert.equal(anth.cachedTokens, 1450);
  assert.equal(anth.completionTokens, 25);
});

test('benchmarks streaming OpenAI SSE endpoint, labels usage_source explicitly, and renders markdown table', async () => {
  const mockWithUsage = async () => new Response(
    [
      'data: {"model":"deepseek-v4-1-flash","choices":[{"delta":{"content":"{\\"vendor\\":\\"Orbit\\","}}]}\n\n',
      'data: {"model":"deepseek-v4-1-flash","choices":[{"delta":{"content":"\\"amount_usd\\":148.5}"}}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":50,"completion_tokens":20,"cost":0.000012}}\n\n',
      'data: [DONE]\n\n',
    ].join(''),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  );

  const row = await benchmarkModel({
    baseUrl: 'https://api.modelseed.dev/v1',
    apiKey: 'unit-test-token',
    model: 'deepseek-v4-1-flash',
    fetcher: mockWithUsage,
  });

  assert.equal(row.ok, true);
  assert.equal(row.usage_source, 'upstream');
  assert.equal(row.json_ok, true);
  assert.equal(row.cost_usd, 0.000012);

  const md = renderMarkdownTable([row]);
  assert.match(md, /\| `deepseek-v4-1-flash` \| OK \|/);
  assert.match(md, /\| upstream \|/);
  assert.match(md, /\$0\.012/);

  // When endpoint omits usage completely, usage_source MUST be "estimated"
  const mockNoUsage = async () => new Response(
    [
      'data: {"model":"custom-model","choices":[{"delta":{"content":"{\\"ok\\":true}"}}]}\n\n',
      'data: [DONE]\n\n',
    ].join(''),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  );
  const estRow = await benchmarkModel({
    baseUrl: 'https://custom.example/v1',
    apiKey: 'unit-test-token',
    model: 'custom-model',
    fetcher: mockNoUsage,
  });
  assert.equal(estRow.ok, true);
  assert.equal(estRow.usage_source, 'estimated');
  assert.match(renderMarkdownTable([estRow]), /\| estimated \|/);
});

test('runs multi-iteration benchmark (--runs + --warmup) with p50/p95 stats and partial error tracking', async () => {
  let calls = 0;
  const mockFetcher = async () => {
    calls++;
    // Call 1 is discarded warmup; Call 4 fails with 503; remaining 4 succeed
    if (calls === 4) return new Response('upstream overloaded', { status: 503 });
    return new Response(
      [
        'data: {"model":"gpt-6.2-sol","choices":[{"delta":{"content":"{\\"vendor\\":\\"Orbit\\",\\"amount_usd\\":148.5}"}}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":45,"completion_tokens":18,"cost":0.000020}}\n\n',
        'data: [DONE]\n\n',
      ].join(''),
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    );
  };

  const summary = await benchmarkModelMulti({
    baseUrl: 'https://api.modelseed.dev/v1',
    apiKey: 'unit-test-token',
    model: 'gpt-6.2-sol',
    runs: 5,
    warmup: true,
    fetcher: mockFetcher,
  });

  assert.equal(calls, 6, '1 warmup + 5 measured runs');
  assert.equal(summary.ok, true);
  assert.equal(summary.runs_requested, 5);
  assert.equal(summary.runs_ok, 4);
  assert.equal(summary.success_rate_pct, 80);
  assert.equal(summary.json_pass_rate, '4/4');
  assert.equal(summary.usage_source, 'upstream');
  assert.ok(summary.ttft_p50_ms >= 1 && summary.ttft_p95_ms >= summary.ttft_p50_ms);
  assert.equal(summary.cost_per_1k_usd, 0.02);

  const md = renderMultiRunMarkdownTable([summary]);
  assert.match(md, /4\/5 \(80%\)/);
  assert.match(md, /upstream/);
  assert.match(md, /4\/4/);
});

test('audits OpenAI-compatible prompt caching (VERIFIED_HIT, real streaming, and model echo)', async () => {
  let call = 0;
  const seenPrefixes = [];
  const mockFetcher = async (_url, init) => {
    call++;
    const body = JSON.parse(init.body);
    seenPrefixes.push(body.messages[0].content);
    const cached = call === 1 ? 0 : 1408;
    return new Response(
      [
        'data: {"model":"gpt-6.2-sol","choices":[{"delta":{"content":"{\\"turn\\":"}}]}\n\n',
        `data: {"model":"gpt-6.2-sol","choices":[{"delta":{"content":"${call},\\"spec\\":"}}]}\n\n`,
        `data: {"model":"gpt-6.2-sol","choices":[{"delta":{"content":"\\"SPEC-00${call}\\"}"}}]}\n\n`,
        `data: {"choices":[],"usage":{"prompt_tokens":1550,"completion_tokens":18,"prompt_tokens_details":{"cached_tokens":${cached}}}}\n\n`,
        'data: [DONE]\n\n',
      ].join(''),
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    );
  };

  const prefix = buildCacheAuditPrefix(28);
  assert.ok(prefix.length > 4000, 'prefix must comfortably exceed 1,024 tokens');

  const res = await auditPromptCache({
    baseUrl: 'https://gateway.example/v1',
    apiKey: 'secret-never-logged',
    model: 'gpt-6.2-sol',
    pauseMs: 0,
    fetcher: mockFetcher,
  });

  assert.equal(seenPrefixes[0], seenPrefixes[1], 'turn 1 and turn 2 must send byte-identical system prefix');
  assert.equal(res.ok, true);
  assert.equal(res.cache_verdict, 'VERIFIED_HIT');
  assert.equal(res.cache_hit_pct, 90.8);
  assert.equal(res.streaming_verdict, 'REAL_STREAM');
  assert.equal(res.returned_model, 'gpt-6.2-sol');
  assert.ok(!JSON.stringify(res).includes('secret-never-logged'));

  const md = renderCacheAuditMarkdown([res]);
  assert.match(md, /VERIFIED_HIT/);
  assert.match(md, /90\.8%/);
  assert.match(md, /REAL_STREAM/);
});

test('audits Anthropic Messages API prompt caching with cache_control ephemeral and detects buffered responses', async () => {
  let call = 0;
  let capturedHeaders = null;
  let capturedBody = null;
  const mockFetcher = async (url, init) => {
    call++;
    assert.ok(url.endsWith('/v1/messages'));
    capturedHeaders = init.headers;
    capturedBody = JSON.parse(init.body);
    if (call === 1) {
      return new Response(
        [
          'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-opus-5-5-kiro","usage":{"input_tokens":40,"cache_creation_input_tokens":1500,"cache_read_input_tokens":0}}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"{\\"turn\\":1}"}}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":12}}\n\n',
        ].join(''),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    }
    return new Response(
      [
        'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-opus-5-5-kiro","usage":{"input_tokens":40,"cache_creation_input_tokens":0,"cache_read_input_tokens":1500}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"{\\"turn\\":2}"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":12}}\n\n',
      ].join(''),
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    );
  };

  const res = await auditPromptCache({
    baseUrl: 'https://api.modelseed.dev',
    apiKey: 'anth-secret',
    model: 'claude-opus-5-5-kiro',
    protocol: 'anthropic',
    pauseMs: 0,
    fetcher: mockFetcher,
  });

  assert.equal(capturedHeaders['x-api-key'], 'anth-secret');
  assert.deepEqual(capturedBody.system[0].cache_control, { type: 'ephemeral' });
  assert.equal(res.ok, true);
  assert.equal(res.cache_verdict, 'VERIFIED_HIT');
  assert.equal(res.cache_hit_pct, 97.4);
  assert.equal(res.turn1.cache_creation_tokens, 1500);
  assert.equal(res.turn2.cached_tokens, 1500);
  assert.equal(res.streaming_verdict, 'BUFFERED_OR_SHORT');
});
