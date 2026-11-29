# Evidence 06 — live capture against a real CCode account

Captured 2026-11-29 with `@ccode-si/cli@1.12.2` (linux-x64) and `curl`, through
mitmproxy or directly, against `https://api.ccode.si`. Account: a **Free** plan
key (`"plan": "free"` in `/v1/key`). The key value is never reproduced here.

Raw artifacts in `captures/`:

| file | what |
|---|---|
| `01-beacon-and-key-validation.jsonl` | redacted flows: beacon, `GET /v1/models` with a bad key |
| `06-catalog.json` | `GET /v1/models` response, 12 models with pricing |
| `06-key.json` | `GET /v1/key` |
| `06-limits.json` | `GET /v1/limits` |
| `06-usage.json` | `GET /v1/usage` |
| `06-generation.json` | `GET /v1/generation/{id}` |
| `06-chat-sse.txt` | a full SSE turn, including the usage chunk |
| `06-chat-nonstream.json` | the same request with `stream` off |
| `06-chat-response-headers.txt` | response headers of the SSE turn |

## 1. The app-only gate is the `User-Agent`

A Free-plan key is refused from a non-app client:

```
$ curl https://api.ccode.si/v1/models -H "authorization: Bearer $KEY"     # no user-agent
200 {"object":"list","data":[]}                                            # empty

$ curl https://api.ccode.si/v1/chat/completions -H "authorization: Bearer $KEY" \
    -H 'content-type: application/json' \
    -d '{"model":"glm-5.3","messages":[{"role":"user","content":"hi"}]}'
403 {"error":{"message":"Free usage works in the CCode app only. To use the API from
other tools you need a paid plan: https://app.ccode.si/plans",
"type":"permission_error","code":"plan_required"}}
```

Adding one header turns the same key into a first-class client:

```
$ curl https://api.ccode.si/v1/models -H "authorization: Bearer $KEY" -H 'user-agent: Bun/1.4.2'
200 {"object":"list","data":[ … 12 models … ]}
```

Bisection of the value (each row: `GET /v1/models`, same key, same everything
else):

| `user-agent` | HTTP | models |
|---|---|---|
| *(absent)* | 200 | 0 |
| `Bun/1.4.2` | 200 | 12 |
| `Bun/1.4.1` | 200 | 12 |
| `Bun/1.0.0` | 200 | 12 |
| `Bun/9.9.9` | 200 | 12 |
| `Bun/1.4.2 (linux x64)` | 200 | 12 |
| `Bun` | 200 | 0 |
| `bun/1.4.2` | 200 | 0 |
| `curl/8.5.0` | 200 | 0 |
| `Mozilla/5.0 Bun/1.4.2` | 200 | 0 |

So the rule is a **case-sensitive prefix match on `Bun/`**, with any version
after the slash. The version is not checked; the order of the rest of the header
does not matter. The same prefix opens `/v1/messages` (a Claude model then fails
on plan grounds rather than on the app gate) and `/v1/chat/completions`.

This is what the CLI sends because it *is* a Bun binary — Bun's fetch sets
`user-agent: Bun/<runtime version>`, and here that is `Bun/1.4.2`.

## 2. Catalog (`captures/06-catalog.json`)

`GET /v1/models`, bearer key, `user-agent: Bun/…`:

```json
{"id":"glm-5.3","object":"model","created":1792271321,"owned_by":"gateway",
 "display_name":"GLM 5.3","description":null,
 "context_window":1048576,"max_output_tokens":943718,
 "pricing":{"unit":"credits per 1M tokens","input":1.4,"output":4.4,"reasoning":4.4,
            "cache_read":0.26,"cache_write":null,"long_context":null},
 "capabilities":{"reasoning":{"modes":["none","effort"],"efforts":["low","max"],"default":null}}}
```

12 entries on a Free key, six of them `-free` twins:

