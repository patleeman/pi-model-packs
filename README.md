# pi-model-packs

Model-specific harness packs (tools, prefix-cache-stable prompts, mode-aware samplers, and hooks) for stock **[Pi](https://pi.dev)**.

Frontier models can brute-force a generic 40-tool harness; local open-weight models like **Qwen3.8-27B**, **Qwen4-35B-A3B**, and **Gemma 4 31B** perform dramatically better when their tool surface, sampling parameters, and thinking-trace rules match what the model was trained for.

`pi-model-packs` is a zero-dependency stock `pi` extension that **auto-detects the active model** on session start and model switch (`Ctrl+P`, `--model`, or BB Studio thread model selection) and activates the matching pack automatically—leaving stock `pi` completely untouched for models without a pack.

## Install

```bash
pi install github:patleeman/pi-model-packs
```

Works identically in terminal `pi`, BB Studio (`Pi` provider), and headless automations.

## Included Packs

| Pack ID | Matches | What It Tunes |
| :--- | :--- | :--- |
| `qwen` | `*qwen4*`, `*qwen3.8*`, `*qwen3.6*`, `*qwen3-coder*`, `*qwen3*`, `*qwen2.5-coder*` | Mode-aware samplers (`temp=1.0, top_p=0.95, top_k=20` in thinking mode with `preserve_thinking: true`; `temp=0.7, top_p=0.80, presence_penalty=1.5` when thinking is `off`), prefix-cache-stable prompt rules that respect Qwen's native Jinja template, and a lean built-in tool surface (`< 20` tools) while preserving host/MCP tools. |
| `gemma4` | `*gemma-4*`, `*gemma4*` | Lean built-in tool surface and clean sampling defaults (`temp=0.7, top_p=0.95, top_k=64`) for local Gemma 4 31B deployments. |

## Built-in Web Tools (`web_search` & `web_fetch`)

Stock `pi` doesn't ship with web search or URL fetching. `pi-model-packs` registers two lightweight, parallel-safe tools tailored for local model contexts:

- **`web_search(query, limit?)`** — Returns compact titles, URLs, and snippets. Automatically selects the first configured backend:
  1. `SEARXNG_URL` (self-hosted SearXNG JSON API)
  2. `EXA_API_KEY`
  3. `BRAVE_API_KEY`
  4. `TAVILY_API_KEY`
  5. DuckDuckGo HTML fallback
- **`web_fetch(url, maxChars?)`** — Fetches HTTP/HTTPS pages and strips HTML/CSS/JS boilerplate into compact readable text (capped at 12K chars by default).

## Usage

Once installed, packs activate automatically whenever you pick a matching model. You can also control them manually:

- **CLI flag:** `pi --pack qwen` / `pi --pack off` / `pi --pack auto`
- **Slash commands:**
  - `/pack` or `/pack status` — show active pack, mode, model, thinking level, and active tools
  - `/pack list` — list available packs and match globs
  - `/pack use <id>` — force a specific pack for the session
  - `/pack auto` — return to automatic model detection
  - `/pack off` — disable packs and restore baseline tools

## Adding a New Model Pack

1. Create `packs/<model>/pack.ts` exporting a `ModelPack` (see `packs/qwen/pack.ts`).
2. Add it to `BUILTIN_PACKS` in `src/registry.ts`.
3. Add a unit test in `test/packs.test.ts` and run `npm test`.

Because pack definitions under `packs/` have **zero runtime dependency on Pi**, the same pack objects can also be imported directly into `pi-durable` daemons or custom evaluation harnesses.

## License

MIT
