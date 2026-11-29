# Evidence 05 — refusals, local state, and the app's own paths

## Refusals → the app's error kinds

```js
function classify(status, message, code, type) {
  const byType = {                                  // Anthropic-style `type`
    insufficient_quota: "insufficient_credits", billing_error: "insufficient_credits",
    authentication_error: "auth", permission_error: "permission", not_found_error: "not_found",
    rate_limit_error: "rate_limit", overloaded_error: "overloaded"
  }[type]
  if (byType) return error(byType, message, { status, retryable: false })

  // 402, or a code/type that names credits, is "out of credits"
  if (status === 402 || CREDIT_WORDS.test(message + " " + code + " " + type))
    return error("insufficient_credits", message, { status, retryable: false })

  if (status === 401 || status === 403) return error("auth", message, { status, retryable: false })
  if (status === 429) return error("rate_limit", message, { status })
  if (status >= 500) return error("overloaded", message, { status })
  if (status === 400 || status === 413 || status === 422) return error("invalid_request", message, { code })
  return error("unknown", message, { status })
}
```

User-facing labels (`fjt`): `key rejected` (auth), `out of credits`
(insufficient_credits), `rate limit`, `not allowed`, `model not found`,
`API error`. On an `insufficient_credits` refusal while the model spec starts
with `ccodepro/`, the TUI adds the extra line `Topup https://ccode.si/usage-credits`.

The CLI does **not** retry a 429 on its own inside the provider: the status is
surfaced to the session loop (which has its own turn-level retry policy). The
only automatic retries in the provider are two 400-shape corrections: switching
between `max_tokens` and `max_completion_tokens`, and dropping
`prompt_cache_retention` when the server says it is unsupported.

## Local state the app keeps

```
~/.ccode/                       (CCODE_HOME overrides; 0700)
├── settings.json               providers, model, permissions, ui
├── credentials.json            {"providers":{"<id>":{"apiKey":"…"}}}   0600
├── check-in.json               {"id":"<64 hex>","day":"YYYY-MM-DD"} (+ transient claimedUntil)
├── update-check.json           {"package":"@ccode-si/cli","checkedAt":<ms>,"latest":"1.12.2"}
├── projects/<slug>/<session>.jsonl
├── shell-snapshots/            captured bash environment for the command tool
├── builtin-skills/
└── prompt-approval.json        (created only when a project's prompt is approved)
```

Project folders are named `slug 80 chars` or `slug-<base36 hash>` when longer
(`Xke`). Sessions are one JSONL per conversation; the beacon's `sessions` field
counts the `.jsonl` files whose mtime is within 7 days (86,400,000 ms × 7).

The agent is explicitly forbidden from reading or writing `credentials.json`
(`~/.ccode/credentials.json` holds the user's API keys: it isn't read or changed
by the agent) — the denial is a built-in path rule, so credentials never enter a
model's context.

## Fingerprints the CLI leaves on the wire

| what | value |
|---|---|
| `user-agent` | `Bun/1.4.2` (set by the Bun runtime's fetch, not by the app) |
| `accept-encoding` | `gzip, deflate, br, zstd` |
| `connection` | `keep-alive` |
| HTTP version | HTTP/1.1 to `api.ccode.si` (server answers with `alt-svc: h3`, `via: 1.1 Caddy`) |
| header order (OpenAI format) | `content-type`, `accept`, `authorization` |

There is no `x-ccode-*`, no `x-client`, no `x-stainless-*`, and no version
header. The only derived value the CLI ever computes is the beacon's `pow`.
