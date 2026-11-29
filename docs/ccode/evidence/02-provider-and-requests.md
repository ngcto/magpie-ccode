# Evidence 02 — how the CLI registers CCode and builds its requests

All snippets below are copied from the deobfuscated bundle
(`node evidence/scripts/deob2.cjs /tmp/ccode-bundle.js /tmp/ccode-deob.js`); the
original text is a single minified line, formatted here for reading only.

## The provider record

```js
b_t = {
  id: "ccodepro",
  label: "CCode Pro",
  description: "Claude, GPT, GLM and DeepSeek models behind one CCode Pro key.",
  type: "openai-compat",
  baseUrl: "https://api.ccode.si/v1",
  keyLabel: "CCode Pro key",
  keyUrl: "https://ccode.si",
  mixedFormat: true,
  replayReasoning: "present",
  knownModels: [ /* 26 static entries, see evidence 04 */ ]
}
```

`knownModels` is the offline list shown when no catalog has ever been fetched;
the live list comes from `GET /v1/models` (evidence 04).

## Which wire format a model uses

```js
function Xj(config, providerId, modelId) {
  if (config?.mixedFormat ?? builtin(providerId)?.mixedFormat)
    return /(^|\/)claude-/i.test(modelId) ? "anthropic" : "openai-compat"
  return config?.type ?? null
}
```

So under `ccodepro`, every `claude-*` model speaks the **Anthropic Messages**
format and everything else speaks **OpenAI chat completions**, against the same
bearer key.

## URLs

```js
// OpenAI format
function nyt(baseUrl) {
  const n = baseUrl.replace(/\/+$/, "")
  return /\/v\d+$/.test(n) ? n + "/chat/completions" : n + "/v1/chat/completions"
}
// -> https://api.ccode.si/v1/chat/completions

// Anthropic format
function K_t(baseUrl) {
  const n = baseUrl.replace(/\/+$/, "")
  return n.endsWith("/v1") ? n + "/messages" : n + "/v1/messages"
}
// -> https://api.ccode.si/v1/messages
```

## Headers, OpenAI format

```js
stream(e) {
  const model = e.model.includes("/") ? e.model.slice(e.model.indexOf("/") + 1) : e.model
  const headers = { "content-type": "application/json", accept: "text/event-stream" }
  if (this.#t.token || this.#t.apiKey) headers["authorization"] = "Bearer " + (this.#t.token ?? this.#t.apiKey)
  ...
}
```

## Body, OpenAI format

```js
function iyt(req, model, opts) {
  ...
  const maxField = opts.maxCompletionTokens ? "max_completion_tokens" : "max_tokens"
  return {
    model,
    messages: [...],                                   // system first, tool messages inline
    tools: req.tools.map(c => ({ type: "function", function: { name: c.name, description: c.description, parameters: c.input_schema } })),
    stream: true,
    stream_options: { include_usage: true },
    [maxField]: req.maxTokens,
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    ...(req.thinking ? { reasoning_effort: req.thinking } : {})
  }
}
```

Two further body fields are added by the caller, not by `iyt`:

```js
if (this.#r) delete o["stream_options"]                  // provider opts out of usage chunks
const s = this.#m(model, req.cache)                      // cache mode -> retention
if (s) o["prompt_cache_retention"] = s                    // "24h" (openai) or "in_memory" (short)
```

Tool results are sent as `{role:"tool", tool_call_id, content}`; assistant
thinking is replayed as `reasoning_content` (this is what `replayReasoning:
"present"` means — replay it only when the previous turn actually had thinking).

## Headers, Anthropic format

```js
stream(e) {
  const headers = { "content-type": "application/json", accept: "text/event-stream", "anthropic-version": z_t }
  // z_t === "2023-06-01"
  if (this.#t.token) headers["authorization"] = "Bearer " + this.#t.token
  else if (this.#t.apiKey) headers["x-api-key"] = this.#t.apiKey
  ...
}
```

## Body, Anthropic format

