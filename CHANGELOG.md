# Changelog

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