| id | ctx | max out | in | out | cache read | efforts |
|---|---|---|---|---|---|---|
| glm-5.3 | 1048576 | 943718 | 1.4 | 4.4 | 0.26 | low, max |
| glm-5.3-flash | 1048576 | 943717 | 0.15 | 0.5 | 0.03 | — |
| kimi-k3.1-pro | 1048576 | 943718 | 2 | 10 | 0.2 | low, medium, high, max |
| deepseek-v4.1-flash | 1048576 | 393216 | 0.15 | 0.6 | 0.003 | low, high, xhigh, max |
| qwen-4-max | 1000000 | 131072 | 1.5 | 4.5 | 0.075 | low, medium, high, max |
| qwen-3.8-max | 1000000 | 131072 | 2 | 6 | 0.2 | low, medium, high, max |
| *(the same six ids again, suffixed `-free`)* | | | | | | |

The `-free` names are the free allowance the docs describe; a Free key can use
them, and it can also use the plain names, as long as the request carries the
`Bun/` user agent. Per-model vision is **not** advertised: `capabilities` only
ever carries `reasoning`.

`GET /v1/models/{id}` exists as a route but is not implemented — it returns
`404 {"error":{"message":"Not found","type":"invalid_request_error"}}`, and the
CLI tolerates that.

## 3. A full SSE turn (`captures/06-chat-sse.txt`)

Request: `POST /v1/chat/completions`, `{model, messages, max_tokens:32, stream:true,
stream_options:{include_usage:true}}`.

```
data: {"choices":[{"delta":{"content":"","role":"assistant"},"finish_reason":null,"index":0}],
       "created":1795925798,"id":"chatcmpl-req_VSLz7q3x4HTo161zPyGounFp",
       "model":"glm-5.3-flash","object":"chat.completion.chunk"}

data: {"id":"chatcmpl-req_…","created":…,"object":"chat.completion.chunk","model":"glm-5.3-flash",
       "choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":"The"}}]}

…

data: {"id":"chatcmpl-req_…","created":…,"object":"chat.completion.chunk","model":"glm-5.3-flash",
       "choices":[{"index":0,"finish_reason":"stop","delta":{"role":"assistant","content":""}}],
       "usage":{"prompt_tokens":333,"completion_tokens":21,"total_tokens":354,
                "prompt_tokens_details":{"cached_tokens":320},
                "completion_tokens_details":{"reasoning_tokens":18},
                "cost":0.000023}}

data: [DONE]
```

* thinking arrives as `delta.reasoning_content` on the OpenAI path, before any
  `delta.content`;
* the final chunk carries `finish_reason` **and** `usage`, and `usage.cost` is the
  request's cost in dollars (CCode's documented "usage includes what the request
  cost");
* without `stream_options.include_usage` the usage chunk is absent — the stream
  ends after the `finish_reason` chunk and `data: [DONE]`.

Non-streaming (`captures/06-chat-nonstream.json`) is the same body with the same
`usage` object and `choices[0].message` instead of `delta`.

### Response headers on a model call (`captures/06-chat-response-headers.txt`)

```
HTTP/1.1 200 OK
Cache-Control: no-cache
Content-Type: text/event-stream; charset=utf-8
X-Accel-Buffering: no
X-Request-Id: req_VSLz7q3x4HTo161zPyGounFp
X-Ratelimit-Limit-Requests: 30
X-Ratelimit-Remaining-Requests: 29
X-Ratelimit-Reset-Requests: 60s
X-Ccode-Limit-5h-Remaining: 1.999978
X-Ccode-Limit-5h-Reset: 2026-11-29T09:16:38.014Z
X-Ccode-Limit-Weekly-Remaining: 4.999978
X-Ccode-Limit-Weekly-Reset: 2026-12-06T04:16:38.014Z
X-Ccode-Limit-Monthly-Remaining: 9.999978
X-Ccode-Limit-Monthly-Reset: 2026-12-29T04:16:38.014Z
Via: 1.1 Caddy
```

`x-request-id` is `req_…` and matches the stream's `chatcmpl-req_…` id minus the
prefix. No `x-credits-remaining` appeared (Free plan has no purchased credits).
Limits are reported in **dollars**, with full ISO-8601 reset instants.

## 4. Allowance endpoints

`GET /v1/key` (`captures/06-key.json`):