```js
function Z_t(req, model, opts) {
  const body = {
    model,
    max_tokens: req.maxTokens,
    system: splitSystem(req.system, cacheTtl),
    messages: [...],
    tools: req.tools.map(c => ({ name: c.name, description: c.description, input_schema: c.input_schema })),
    stream: true,
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    ...(opts.userId ? { metadata: { user_id: opts.userId } } : {})
  }
  const fam = claudeFamily(model)                      // {mode:"adaptive"|"budget", levels:[...]}
  if (fam?.mode === "adaptive") {
    if (req.light) body.output_config = { effort: "low" }
    else {
      body.thinking = { type: "adaptive" }
      if (req.thinking && fam.levels.includes(req.thinking) && req.thinking !== "default") body.output_config = { effort: req.thinking }
    }
  } else if (req.thinking && !req.light) {
    const budget = BUDGET[req.thinking] ?? 8192
    body.thinking = { type: "enabled", budget_tokens: Math.min(budget, req.maxTokens - 1024) }
  }
  return body
}
```

`claudeFamily` derives the thinking mode from the model name: `fable` and
`claude-5+`/`4.6+` sonnets are `adaptive`; `opus 4.x` and `sonnet 3.7–4.5` and
`haiku 4.5+` are `budget` with levels `default, low, medium, high, xhigh, max`.

## Key validation ("Connect CCode Pro")

```js
async function jce(provider, key, fetchImpl = fetch) {
  const url = provider.type === "anthropic"
    ? provider.baseUrl.replace(/\/+$/, "") + "/v1/models"
    : provider.baseUrl.replace(/\/+$/, "") + "/models"        // https://api.ccode.si/v1/models
  const res = await fetchImpl(url, {
    headers: provider.id === "anthropic" ? { "x-api-key": key }
                                         : { authorization: "Bearer " + key }   // ccodepro takes this
  })
  if (!res.ok) {
    const why = await res.json().then(vendorMessage).catch(() => null)
    return { ok: false, ids: [], listed: [], error: why ?? `HTTP ${res.status} from ${url}`,
             authRejected: res.status === 401 || res.status === 403 }
  }
  const body = await res.json()
  const models = parseCatalog(body.data, provider.modelIdPrefix)
  if (provider.type !== "anthropic") await enrichLimits(models, provider.baseUrl, key, fetchImpl)
  return { ok: true, ids: models.map(m => m.id), listed: models }
}
```

The invalid-key answer, captured live:

```json
HTTP/1.1 401
{"error":{"message":"Invalid or expired API key.","type":"authentication_error","code":"invalid_api_key"}}
```

The TUI shows `key rejected: Invalid or expired API key.` (the `authentication_error`
→ `auth` → "key rejected" mapping, evidence 05).

## Where the key is read from

```js
function Jx(providerId, settings) {
  // openai-compat providers
  const u = env("CCODE_" + providerId.toUpperCase() + "_API_KEY", providerId === "openai" ? "OPENAI_API_KEY" : "")
  ...
}
```

So `CCODE_CCCODEPRO_API_KEY` overrides the stored key; the stored key is what the
"Connect CCode Pro" screen writes.

## Credentials on disk

```js
function ra() { return process.env.CCODE_HOME ?? join(homedir(), ".ccode") }
function lg() { return join(ra(), "settings.json") }
function bD() { return join(ra(), "credentials.json") }

function Rx(path, text) {                       // atomic write, 0600
  const dir = dirname(path); mkdirSync(dir, { recursive: true, mode: 0o700 })
  try { chmodSync(dir, 0o700) } catch {}
  const tmp = path + "." + process.pid + ".tmp"
  writeFileSync(tmp, text, { mode: 0o600 }); chmodSync(tmp, 0o600); renameSync(tmp, path)
}

// settings.json keeps the provider shape, credentials.json keeps only keys:
function Rse(settings) {           // strip apiKey out before writing settings.json
  const keys = {}
  for (const [id, p] of Object.entries(settings.providers ?? {})) {
    if (typeof p?.apiKey !== "string") continue
    if (p.apiKey !== "") keys[id] = p.apiKey
    delete p.apiKey
    if (Object.keys(p).length === 0) delete settings.providers[id]
  }
  return keys
}
function oBe(settings, keys) {     // merge keys back on load
  const providers = { ...settings.providers }
  for (const [id, apiKey] of Object.entries(keys)) providers[id] = { ...(providers[id] ?? {}), apiKey }
  return { ...settings, providers }
}
```

So after a successful connect, `~/.ccode/settings.json` holds
`providers.ccodepro = {type:"openai-compat", baseUrl:"https://api.ccode.si/v1",
mixedFormat:true, replayReasoning:true, models:[…]}` and
`~/.ccode/credentials.json` holds `{"providers":{"ccodepro":{"apiKey":"…"}}}`,
written atomically at mode 0600 in a 0700 directory.
