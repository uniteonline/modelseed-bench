# modelseed-bench

Zero-dependency Node.js CLI to benchmark **streaming TTFT**, **tokens/sec throughput**, **strict-JSON reliability**, and **cost per 1,000 requests** across any OpenAI-compatible AI API (**Modelseed**, **OpenRouter**, **OpenAI**, **DeepSeek**, or local **Ollama/vLLM**).

## Quick Start (Zero Install, Zero Key Needed for Live Snapshot)

Inspect the latest live 15-minute measured gateway benchmark directly from `https://en.modelseed.dev/telemetry.json`:

```bash
npx github:uniteonline/modelseed-bench --live
```

## Benchmark Models With Your Own API Key

```bash
export MODELSEED_API_KEY="sk-..."
npx github:uniteonline/modelseed-bench --preset modelseed
```

Benchmark any custom OpenAI-compatible endpoint or local Ollama server:

```bash
npx github:uniteonline/modelseed-bench \
  --base-url https://api.modelseed.dev/v1 \
  --models deepseek-v4-1-flash,glm-5.3-flash,qwen3.8-flash,gpt-6.2-sol,claude-opus-5-5-kiro
```

Output raw JSON for CI pipelines or automated cost tracking:

```bash
npx github:uniteonline/modelseed-bench --preset modelseed --json
```

## Free Test Credits & Full Examples

- **Free welcome bonus (no card required):** [en.modelseed.dev](https://en.modelseed.dev/) (1,000–2,000 credits for new verified accounts)
- **Live gateway status & telemetry feed:** [en.modelseed.dev/status/](https://en.modelseed.dev/status/) · [`/telemetry.json`](https://en.modelseed.dev/telemetry.json)
- **Full starter repo (Python, Node, Claude Code, Codex, Kilo/Cline, Open WebUI, 1C BSL):** [uniteonline/modelseed-api-examples](https://github.com/uniteonline/modelseed-api-examples)

## License

MIT
