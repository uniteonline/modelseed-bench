# modelseed-bench

Zero-dependency Node.js CLI to benchmark **streaming TTFT**, **tokens/sec throughput**, **strict-JSON reliability**, **streaming fidelity**, and **prompt-caching pass-through** across any OpenAI-compatible or Anthropic Messages API gateway (**OpenAI**, **Anthropic**, **DeepSeek**, **OpenRouter**, **Modelseed**, local **Ollama/vLLM**, or any custom `--base-url`).

> **Authorship disclosure:** Operator-built and maintained under the MIT license by [Modelseed](https://en.modelseed.dev/). All benchmarks and audits run client-side against whatever endpoint you specify; preset environment variables are strictly scoped to their matching host and never sent to third-party URLs.

## Quick Start (No Key Needed for Live Snapshot)

Inspect the latest server-measured gateway snapshot from `https://en.modelseed.dev/telemetry.json` (refreshed every 15 minutes):

```bash
npx modelseed-bench --live
```

## Audit Prompt Caching & Streaming Fidelity (`--audit-cache`)

Many coding-agent workloads (Claude Code, Codex CLI, Cline, OpenCode, SillyTavern) resend 80–97% repeated context on every turn. `--audit-cache` sends two back-to-back requests with an identical ~1,500-token deterministic system prefix and verifies:

- Whether the gateway reports real prompt-cache reads (`prompt_tokens_details.cached_tokens`, `prompt_cache_hit_tokens`, or Anthropic `cache_read_input_tokens`)
- Cache hit percentage on Turn 2 (`VERIFIED_HIT` vs `NO_CACHE_REPORTED`)
- Model echo (`returned_model` vs requested model ID)
- Streaming chunk integrity (`REAL_STREAM` vs `BUFFERED_OR_SHORT`)

**Audit any custom OpenAI-compatible gateway:**

```bash
npx modelseed-bench --audit-cache \
  --base-url https://your-gateway.example/v1 \
  --api-key "$YOUR_GATEWAY_KEY" \
  --models deepseek-chat,gpt-4o-mini
```

**Audit an Anthropic Messages API endpoint (automatically sends `cache_control: { type: "ephemeral" }`):**

```bash
npx modelseed-bench --audit-cache \
  --protocol anthropic \
  --base-url https://your-gateway.example \
  --api-key "$YOUR_GATEWAY_KEY" \
  --models claude-sonnet-4-5
```

**Audit with a built-in preset (strictly reads only that preset's own env var):**

```bash
# Supported presets: modelseed | openrouter | openai | deepseek | anthropic | ollama
export DEEPSEEK_API_KEY="$YOUR_DEEPSEEK_KEY"
npx modelseed-bench --audit-cache --preset deepseek
```

## Standard Latency & Strict-JSON Benchmark

```bash
export MODELSEED_API_KEY="$YOUR_MODELSEED_KEY"
npx modelseed-bench --preset modelseed
```

Custom endpoints always require an explicit `--api-key` (unless `localhost` / `127.0.0.1`):

```bash
npx modelseed-bench \
  --base-url https://your-gateway.example/v1 \
  --api-key "$YOUR_GATEWAY_KEY" \
  --models model-a,model-b
```

## Optional Cost Estimation (`--rates`)

To avoid stale built-in prices, `modelseed-bench` does not hard-code token rates. Cost is reported only when an endpoint returns `usage.cost` (or in `--live` mode), or when you pass an explicit JSON rate file (`cache_read` is optional):

```bash
npx modelseed-bench --audit-cache --preset modelseed --rates ./rates.json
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
npx modelseed-bench --audit-cache --preset deepseek --json
```

## Links

- **Live gateway status & telemetry feed:** [en.modelseed.dev/status/](https://en.modelseed.dev/status/) · [`/telemetry.json`](https://en.modelseed.dev/telemetry.json)
- **Starter examples (Python, Node, Claude Code, Codex, Kilo/Cline, Open WebUI):** [uniteonline/modelseed-api-examples](https://github.com/uniteonline/modelseed-api-examples)

## License

MIT
