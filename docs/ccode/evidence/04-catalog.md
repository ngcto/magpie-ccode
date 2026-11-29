# Evidence 04 — model catalog: live parse rules and the offline list

## Live catalog: `GET https://api.ccode.si/v1/models`

Validation and catalog are the same call (`jce`, evidence 02). The parse is
OpenAI-list shaped and deliberately tolerant of several field names:

```js
function parseCatalog(data, idPrefix) {
  const out = []
  for (const m of Array.isArray(data) ? data : []) {
    if (!m || typeof m.id !== "string" || m.id === "") continue
    const name = m.display_name ?? m.name
    out.push({
      id: idPrefix && m.id.startsWith(idPrefix) ? m.id.slice(idPrefix.length) : m.id,
      ...(typeof name === "string" && name !== "" ? { name } : {}),
      contextWindow: contextLength(m) ?? undefined,
      maxOutput: maxOutputTokens(m),
      thinkingLevels: thinkingLevelsOf(m)
    })
  }
  return out
}

const CONTEXT_KEYS = ["loaded_context_length", "max_model_len", "context_length", "context_window",
                      "max_context_length", "max_input_tokens", "n_ctx", "num_ctx"]
// first number >= 1024 wins; also any key ending ".context_length"; then one level of nesting
const OUTPUT_KEYS = ["max_output_tokens", "max_completion_tokens", "max_tokens"]

function thinkingLevelsOf(m) {                 // from capabilities.reasoning
  const r = m.capabilities?.reasoning
  if (!r || typeof r !== "object") return undefined
  const modes = Array.isArray(r.modes) ? r.modes.filter(s => typeof s === "string" && s) : []
  const efforts = Array.isArray(r.efforts) ? r.efforts.filter(s => s !== "none" && s !== "default") : []
  const levels = [...(modes.includes("none") ? ["none"] : []), ...efforts]
  return levels.length ? ["default", ...new Set(levels)] : []
}
```

Only for providers whose catalog lacks limits does the CLI enrich from a
vendor-specific second call; the only enrichment implemented is Google AI
Studio (`/models?pageSize=1000`, `inputTokenLimit`/`outputTokenLimit`). CCode
needs none — its `/v1/models` carries what the app uses.

## How the live list is merged with the offline list

```js
function mergeCatalog(provider, live, custom) {
  const liveById = new Map(live.map(m => [m.id, m]))
  const knownById = new Map(provider.knownModels.map(m => [m.id, m]))
  return custom.map(m => applyLive(liveById.get(m.id) ?? knownById.get(m.id) ?? { id: m.id, ... }, m, knownById.get(m.id)))
}
// a limit the vendor reported ("limitsFrom: provider") wins over the offline one
```

When nothing has been fetched yet, the TUI lists `provider.knownModels`
verbatim (`if (provider.builtin || live.length === 0) return provider.knownModels`).

## The offline list shipped in 1.12.2 (`knownModels`)

Prices are USD per million tokens, as the app prints them.

