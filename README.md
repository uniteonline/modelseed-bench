# modelseed-bench

Zero-dependency Node.js CLI to benchmark **streaming TTFT**, **tokens/sec throughput**, **strict-JSON reliability**, and **optional cost per 1,000 requests** across any OpenAI-compatible AI API (**Modelseed**, **OpenRouter**, **OpenAI**, or local **Ollama/vLLM**).

## Quick Start (No Key Needed for Live Snapshot)

Inspect the latest server-measured gateway snapshot directly from `https://en.modelseed.dev/telemetry.json` (refreshed every 15 minutes):

```bash
npx modelseed-bench --live
```

## Benchmark Models With Your Own API Key

```bash
export MODELSEED_API_KEY="sk-..."
npx modelseed-bench --preset modelseed
```

Benchmark any custom OpenAI-compatible endpoint (custom `--base-url` hosts require an explicit `--api-key`; provider env vars are strictly scoped to their matching preset host and never sent to third-party endpoints):

```bash
npx modelseed-bench \
  --base-url https://your-gateway.example/v1 \
  --api-key "$YOUR_GATEWAY_KEY" \
  --models model-a,model-b
```

## Optional Cost Estimation (`--rates`)

To avoid stale built-in prices, `modelseed-bench` does not hard-code token rates. It reports cost automatically when an endpoint includes `usage.cost` (or in `--live` mode), or when you pass an explicit JSON rate table:

```bash
npx modelseed-bench --preset modelseed --rates ./rates.json
```

Example `rates.json` (USD per 1M tokens):

```json
{
  "deepseek-v4-1-flash": { "in": 0.082, "out": 0.329 },
  "gpt-6.2-sol": { "in": 0.064, "out": 0.321 }
}
```

Output raw JSON for CI pipelines:

```bash
npx modelseed-bench --preset modelseed --json
```

## Links

- **Live gateway status & telemetry feed:** [en.modelseed.dev/status/](https://en.modelseed.dev/status/) · [`/telemetry.json`](https://en.modelseed.dev/telemetry.json)
- **Starter examples (Python, Node, Claude Code, Codex, Kilo/Cline, Open WebUI):** [uniteonline/modelseed-api-examples](https://github.com/uniteonline/modelseed-api-examples)

## License

MIT