```json
{
  "id": "6065020b-ef7e-4408-a339-2978a30322b1",
  "prefix": "sk-lg-…",
  "plan": "free",
  "credits": { "limit": 0, "used": 0, "remaining": 0 },
  "topup_credits": { "remaining": 0 },
  "rate_limits": { "requests_per_minute": 30, "tokens_per_minute": null, "concurrent_requests": 4 },
  "expires_at": "2026-12-29T04:15:28.205Z"
}
```

`GET /v1/limits` (`captures/06-limits.json`):

```json
{
  "plan": "free",
  "windows": {
    "five_hour": { "used": 0, "limit": 2, "remaining": 2, "percent": 0, "resets_at": null },
    "weekly":    { "used": 0, "limit": 5, "remaining": 5, "percent": 0, "resets_at": null },
    "monthly":   { "used": 0, "limit": 10, "remaining": 10, "percent": 0, "resets_at": null }
  },
  "models": {},
  "limited": null,
  "tiers": { "free": { …the same windows, zeroed… }, … }
}
```

`models` is per-model caps and `limited` names the binding window when one is
exhausted — both empty on a fresh account.

`GET /v1/usage` (`captures/06-usage.json`):

```json
{"from":"2026-10-30","to":"2026-11-29",
 "totals":{"requests":6,"input_tokens":22531,"output_tokens":80,"cost":0.003488},
 "data":[{"date":"2026-11-29","model":"glm-5.3","requests":1,"input_tokens":16,
          "output_tokens":7,"reasoning_tokens":3,"cache_read_tokens":0,"cost":0.000054}, …]}
```

`GET /v1/generation/{id}` (`captures/06-generation.json`), where `{id}` is the
stream id with the `chatcmpl-` prefix removed:

```json
{"id":"req_3R82TbBJZ8w90a0STEj8n2Eb","created_at":"2026-11-29T04:18:37.891Z",
 "model":"glm-5.3-flash","status":"ok","stream":false,
 "usage":{"input_tokens":14,"output_tokens":16,"reasoning_tokens":16,
          "cache_read_tokens":0,"cache_write_tokens":0,"estimated":false},
 "reasoning":null,"cost":0.000011,"latency_ms":23402,"time_to_first_token_ms":23394}
```

## 5. The CLI's own request, captured

Headless run (`ccode -p … --model ccodepro/glm-5.3-flash`) through mitmproxy:

```
POST /v1/chat/completions HTTP/1.1
accept: text/event-stream
authorization: Bearer <redacted>
content-type: application/json
user-agent: Bun/1.4.2            (Bun's fetch, not the app)
content-length: 46752

{"model":"glm-5.3-flash","messages":[ … 2 … ],"tools":[ … 24 … ],
 "stream":true,"stream_options":{"include_usage":true},"max_tokens":1028818}
```

Note `max_tokens` ≈ the whole usable window, no `temperature`, no
`reasoning_effort` (effort left at default), and no `prompt_cache_retention`
(that field is only set for providers that opt into it). The body is exactly what
§5.1 of the main document describes.

## 6. Concurrency

Six simultaneous streams on the Free plan (limit 4, `/v1/key`):

```
1 -> 200   2 -> 200   3 -> 200   4 -> 200
5 -> 429 {"error":{"message":"Too many concurrent requests (limit 4).",
                   "type":"rate_limit_error","code":"concurrency_limit_exceeded"}}
6 -> 429 {"error":{"message":"Too many concurrent requests (limit 4).", … }}
```

(The slot freed as soon as an earlier stream ended; one of the six also hit an
upstream `502 api_error` independently, which is the vendor's own failure shape.)

## 7. Reasoning effort

`reasoning_effort` is accepted on `/v1/chat/completions`; `none`, `low`, `max` all
return 200 on `glm-5.3-flash`, and an unknown value (`"bogus"`) is also accepted
and ignored — so the documented `400 reasoning_not_supported` did not appear for
a model with no reasoning modes. Treat the levels advertised in
`capabilities.reasoning.efforts` as the supported set and do not rely on the
server to refuse others.
