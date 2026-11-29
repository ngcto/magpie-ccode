# magpie-ccode

Reverse-engineering notes for [CCode](https://ccode.si) — a terminal coding agent
sold as a subscription — written so a [Magpie](https://usemagpie.ai) provider
plugin can talk to its API the way CCode's own CLI does.

The deliverable is the spec:

* **[docs/ccode-reverse-engineering.md](docs/ccode-reverse-engineering.md)** — the
  endpoint table, header table, auth sequence, catalog and allowance shapes, and
  the open questions. Start here.
* **[docs/ccode/evidence/](docs/ccode/evidence/)** — the proof for every claim:
  how the CLI's 115 MB Bun binary was carved and deobfuscated, the code that
  builds each request, the beacon's proof-of-work verified against captures, the
  live traffic log, and the scripts to repeat it.

The headline findings:

* **Sign-in is a pasted API key**, validated with `GET /v1/models`. No OAuth, no
  loopback, no device code, no refresh.
* **App-only access is gated on `User-Agent: Bun/…`.** A Free-plan key is refused
  `403 plan_required` from any client whose user agent does not start with `Bun/`;
  with that header the same key gets the full catalog and chat.
* **Nothing else is derived or signed.** `authorization: Bearer <key>` is the only
  account-specific value; there is no device id, machine fingerprint, or HMAC.
* **Allowance is dollars in three rolling windows** (5-hour, weekly, monthly),
  reported by `GET /v1/key`, `GET /v1/limits` and the `x-ccode-limit-*` response
  headers — the numbers Smart quota-first routing ranks on.
* The app also posts a daily proof-of-work beacon to `/cli/ping`; it is optional,
  and a provider that replicates it must mint its own install id per account.

The bundle and the captured credentials are not in this repository. Regenerate the
bundle from npm with `npm pack @ccode-si/cli-linux-x64@1.12.2`; the deobfuscator is
[`docs/ccode/evidence/scripts/deob2.cjs`](docs/ccode/evidence/scripts/deob2.cjs).
