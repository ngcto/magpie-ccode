# CCode (`ccode.si`) — API, auth, and headers as the CLI speaks them

A specification a Magpie provider can be built from: how CCode's own client signs
in, what it sends, and what comes back. Derived from `@ccode-si/cli@1.12.2`
(`@ccode-si/cli-linux-x64`, Bun single-file executable, 115,652,064 bytes) by
carving and deobfuscating its bundle, and confirmed against live traffic from a
real account.

**Legend.** **[live]** captured on the wire from this build or reproduced from a
capture. **[code]** read out of the deobfuscated bundle — true of 1.12.2, not
independently confirmed against the server. **[docs]** from CCode's published
reference at <https://ccode.si/docs/api>. Where several agree, only the strongest
is cited.

Method and evidence: `docs/ccode/evidence/01-bundle-carve.md` (how the bundle was
carved and deobfuscated), `02`–`05` (static findings, with the exact code),
`06-live-capture.md` (the live transcript), raw artifacts in
`docs/ccode/evidence/captures/`, and the scripts used in
`docs/ccode/evidence/scripts/`.

---

## 0. The one non-obvious requirement

**CCode grants app-only access to any request whose `User-Agent` starts with
`Bun/`.** [live]

A Free-plan key is otherwise refused `403 plan_required` ("Free usage works in
the CCode app only") and `GET /v1/models` answers with an empty list. Send
`user-agent: Bun/1.4.2` with the same key and the full catalog and the chat
endpoint open up. The match is a case-sensitive prefix on `Bun/`: any version
(`Bun/9.9.9`) works, `Bun` alone does not, `bun/1.4.2` does not, and
`Mozilla/5.0 Bun/1.4.2` does not. The CLI passes because it *is* a Bun binary —
Bun's own fetch sets `user-agent: Bun/1.4.2`, which is the runtime version, not
the app's.

That is the entirety of the "spoof app identity" work for this provider: one
header, a constant string, nothing per-account, nothing signed. Bisection table
in `evidence/06-live-capture.md` §1.

---

## 1. Transport and endpoints

One origin: **`https://api.ccode.si`**. HTTP/1.1 from the CLI (server advertises
`alt-svc: h3`), `via: 1.1 Caddy` and `strict-transport-security` on every
response.

| # | Method | Path | Auth | Purpose | Source |
|---|---|---|---|---|---|
| 1 | `GET` | `/v1/models` | Bearer | The account's catalog **and** the key check | [live] [code] |
| 2 | `POST` | `/v1/chat/completions` | Bearer | Non-Claude models, OpenAI format, SSE | [live] [code] |
| 3 | `POST` | `/v1/messages` | Bearer | `claude-*` models, Anthropic Messages format, SSE | [live] [code] |
| 4 | `POST` | `/cli/ping` | none | Daily beacon with a proof-of-work stamp | [live] |
| 5 | `GET` | `/v1/key` | Bearer | Key id, plan, credits, rate limits | [live] |
| 6 | `GET` | `/v1/limits` | Bearer | Usage against the 5-hour / weekly / monthly dollar limits | [live] |
| 7 | `GET` | `/v1/usage` | Bearer | Per-day, per-model requests, tokens, cost | [live] |
| 8 | `GET` | `/v1/generation/{id}` | Bearer | One request's tokens, cost and latency | [live] |
| 9 | `GET` | `/v1/models/{id}` | Bearer | Route exists, returns `404 {"message":"Not found"}` | [live] |
| 10 | `POST` | `/v1/messages/count_tokens` | Bearer | Input token count for an Anthropic-format body | [docs] |

The CLI calls 1–4. Rows 5–8 are the allowance surface a provider needs and are
the endpoints the app itself never touches.

**URL construction** [code]: `baseUrl` is stored **with** `/v1`
(`https://api.ccode.si/v1`), and terminal segments are appended conditionally, so
both spellings work:

```js
chatUrl   = /\/v\d+$/.test(baseUrl)   ? baseUrl + "/chat/completions" : baseUrl + "/v1/chat/completions"
messagesUrl = baseUrl.endsWith("/v1") ? baseUrl + "/messages"         : baseUrl + "/v1/messages"
modelsUrl = baseUrl.replace(/\/+$/, "") + "/models"
```

**Versioning.** No API version header and no client-version header anywhere. The
only version-like value on the wire is `v` inside the beacon body, and the only
per-format version header is `anthropic-version: 2023-06-01`, required by CCode
on `/v1/messages`.

---

## 2. Sign-in

**A pasted API key. No OAuth, no loopback receiver, no device code, no PKCE,
no refresh token.** [live] [code]

1. The user creates a key at <https://ccode.si> → **API keys**
   (`keyUrl: "https://ccode.si"`, `keyLabel: "CCode Pro key"`). [code]
2. `ctrl+p` → *Connect provider* → *CCode Pro* shows a single field labelled
   `API key`; `enter` submits. [live]
3. The CLI validates it with `GET https://api.ccode.si/v1/models` and
   `authorization: Bearer <key>`. A `401`/`403` is reported inline as
   `key rejected: <vendor message>`. [live] [code]
4. On success the key is persisted and the catalog from that same call becomes
   the model list; the user then picks a model, which is what finally writes
   `settings.json`. [live]

No device or host identity is registered at sign-in. The only identifier the app
mints for itself is the beacon's install id (§8), which never appears on a model
request.

### 2.1 What lands on disk [live] [code]

```
$CCODE_HOME/settings.json      (~/.ccode/settings.json; directory 0700, file 0600)
$CCODE_HOME/credentials.json   (0600, written as <path>.<pid>.tmp then renamed)
```

`settings.json` after connecting:

```json
{ "providers": { "ccodepro": {
    "type": "openai-compat",
    "baseUrl": "https://api.ccode.si/v1",
    "mixedFormat": true,
    "models": [ { "id": "glm-5.3", "name": "GLM 5.3", "contextWindow": 1048576 }, "…" ]
} }, "model": "ccodepro/glm-5.3-flash" }
```

`replayReasoning` is dropped on write because CCode declares it as `"present"`
rather than `true`; only the boolean survives the round-trip. [code] [live]

`credentials.json`:

```json
{ "providers": { "ccodepro": { "apiKey": "<key>" } } }
```

The app strips `apiKey` out of settings before writing and merges it back on
load, so the secret lives in exactly one 0600 file. The agent is explicitly
denied reading or writing it.

### 2.2 Key precedence [code]

```
CCODE_CCCODEPRO_API_KEY          (environment, wins)
→ providers.ccodepro.apiKey      (credentials.json)
→ providers.ccodepro.apiKeyEnv   (an env var named in settings)
```

The pattern for any custom provider id is `CCODE_` + id upper-cased + `_API_KEY`.

**For Magpie:** sign-in is paste-only — one text field, validate with
`GET /v1/models` (send the `Bun/` user agent here too, or a Free key will
validate into an empty catalog), then store the key. Report
`x-magpie-sign-in: expired` when a later call answers `401 missing_api_key` /
`invalid_api_key`.

---

## 3. Headers

### 3.1 Per request class [live] [code]

`GET /v1/models` — the key check and the catalog:

```
authorization: Bearer <key>
user-agent: Bun/<anything>          ← required for a Free plan; harmless on paid
```

`POST /v1/chat/completions`:

```
content-type: application/json
accept: text/event-stream
authorization: Bearer <key>
user-agent: Bun/1.4.2
```

`POST /v1/messages` (Claude models):

```
content-type: application/json
accept: text/event-stream
anthropic-version: 2023-06-01
authorization: Bearer <key>
user-agent: Bun/1.4.2
```

For `ccodepro` the app always uses `authorization`, never `x-api-key`, even on
the Anthropic-format path. `x-api-key` is only for providers configured with
`authHeader: "x-api-key"` (the built-in `anthropic` provider). [code]

`POST /cli/ping`:

```
content-type: application/json
```

### 3.2 Table

| header | where | value format | required | derived / signed |
|---|---|---|---|---|
| `authorization` | every `/v1/*` | `Bearer <key>` | yes | no — the key verbatim |
| `user-agent` | every `/v1/*` (not the beacon) | starts with `Bun/` | yes for Free-plan access; no effect otherwise | no — a constant; the CLI's value is Bun's runtime default |
| `content-type` | POST bodies | `application/json` | yes on POST | no |
| `accept` | chat / messages | `text/event-stream` | recommended (the CLI always sends it) | no |
| `anthropic-version` | `/v1/messages` | `2023-06-01` | yes on that path | no |
| `x-api-key` | Anthropic-format, alternative auth | `<key>` | no for ccodepro | no |

Bun's transport adds `accept: */*`, `accept-encoding: gzip, deflate, br, zstd`,
`connection: keep-alive` — none of which the app sets, and none of which the
server appears to check.

**Nothing here is per-account, per-install, or signed.** There is no device id,
machine fingerprint, build signature or client-header scheme in the model path.
The single value the app derives is the beacon's `pow`, which is not sent on
model calls (§8).

---

## 4. Model catalog

### 4.1 Live (`GET /v1/models`) [live]

OpenAI-list shape with CCode's own additions:

```json
{"object":"list","data":[
  {"id":"glm-5.3","object":"model","created":1792271321,"owned_by":"gateway",
   "display_name":"GLM 5.3","description":null,
   "context_window":1048576,"max_output_tokens":943718,
   "pricing":{"unit":"credits per 1M tokens","input":1.4,"output":4.4,
              "reasoning":4.4,"cache_read":0.26,"cache_write":null,"long_context":null},
   "capabilities":{"reasoning":{"modes":["none","effort"],"efforts":["low","max"],"default":null}}}
]}
```

Field notes:

* **pricing is in the catalog** — USD per million tokens for `input`, `output`,
  `cache_read`, `cache_write`. The CLI's baked price table is only a cold-start
  fallback (and disagree on some rows: it has `deepseek-v4.1-flash` at 0.3/1.2
  where the live catalog says 0.15/0.6).
* **reasoning** is `capabilities.reasoning.efforts` (plus `modes`, where `none`
  is a real level). `null` means the model has no effort control.
* **vision is not advertised.** `capabilities` only ever carries `reasoning`, so
  image support has to be assumed from the vendor (CCode's docs say images work),
  not read from the catalog.
* **`-free` twins.** A Free key sees six models and six `…-free` duplicates of
  them; the `-free` names are the free allowance. Both spellings work from a
  `Bun/` client.
* a Free key without the `Bun/` user agent sees `"data": []` — an empty list, not
  an error.

A full Free-plan catalog is in `evidence/captures/06-catalog.json`; the 12
entries and their prices are tabulated in `evidence/06-live-capture.md` §2.

### 4.2 Offline fallback [code]

Before any catalog is fetched the TUI lists the 23 `knownModels` baked into
1.12.2 (`evidence/04-catalog.md` has the table). CCode's docs list 26 models, so
treat the baked list as a stale cold start only.

### 4.3 Which wire format a model speaks [code]

`ccodepro` is declared `mixedFormat: true`, and the rule is by name alone:

```js
format(modelId) = /(^|\/)claude-/i.test(modelId) ? "anthropic" : "openai-compat"
```

`claude-opus-5-5` → `POST /v1/messages`; `glm-5.3`, `gpt-6.2-sol`,
`deepseek-v4.1-flash` → `POST /v1/chat/completions`. [live] confirmed for both.

---

## 5. Request and stream formats

### 5.1 OpenAI-format body [live] [code]

The CLI's actual body for a headless turn:

```json
{
  "model": "glm-5.3-flash",
  "messages": [ {"role":"system","content":"…"}, {"role":"user","content":"…"} ],
  "tools": [ {"type":"function","function":{"name":"…","description":"…","parameters":{"…":"JSON Schema"}}} ],
  "stream": true,
  "stream_options": { "include_usage": true },
  "max_tokens": 1028818
}
```

Optional fields the app adds when they apply: `max_completion_tokens` (instead of
`max_tokens`, for models flagged `maxCompletionTokens`), `temperature`,
`reasoning_effort` (only when the user picked an effort), `prompt_cache_retention`
(`"24h"` / `"in_memory"`, only for providers that opt in — **not** sent for
`ccodepro`).

Message conventions: tool results are `{role:"tool", tool_call_id, content}`;
assistant thinking is replayed as `reasoning_content` only when the previous turn
had thinking; images are `{type:"image_url", image_url:{url:"data:<mime>;base64,…"}}`.

### 5.2 Anthropic-format body [live] [code]

```json
{ "model": "claude-haiku-4-5", "max_tokens": 16000, "system": [ … ], "messages": [ … ],
  "tools": [ {"name":"…","description":"…","input_schema":{…}} ], "stream": true }
```

Thinking, per model family: `claude-fable-*` and `claude-sonnet-5+`/`opus-5+` use
`{"type":"adaptive"}` plus `output_config:{effort}` ∈
`default|low|medium|high|xhigh|max`; older opus/sonnet and `haiku-4.5+` use
`{"type":"enabled","budget_tokens":min(budget, max_tokens-1024)}` (budget from
8192 up).

### 5.3 SSE [live]

```
data: {"choices":[{"delta":{"content":"","role":"assistant"},"finish_reason":null,"index":0}],
       "created":1795925798,"id":"chatcmpl-req_VSLz…","model":"glm-5.3-flash",
       "object":"chat.completion.chunk"}
data: {… "choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":"The"}}] …}
data: {… "choices":[{"index":0,"delta":{"role":"assistant","content":"hi"}}] …}
data: {… "choices":[{"index":0,"finish_reason":"stop","delta":{"role":"assistant","content":""}}],
       "usage":{"prompt_tokens":333,"completion_tokens":21,"total_tokens":354,
                "prompt_tokens_details":{"cached_tokens":320},
                "completion_tokens_details":{"reasoning_tokens":18},
                "cost":0.000023}}
data: [DONE]
```

* Thinking is `delta.reasoning_content`, and it precedes `delta.content`.
* The last chunk carries both `finish_reason` and `usage`, and **`usage.cost` is
  the request's cost in dollars** — CCode's documented behaviour, confirmed.
* Without `stream_options:{include_usage:true}` there is no usage chunk at all.
* Non-streaming (`"stream": false`) returns `object:"chat.completion"` with
  `choices[0].message` and the same `usage`.

Token fields: `prompt_tokens` (net of cache), `prompt_tokens_details.cached_tokens`,
`completion_tokens`, `completion_tokens_details.reasoning_tokens`; on the
Anthropic path `input_tokens`, `cache_read_input_tokens`, `output_tokens`,
`cache_creation_input_tokens`.

### 5.4 Response headers on every model call [live]

```
x-request-id: req_VSLz7q3x4HTo161zPyGounFp
x-ratelimit-limit-requests: 30
x-ratelimit-remaining-requests: 29
x-ratelimit-reset-requests: 60s
x-ccode-limit-5h-remaining: 1.999978
x-ccode-limit-5h-reset: 2026-11-29T09:16:38.014Z
x-ccode-limit-weekly-remaining: 4.999978
x-ccode-limit-weekly-reset: 2026-12-06T04:16:38.014Z
x-ccode-limit-monthly-remaining: 9.999978
x-ccode-limit-monthly-reset: 2026-12-29T04:16:38.014Z
```

`x-request-id` equals the stream id's `req_…` part (the `chatcmpl-` prefix is
stripped). Limits are **dollars remaining**, with full ISO-8601 reset instants —
cheaper than a second round-trip to `/v1/limits`, and enough to keep Smart
routing fresh after every turn. `x-credits-remaining` is documented but did not
appear on a Free plan (which has no purchased credits).

---

## 6. Allowance and quota

Sold in dollars, not requests. [docs] [live]

| plan | price / 30 days | 5-hour | weekly | monthly | requests/min | concurrent |
|---|---|---|---|---|---|---|
| Free | $0 (launch offer) | $2 | $5 | $10 | 30 | 4 |
| Starter | $1 | $1 | $2.5 | $5 | per key | 8 |
| Pro | $10 | $14 | $35 | $70 | per key | 8 |

Free-plan windows above are measured (`evidence/captures/06-limits.json`,
`06-key.json`); Starter/Pro are from the docs. Up to **$35/month** may go to
Claude models. When a plan's limits are spent, purchased usage credits take over
at **2×** price on Claude and GPT, capped at **$50/week**, with no 5-hour limit.

### 6.1 Where the numbers are

* `GET /v1/key` — `{id, prefix, plan, credits:{limit,used,remaining},
  topup_credits:{remaining}, rate_limits:{requests_per_minute,
  tokens_per_minute, concurrent_requests}, expires_at}` [live]
* `GET /v1/limits` — `{plan, windows:{five_hour,weekly,monthly:{used,limit,
  remaining,percent,resets_at}}, models:{}, limited, tiers:{…}}` [live]
* per-response headers (§5.4), which are the cheapest source mid-conversation.
* `GET /v1/usage?from=&to=` — daily per-model totals incl. `cost` [live]
* `GET /v1/generation/{req_…}` — one request: tokens, `cost`, `latency_ms`,
  `time_to_first_token_ms` [live]

### 6.2 Shape Smart (quota-first) routing wants

Same window shape the DeepAI sibling uses, in dollars, three windows:

```jsonc
{
  "plan": "Pro",
  "windows": [
    { "name": "5-hour", "amount": 3.10, "limit": 14, "unit": "USD", "span": 18000,  "resetsAt": "…" },
    { "name": "Week",   "amount": 9.80, "limit": 35, "unit": "USD", "span": 604800, "resetsAt": "…" },
    { "name": "Month",  "amount": 41.0, "limit": 70, "unit": "USD", "span": 2592000,"resetsAt": "…" }
  ],
  "credits": { "remaining": 0, "unit": "USD" }
}
```

`amount` is `limit - remaining`. Rank on the window with the highest
`amount / limit` — the 5-hour window binds first in practice — and treat the
account as exhausted only when every window is full **and** `credits.remaining`
is 0, because paid credits keep serving at 2×.

---

## 7. Limits and concurrency

* **Concurrency: 4 concurrent requests on Free, 8 on Starter/Pro** — measured on
  Free (`x-ccode-limit` aside, `/v1/key` says `concurrent_requests: 4`; six
  parallel streams gave two `429 concurrency_limit_exceeded`, "Too many
  concurrent requests (limit 4).") [live]
* Requests/minute per key: 30 on Free, reported in `x-ratelimit-*` and `/v1/key`.
  `GET` requests share 120/min, four at a time. [docs] [live]
* Bodies over **20 MB** → `413`; over-context input → `400 context_length_exceeded`;
  server-side tools, remote MCP servers and code-execution containers →
  `400 unsupported_feature`; `n`, `best_of`, `service_tier`, `prediction`,
  `modalities`, `audio`, `web_search_options` are ignored. [docs]
* `reasoning_effort` is not validated for models without reasoning modes — an
  unknown value returned `200` and was ignored. Keep to
  `capabilities.reasoning.efforts`. [live]

### 7.1 Reusing headers or ids across accounts

Nothing in the model path identifies an install, so there is nothing to collide.
The `Bun/` user agent is a constant the server accepts identically for every
account, and the credential is the only account-specific value. The one
install-scoped value the app has, the beacon install id, is random per install by
design and unused on model calls. **A provider may share the `Bun/` header across
accounts; it must not share a beacon install id.**

---

## 8. The beacon: `POST /cli/ping`

Not needed for model traffic, but it is the app's only self-identifier.
(`evidence/03-beacon-and-pow.md` has the code and the verification.)

```
POST https://api.ccode.si/cli/ping
content-type: application/json

{"id":"<64 hex>","os":"linux","v":"1.12.2","sessions":0,"t":1795925606,"pow":"11vt"}

HTTP/1.1 204
```

* once a day at startup: state is `~/.ccode/check-in.json`
  `{"id":"<32 random bytes hex>","day":"YYYY-MM-DD"}` [live] [code]
* `id` is minted per install and **not** derived from hardware or account (two
  fresh homes on one machine gave unrelated ids). [live]
* `os` = `process.platform`, `v` = CLI version, `sessions` = session files with
  mtime inside 7 days, `t` = unix **seconds**
* `pow` = the smallest base-36 counter `n` for which
  `sha256("ccode-ping:" + id + ":" + t + ":" + sessions + ":" + n)` starts
  `00 00` with a third byte below `0x40`; ≈262k hashes, ~0.2 s. Reproduced
  exactly against three captures. [live]
* 5 s deadline, 60 s in-flight lock; `204` or `400/403/413/415` closes the day;
  `CCODE_NO_TELEMETRY`, `DO_NOT_TRACK`, or `privacy.checkIn: false` in settings
  disable it. Calls happen at start and every 10 minutes, but the day key means
  at most one post per local day.

### What the beacon does — and does not do

Measured, not inferred (`evidence/03-beacon-and-pow.md` §4 and
`captures/07-ping-validation-matrix.txt`):

* **It grants nothing.** `GET /v1/key` and `GET /v1/limits` read before and two
  seconds after a successful `204` were byte-identical: no credits, no window, no
  reset time, no "streak" field moved. There is no credit-shaped field in the
  request either, and no credential is attached, so it cannot credit a specific
  account even if it wanted to.
* **Nothing depends on it.** A prepared home with no `check-in.json` and
  `CCODE_NO_TELEMETRY=1` ran a normal turn; only that turn's cost moved. Access
  is unaffected by whether a ping was ever sent.
* **The server does validate it.** `id` must be 64 lowercase hex, `sessions`
  0–1000, `t` within about an hour of now, `pow` 1–32 alphanumerics that meets the
  difficulty; `v` and `os` are accepted unchecked; repeated identical pings are
  accepted (not single-use); a burst earns `429 Too many pings`.
* **The client ignores the answer.** The caller is
  `if (D()) xce({version})["catch"](() => {})` on a 10-minute interval — return
  value discarded, nothing from the response stored. The only thing persisted is
  `day` and a transient `claimedUntil` in `check-in.json`.

**Read: install-level telemetry behind proof-of-work, not an entitlement.** The
PoW plus the id/time/sessions shape is an anti-automation fence around an
anonymous install census (how many installs, which OS, which version, how many
sessions in the last week). It influences nothing a provider needs: no quota, no
tier, no access. Optional for Magpie; if implemented, mint a fresh 256-bit
install id per account and keep it under one a day, or the server will answer
`429 Too many pings`.

---

## 9. Refusals and classification

```json
{"error":{"message":"Missing API key.","type":"authentication_error","code":"missing_api_key"}}
{"error":{"message":"Invalid or expired API key.","type":"authentication_error","code":"invalid_api_key"}}
{"error":{"message":"Free usage works in the CCode app only. To use the API from other tools you need a paid plan: https://app.ccode.si/plans","type":"permission_error","code":"plan_required"}}
{"error":{"message":"Too many concurrent requests (limit 4).","type":"rate_limit_error","code":"concurrency_limit_exceeded"}}
```

Anthropic-format refusals use `{"type":"error","error":{"type":"…","message":"…"}}`
with no `code`:

```json
{"type":"error","error":{"type":"permission_error","message":"The model `claude-haiku-4-5` is not available on your plan."}}
```

| status | code / type | meaning for Magpie |
|---|---|---|
| 401 | `missing_api_key`, `invalid_api_key` | credential gone → `x-magpie-sign-in: expired` |
| 402 | `insufficient_credits` | out of money, key fine → `kept` |
| 403 | `plan_required` | plan can't be used from another tool → `kept` (not a sign-in failure) |
| 403 | `permission_error` (no code) | model not on this plan → `kept` |
| 404 | `model_not_found`, `invalid_request_error` "Not found" | bad model / unimplemented route → `kept` |
| 400 | `reasoning_not_supported`, `context_length_exceeded`, `unsupported_feature`, `invalid_image` | request's fault → `kept` |
| 429 | `rate_limit_exceeded`, `concurrency_limit_exceeded`, `usage_limit_reached` | back off, honour `retry-after` → `kept` |
| 429 | `auth_rate_limited` | too many bad keys from this IP → do not retry |
| 502 | `api_error` "The model's API is down right now." | upstream failure → retryable, `kept` |
| 500–504, 529 | — | vendor's; `retry-after` on 503/529 → `kept` |

The app's own mapping agrees: 401/403 → `auth` ("key rejected"), 402 or credit
wording → `insufficient_credits` ("out of credits", plus `Topup
https://ccode.si/usage-credits` for `ccodepro/` specs), 429 → `rate_limit`,
≥500 → `overloaded`, 400/413/422 → `invalid_request`.

---

## 10. What the Magpie provider must do

1. **Sign-in** — paste only. Validate with `GET /v1/models` (with the `Bun/` user
   agent) before saving; store the key as the account credential.
2. **Headers** — `authorization: Bearer <key>`, `content-type: application/json`,
   `accept: text/event-stream`, `anthropic-version: 2023-06-01` on
   `/v1/messages`, and **`user-agent: Bun/1.4.2`** on every `/v1/*` request.
   Nothing to mint per account.
3. **Transport** — `/v1/chat/completions` for non-Claude ids, `/v1/messages` for
   `claude-*`; bodies per §5; send `stream_options:{include_usage:true}` so the
   final chunk carries `usage.cost`.
4. **Catalog** — `GET /v1/models`; map `id`, `display_name`, `context_window`,
   `max_output_tokens`, `pricing.{input,output,cache_read,cache_write}`, and
   `capabilities.reasoning.efforts`. Fall back to the baked table only cold.
5. **Allowance** — `GET /v1/key` for plan/credits/concurrency and
   `GET /v1/limits` (or the `x-ccode-limit-*` headers after every response) into
   the three-window USD shape of §6.2, which is what Smart ranks on.
6. **Concurrency** — cap in-flight requests per account at
   `rate_limits.concurrent_requests` (4 Free, 8 paid), and treat
   `concurrency_limit_exceeded` as back-pressure.
7. **Beacon** — optional; if built, mint a fresh 256-bit install id per account
   and compute `pow` as in §8.

---

## 11. Still open

1. **Paid-plan catalog.** A Free plan sees 12 models with no Claude/GPT. Whether
   a Pro catalog adds `-free` twins, Claude entries, or different pricing is
   unverified — the plugin should treat the catalog as authoritative and not
   hard-code a union.
2. **`x-credits-remaining`** never appeared (Free has no purchased credits); its
   presence on a paid key with credits is [docs] only.
3. **Anthropic-format SSE framing.** Claude models were refused on this plan, so
   whether `/v1/messages` frames events with `event:` lines in addition to
   `data:` was not observed. Budget for both when parsing.
4. **Vision.** Not advertised in `capabilities`; CCode's docs say images work.
   The safe default is to allow image parts and let a refusal disable them.
5. **`POST /v1/messages/count_tokens`** — documented, not exercised.
6. **Free-plan longevity.** The `Bun/` gate is the free allowance's door; CCode
   could tighten or drop it. Treat `403 plan_required` as a normal refusal and
   never as a broken sign-in.
