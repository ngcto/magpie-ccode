# Changelog

## 0.1.1 — 2026-11-29

Fixed: turns failed with `502 · refused with no details` on almost every request through magpie.

- The cause is the vendor's reverse proxy, not this plugin: `POST /v1/chat/completions` for a free
  model, with this plugin's exact headers and body, answered `HTTP/2 502` with `server: Caddy` and
  `content-length: 0` — no `x-request-id`, no `x-ccode-limit-*`, nothing. It is intermittent: 3 of
  12 requests in one minute, 2 of 24 in another, none in the next, on both plans and on bodies of
  every shape.
- CCode's own client doesn't retry that either — its session loop does. magpie has no turn-level
  retry, so a refusal the vendor's proxy never served reached the agent as an error.
- The plugin's request path now asks again, up to three attempts with a 400 ms / 1200 ms backoff,
  for any 5xx (or a 503/529's `retry-after`), and logs one line for each. A turn refused this way
  was never served, so asking again cannot double-charge it. 4xx refusals are still returned at
  once.
- The same rule covers the reads behind sign-in, the catalog and the allowance: a 5xx is asked
  again before it becomes an answer. A sign-in that still fails this way says CCode is having
  trouble answering its key check — not that the key is wrong — and a refused key is still
  refused at once in the vendor's own words.

## 0.1.0 — 2026-11-29

The first version: CCode as a magpie provider.

- **Sign-in is a pasted API key.** It is checked with CCode's own key check
  (`GET /v1/models`) before anything is saved, and a refusal is shown inline in the vendor's
  words with what to do about it. No OAuth, loopback receiver, device code or refresh token:
  CCode has none.
- **The app's header set, exactly.** `authorization`, `content-type`, `accept`, the app's
  `user-agent: Bun/1.4.2`, and `anthropic-version` on `/v1/messages` only. The user agent is a
  declared option, validated against the `Bun/` prefix a Free plan's access depends on.
- **The live catalog.** `/v1/models`, validated and mapped with its context, output limit,
  per-token prices and reasoning effort levels, with one honest cold-start model before
  sign-in.
- **Routing by model family.** `claude-*` to `/v1/messages` with Anthropic SSE, everything else
  to `/v1/chat/completions` with OpenAI SSE, streamed through unchanged. The account's
  concurrent-request limit is honoured, and back-pressure is retried.
- **The allowance Smart routing reads.** CCode's 5-hour, weekly and monthly dollar windows in
  magpie's window shape, from `/v1/limits`, `/v1/key` and the `x-ccode-limit-*` headers every
  model answer carries. Unknown windows are omitted, not zeroed.
- **Cost from the stream.** `stream_options.include_usage` on the OpenAI path so the last chunk
  carries `usage.cost`, which is logged; no second call to `/v1/generation`.
- **Proven with magpie's own routing.** The emitted allowance goes through
  `provider.PluginAllowanceForTest` and `routes.Apply` in `tests/routing_test.go`, and the
  provider is checked against the live API by `tests/live.mjs`.
