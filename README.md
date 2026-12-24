# modelseed-bench

Zero-dependency Node.js CLI for **multi-run p50/p95 TTFT & TPS benchmarking**, **explicit usage provenance (`upstream` vs `estimated`)**, **strict-JSON reliability**, **SSE streaming fidelity**, and **prompt-caching pass-through audits** across any OpenAI-compatible or Anthropic Messages API gateway (**OpenAI**, **Anthropic**, **DeepSeek**, **OpenRouter**, **Modelseed**, local **Ollama/vLLM**, or any custom `--base-url`).

> **Authorship disclosure:** Operator-built and maintained under the MIT license by [Modelseed](https://en.modelseed.dev/). All benchmarks and audits run client-side against whatever endpoint you specify; preset environment variables are strictly scoped to their matching host and never sent to third-party URLs.

## Quick Start (No Key Needed for Live Snapshot)

Inspect Modelseed's own 15-minute server-measured gateway snapshot from `https://en.modelseed.dev/telemetry.json` (self-reported by Modelseed — run `--runs` or `--audit-cache` below to measure with your own key):

```bash
npx modelseed-bench --live
```

## Multi-Run Statistical Benchmark (`--runs` & `--warmup`)

A single request is only a spot check. Pass `--runs <N>` (1..50) and `--warmup` to discard 1 cold connection warmup and measure **p50 / p95 TTFT**, **p50 / p95 total latency**, **p50 TPS**, **success rate**, **strict-JSON pass rate**, and explicit **`usage_source` (`upstream` vs `estimated`)**:

```bash
# Measure any OpenAI-compatible gateway across 5 runs + 1 warmup
npx modelseed-bench \
  --base-url https://your-gateway.example/v1 \
  --api-key "$YOUR_GATEWAY_KEY" \
  --models deepseek-chat,gpt-4o-mini \
  --runs 5 --warmup

# Or use a built-in preset (reads ONLY that preset's matching env var)
export DEEPSEEK_API_KEY="$YOUR_DEEPSEEK_KEY"
npx modelseed-bench --preset deepseek --runs 5 --warmup
```

Every table row and JSON entry labels `usage_source` as:
- **`upstream`** — token counts came directly from the endpoint's `usage` payload
- **`estimated`** — endpoint omitted `usage`; tokens were approximated from character length (never silently presented as upstream usage)

## Audit Prompt Caching & Streaming Fidelity (`--audit-cache`)

Coding-agent workloads (Claude Code, Codex CLI, Cline, OpenCode, SillyTavern) resend 80–97% repeated context on every turn. `--audit-cache` sends two back-to-back requests with an identical ~1,500-token deterministic system prefix and verifies:

- Real prompt-cache reads (`prompt_tokens_details.cached_tokens`, DeepSeek `prompt_cache_hit_tokens`, or Anthropic `cache_read_input_tokens`)
- Cache hit percentage on Turn 2 (`VERIFIED_HIT` vs `NO_CACHE_REPORTED`)
- Model echo (`returned_model` vs requested model ID)
- Streaming chunk integrity (`REAL_STREAM` vs `BUFFERED_OR_SHORT`)

**OpenAI-compatible endpoint:**

```bash
npx modelseed-bench --audit-cache \
  --base-url https://your-gateway.example/v1 \
  --api-key "$YOUR_GATEWAY_KEY" \
  --models deepseek-chat,gpt-4o-mini
```

**Anthropic Messages API endpoint (automatically sends `cache_control: { type: "ephemeral" }`):**

```bash
npx modelseed-bench --audit-cache \
  --protocol anthropic \
  --base-url https://your-gateway.example \
  --api-key "$YOUR_GATEWAY_KEY" \
  --models claude-sonnet-4-5
```

## Optional Cost Estimation (`--rates`)

To avoid stale built-in prices, `modelseed-bench` never hard-codes token rates. Cost is reported only when an endpoint returns `usage.cost` (or in `--live` mode), or when you pass an explicit JSON rate file (`cache_read` is optional):

```bash
npx modelseed-bench --preset modelseed --runs 5 --warmup --rates ./rates.json
```

Example `rates.json` (USD per 1M tokens):

```json
{
  "deepseek-v4-1-flash": { "in": 0.082, "cache_read": 0.00164, "out": 0.329 },
  "gpt-6.2-sol": { "in": 0.064, "cache_read": 0.00321, "out": 0.321 }
}
```

Output sanitized JSON (hosts and metrics only — API keys are never written to output) for CI pipelines or issue reports:

```bash
npx modelseed-bench --preset deepseek --runs 5 --warmup --json
```

## Links

- **Live gateway status & telemetry feed:** [en.modelseed.dev/status/](https://en.modelseed.dev/status/) · [modelseed.dev/status/](https://modelseed.dev/status/) · [`/telemetry.json`](https://modelseed.dev/telemetry.json)
- **Prompt cache verification & unified gateway docs (RU):** [Верификация Prompt Caching](https://modelseed.dev/trust/cache-verification/) · [Единый AI API-шлюз](https://modelseed.dev/docs/ai-api-gateway/) · [DeepSeek API и цены](https://modelseed.dev/models/deepseek/) · [Тарифы в рублях](https://modelseed.dev/pricing/) · [OpenAI SDK (Python / Node.js)](https://modelseed.dev/docs/openai-sdk/)
- **Starter examples (Make.com, Python, Node, Claude Code, Codex, Kilo/Cline, Open WebUI):** [uniteonline/modelseed-api-examples](https://github.com/uniteonline/modelseed-api-examples)

## License

MIT