| id | name | context | max out | pricing in/out/cacheRead/cacheWrite |
|---|---|---|---|---|
| claude-opus-5-5 | Claude Opus 5.5 | 1,000,000 | 128,000 | 4 / 20 / 0.2 / 5 |
| claude-sonnet-5-5 | Claude Sonnet 5.5 | 1,000,000 | 128,000 | 2 / 10 / 0.2 / 2.5 |
| claude-fable-5-1 | Claude Fable 5.1 | 1,000,000 | 128,000 | 10 / 50 / 0.25 / 12.5 |
| claude-opus-5 | Claude Opus 5 | 1,000,000 | 128,000 | 5 / 25 / 0.5 / 6.25 |
| claude-sonnet-5 | Claude Sonnet 5 | 1,000,000 | 128,000 | 2 / 10 / 0.2 / 2.5 |
| claude-haiku-4-5 | Claude Haiku 4.5 | 200,000 | 64,000 | 1 / 5 / 0.1 / 1.25 |
| gpt-6.1-sol | GPT-6.1 Sol | 1,050,000 | 128,000 | 2 / 10 / 0.1 / 2.5 |
| gpt-6-sol | GPT-6 Sol | 1,050,000 | 128,000 | 2 / 10 / 0.2 / 2.5 |
| gpt-6-luna | GPT-6 Luna | 1,050,000 | 128,000 | 0.1 / 0.5 / 0.01 / 0.125 |
| gpt-6-astra | GPT-6 Astra | 1,050,000 | 128,000 | 10 / 50 / 1 / 12.5 |
| gpt-5.6-sol | GPT-5.6 Sol | 1,050,000 | 128,000 | 4 / 20 / 0.4 / 5 |
| gpt-5.6-luna | GPT-5.6 Luna | 1,050,000 | 128,000 | 0.2 / 1.2 / 0.02 / 0.25 |
| gpt-5.6-terra | GPT-5.6 Terra | 1,050,000 | 128,000 | 2 / 12 / 0.2 / 2.5 |
| gpt-5.5 | GPT-5.5 | 1,050,000 | 128,000 | 5 / 30 / 0.5 / — |
| gpt-5.4 | GPT-5.4 | 1,050,000 | 128,000 | 2.5 / 15 / 0.25 / — |
| gpt-5.4-mini | GPT-5.4 mini | 400,000 | 128,000 | 0.75 / 4.5 / 0.075 / — |
| gpt-5.4-nano | GPT-5.4 nano | 400,000 | 128,000 | 0.2 / 1.25 / 0.02 / — |
| glm-5.3 | GLM 5.3 | 1,048,576 | 1,048,576 (clamped) | 1.4 / 4.4 / 0.26 / — |
| glm-5.2 | GLM 5.2 | 1,048,576 | 1,048,576 (clamped) | 1.4 / 4.4 / 0.26 / — |
| glm-5.3-flash | GLM 5.3 Flash | 1,048,576 | 1,048,576 (clamped) | 0.15 / 0.5 / 0.03 / — |
| deepseek-v4.1-flash | DeepSeek V4.1 Flash | 1,048,576 | 1,048,576 (clamped) | 0.3 / 1.2 / 0.006 / — |
| deepseek-v4-pro | DeepSeek V4 Pro | 1,048,576 | 1,048,576 (clamped) | 1.32 / 3.96 / 0.044 / — |
| deepseek-v4-flash | DeepSeek V4 Flash | 1,048,576 | 1,048,576 (clamped) | 0.3 / 1.2 / 0.006 / — |

`maxOutput: PB` is the constant `1_048_576`, and the CLI clamps any `maxOutput`
above its own ceiling `c9e`, so those rows are effectively "as much as the
window allows".

Model factories in the bundle (`C0`, and inline literals) also set:

```js
{ maxCompletionTokens: true, capabilities: { vision: true, thinking: true },
  thinkingLevels: ["default","none","low","medium","high","xhigh","max"] }   // h_t
```

so the GPT-6.x and GPT-5.6 families advertise reasoning levels
`default|none|low|medium|high|xhigh|max` (the `G2e` set is
`["default","low","medium","high","xhigh"]`).

## What the app does *not* call

There is no request to `/v1/key`, `/v1/limits`, `/v1/usage` or
`/v1/generation/{id}` anywhere in the bundle, and no response header
(`x-ratelimit-*`, `x-ccode-limit-5h-*`, `x-credits-remaining`) is read back. The
app's own cost figure is computed locally from the token counts in the stream
against the prices above:

```js
function costOf(model, usage) {
  if (!model.pricing) return 0
  const perM = (n) => n / 1e6
  return perM(usage.input_tokens) * model.pricing.input
       + perM(usage.output_tokens) * model.pricing.output
       + perM(usage.cache_read_tokens) * (model.pricing.cacheRead ?? 0)
       + perM(usage.cache_write_tokens) * (model.pricing.cacheWrite ?? 0)
}
```

Allowance/quota therefore comes from the documented endpoints, not from the
app's traffic — see the main document's allowance section.
