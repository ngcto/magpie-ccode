# magpie-ccode

A [magpie](https://usemagpie.ai) / OpenCode provider plugin for **[CCode](https://ccode.si)**:
paste one API key, use the models that key's plan has, and let magpie's Smart routing rank the
account on CCode's own dollar allowance.

Unofficial. See [Unofficial and at your own risk](#unofficial-and-at-your-own-risk) before you
use it.

## What it signs in to, and how

CCode sells a terminal coding agent as a subscription and exposes an OpenAI-compatible API
behind it. There is no OAuth, no loopback callback, no device code and no refresh token: the
account *is* the key.

`magpie plugin login ccode` (or **Plugins → CCode → Sign in**) asks one question — the API key —
and answers it with the same check CCode's own client uses: `GET https://api.ccode.si/v1/models`
with the key. A key the vendor refuses is refused right there, in the vendor's own words plus
what to do about it (`CCode rejected that API key: Invalid or expired API key. Create or copy a
key at ccode.si → API keys.`). Nothing is saved unless the check passes.

Create a key at **ccode.si → API keys**. The account is kept in magpie's own store
(`plugin-auth.json`, mode 600) as `{ type: "api", key, metadata }`, with `uid = sha256(key)` in
the metadata so signing in again with the same key replaces the account instead of adding a
second one.

## The one header that decides whether a plan works

CCode grants app-only access to any request whose `User-Agent` starts with `Bun/` — its own CLI
is a Bun binary, and Bun's `fetch` says so by default. A Free-plan key presented by anything
else is still *accepted*, but GET `/v1/models` answers `{"data": []}` and the API is closed.

That is reproduced against the live API in [`tests/live.mjs`](tests/live.mjs):

| request | result |
| --- | --- |
| same key, `user-agent: ccode-plugin-check/1.0` | `200`, `data: []` — no models |
| same key, `user-agent: Bun/1.4.2` | `200`, 12 models for a Free plan |

Every `/v1/*` request this plugin sends carries the app's whole header set and nothing more:

| header | value |
| --- | --- |
| `authorization` | `Bearer <key>` |
| `user-agent` | `Bun/1.4.2` (an option; must start with `Bun/`) |
| `content-type` | `application/json` |
| `accept` | `text/event-stream` |
| `anthropic-version` | `2023-06-01`, on `/v1/messages` only |

The user agent is a **constant**, not a per-account value: the vendor does a prefix match on
`Bun/`, the app's own value never varies per user, and inventing Bun versions the vendor never
shipped is a bigger risk than reusing the one it did. It is configurable anyway, because a
vendor that moves its gate should be a config change and not a fork:

```sh
magpie plugin options magpie-ccode '{"userAgent": "Bun/1.4.2"}'
```

A value that does not start with `Bun/` is refused at load with an explanation, rather than
saved and then surfacing as an empty model list.

## Models

The catalog is the account's, live from `GET /v1/models`: id, display name, context window,
max output tokens, per-million-token prices and reasoning effort levels. `claude-*` models are
declared on `@ai-sdk/anthropic` and go to `POST /v1/messages` with Anthropic SSE; everything
else is on `@ai-sdk/openai-compatible` and goes to `POST /v1/chat/completions` with OpenAI SSE.
The vendor's stream is passed through unchanged.

Before a sign-in the plugin declares exactly one model — `glm-5.3-flash`, the cheapest model both
CCode plans serve, with the numbers its own catalog gives it. There is no padded list: a model
nobody fetched is not shown.

## The allowance, and what Smart does with it

CCode's plans are sold in dollars, in three rolling windows: 5-hour, weekly and monthly. The
plugin reports them in the shape magpie's quota-first routing ranks on, with the grant, what is
spent, the span and the reset instant:

```json
{ "name": "5-hour", "amount": 0.0069, "limit": 2, "unit": "USD", "used": 0.34,
  "span": 18000, "resetsAt": "2026-11-29T09:16:38.014Z",
  "display": "$1.99 left · $2.00 per 5 hours" }
```

The numbers come from `GET /v1/limits` and `GET /v1/key`, and from the
`x-ccode-limit-{5h,weekly,monthly}-remaining` and `-reset` headers on every model answer. The
request path records those headers, because magpie's scheduled check-in is off for a plugin id
it does not hard-code — so the account's allowance stays current after every turn even when the
periodic read fails. A window whose numbers are not known is **omitted**, never zeroed: a zeroed
window reads as a used-up account and would take an account with quota out of the rotation.

Accounts are ranked by their own share of each window, not by dollars left, so a Free plan's
`$2` and a Pro plan's `$14` compare honestly. That mapping is proven against magpie's real
`provider.PluginAllowanceForTest` and `routes.Apply` in [`tests/routing_test.go`](tests/routing_test.go);
see [Development](#development).

## Cost

CCode prices a turn itself and puts `usage.cost` in dollars on the last chunk of the stream. The
plugin asks for it (`stream_options.include_usage`) on the streaming OpenAI path, reads it from
the stream the agent is already receiving, and logs it — no second request is made to
`/v1/generation/{id}` to learn what a call cost. Live: a short turn reported
`"cost": 0.000307`, and that is the figure the plugin logged.

Magpie's own ledger prices a turn from the model's per-token rates, which this plugin takes from
the same catalog, so the two agree unless CCode changes its prices mid-plan.

## Install

```sh
magpie plugin add github:ngcto/magpie-ccode
magpie plugin login ccode
```

Or from a checkout: `magpie plugin add /path/to/magpie-ccode`. There is no build step and no
dependency — Bun runs what is committed.

## What is verified, and what is not

Verified against the live API with a real Free-plan key (`bun tests/live.mjs`, report in the
pull request):

- sign-in validates a good key and refuses a bad one inline;
- `/v1/models` returns the account's catalog (12 models), and the same key without the `Bun/`
  user agent gets an empty list;
- one chat completion streams end to end, and its cost is read from `usage.cost`;
- the allowance parses into the three windows with their grants and resets;
- a Claude model on a plan without Claude is answered `403` with the vendor's sentence
  (`The model \`claude-sonnet-5-5\` is not available on your plan.`) and `x-magpie-sign-in:
  kept` — a clear failure for that model, never a blank stream.

Two things about the vendor are worth knowing, both measured rather than assumed:

- **Empty `502`s happen in bursts.** Caddy in front of `api.ccode.si` answers a small share of
  requests with `502`, `content-length: 0` and no vendor headers at all — measured at 3 of 12 and
  2 of 24 requests in bad minutes, none in good ones, on every model and both plans. Those
  requests never reached the API, so the plugin asks again: up to three attempts with a short
  backoff, one log line each, and a 4xx is never retried. The same rule covers the reads behind
  sign-in, the catalog and the allowance — a 5xx there is asked again before it becomes an
  answer, and a sign-in that still fails says CCode is having trouble with its key check rather
  than blaming the key. CCode's own client leaves the retry to its session loop; magpie has none,
  so it lives in the plugin's request path.
- The Free plan's `/v1/models` refuses a non-app client with `200` and an empty `data` list, not a
  `403`. The plugin reports that as an empty catalog with the gate named, rather than "invalid
  catalog".

Not verified:

- **A plan that has Claude.** The Free plan's catalog has none, so the Anthropic-format
  streaming path is implemented from the vendor's spec and its sniffer capture, not from a live
  Claude turn. Whether `/v1/messages` frames events with `event:` lines as well as `data:` is
  handled by passing the stream through untouched, so either framing reaches the agent.
- **Vision.** CCode's catalog never advertises image input; its docs say images work. The plugin
  allows image parts and leaves the refusal to speak for itself.
- **Paid-plan catalogs.** A Free plan sees 12 models with no Claude or GPT. The catalog is
  authoritative at runtime; nothing here assumes a union across plans.

## Development

```sh
bun test                                     # unit tests, no network
CCODE_API_KEY=… bun tests/live.mjs           # the live check above, against the real API
MAGPIE_ROUTING_REFERENCE=/path/to/magpie bun test tests/routing.test.mjs
```

`bun test` is offline: every fixture is synthetic and the vendor is a stand-in on a real socket
([`tests/standin.mjs`](tests/standin.mjs)). The routing test needs a magpie checkout and is
skipped without `MAGPIE_ROUTING_REFERENCE`, so a green CI run is unit coverage and does not claim
to be routing coverage.

## Unofficial and at your own risk

This plugin is not made, endorsed or supported by CCode. It speaks CCode's private API the way
CCode's own client does, including the `Bun/` user-agent that the Free plan's access depends on.
That is a reverse-engineered identity, and CCode can change or remove it — the gate, the
endpoints, the catalog shape, the allowance endpoints — with no notice, in which case a request
here may fail even though the CCode app works fine.

Read CCode's terms before you use this. If they do not allow other clients, do not use it. Your
key is yours: it is sent to `api.ccode.si` and nowhere else, kept by magpie on your machine, and
never logged. Rotate it at ccode.si → API keys the moment you stop trusting a machine.

The code is MIT ([LICENSE](LICENSE)). There is no warranty of any kind.

## The reverse-engineering spec

This repository began as the notes behind the plugin, and they are still here — the endpoint and
header tables, the auth sequence, the catalog and allowance shapes, and the evidence for each
claim (how the 115 MB Bun binary was carved and deobfuscated, the code that builds every request,
and the live traffic log):

- **[docs/ccode-reverse-engineering.md](docs/ccode-reverse-engineering.md)** — start here.
- **[docs/ccode/evidence/](docs/ccode/evidence/)** — the proof, and the scripts to repeat it.
