# Evidence 03 — the daily beacon (`POST /cli/ping`) and its proof of work

This is the only call the CLI makes that has nothing to do with a model, and it
is the one place where CCode's app does something a plain OpenAI client would
not: it proves work to the server and reports an install id.

## The code

```js
var S2e, r_t = 60000, a_t = 5000, M2e = 4096, i_t, o_t = 7, s_t = 86400000, c_t = 65536
// S2e = "https://api.ccode.si/cli/ping"
// i_t = new Set([400, 403, 413, 415])          statuses meaning "refused"

function payloadHash(id, t, sessions, nonce) {
  const d = createHash("sha256")
    .update("ccode-ping:" + id + ":" + t + ":" + sessions + ":" + nonce)
    .digest()
  return d[0] === 0 && d[1] === 0 && d[2] < 64
}

async function solve(id, t, sessions) {
  for (let a = 0; ; a++) {
    const nonce = a.toString(36)
    if (payloadHash(id, t, sessions, nonce)) return nonce
    if (a % 4096 === 4095) await new Promise((done) => setImmediate(done))   // stay responsive
  }
}

async function checkIn(opts) {
  const home = opts.path ?? defaultHome()
  const now = opts.now ?? Date.now
  const state = readCheckIn(home)                    // ~/.ccode/check-in.json
  const today = dayKey(now())                        // "YYYY-MM-DD"
  if (state.day === today || (state.claimedUntil !== undefined && now() < state.claimedUntil)) return "not-due"
  writeCheckIn(home, { ...state, claimedUntil: now() + r_t })   // 60 s in-flight lock
  const { id } = state
  const sessions = countSessions(opts.projectsDir, now())
  const t = Math.floor(now() / 1000)
  const settle = (day) => { const { claimedUntil, ...rest } = readCheckIn(home); writeCheckIn(home, { ...rest, ...(day ? { day } : {}) }) }
  let status
  try {
    const pow = await solve(id, t, sessions)
    status = (await (opts.fetchImpl ?? fetch)(S2e, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, os: opts.os ?? process.platform, v: opts.version, sessions, t, pow }),
      signal: AbortSignal.timeout(a_t)               // 5 s
    })).status
  } catch { settle(); return "failed" }
  if (status === 204 || i_t.has(status)) { settle(today); return status === 204 ? "sent" : "refused" }
  settle(); return "failed"
}
```

State file, first run of a fresh `CCODE_HOME`:

```json
{"id":"8bb9728df60c058b559164eddca4d9ca970cda6fa48d19eb432d6b17001ae76a","day":"2026-11-29"}
```

`id` is 32 random bytes hex, generated once per install and never derived from
the machine: two fresh `CCODE_HOME` runs produced two unrelated ids
(`19dea7cd…f812` and `b2ac2627…cb45`) on the same machine, and these were
confirmed in the captured payloads. `sessions` is the count of saved session
transcripts under the projects directory; `t` is unix **seconds**.

## Verified against captures

Three real beacons, and the smallest nonce found by re-running the solver:

| id (truncated) | t | sessions | pow | nonce value | check |
|---|---|---|---|---|---|
| b298b17d…d202 | 1795925269 | 0 | `4gdk` | 207848 | ok |
| 19dea7cd…f812 | 1795925323 | 0 | `1tzl` | 85521 | ok |
| b2ac2627…cb45 | 1795925337 | 0 | `2awr` | 107451 | ok |

```js
sha256("ccode-ping:" + id + ":" + t + ":" + sessions + ":" + nonce)
// must start 0x00 0x00 then a byte < 0x40; nonce = smallest counter, base 36
```

The solver reproduces each captured `pow` exactly and finds no smaller nonce
(85521 · "1tzl" is the first hit for the second row). Expected cost is
256·256·256/64 ≈ 262k SHA-256 calls, i.e. a few hundred milliseconds.

## Why it matters for the provider

The beacon is not sent with any credential and the response is `204 No Content`,
so it carries no account state. Nothing in the model path depends on it: a
provider that never pings still works. It is worth replicating only if Magpie
wants the account's traffic to look like the app's from CCode's side — and if it
does, the install id must be minted per account (a random 256-bit value is what
the app itself does), never copied between accounts.

Captured request/response:

```
POST /cli/ping HTTP/1.1
Content-Type: application/json
Content-Length: 140

{"id":"8bb9728df60c058b559164eddca4d9ca970cda6fa48d19eb432d6b17001ae76a","os":"linux","v":"1.12.2","sessions":0,"t":1795925606,"pow":"11vt"}

HTTP/1.1 204
Alt-Svc: h3=":443"; ma=2592000
Referrer-Policy: no-referrer
Strict-Transport-Security: max-age=31536000; includeSubDomains
Via: 1.1 Caddy
X-Content-Type-Options: nosniff
```

`CCODE_NO_TELEMETRY` and `DO_NOT_TRACK` both suppress it (`telemetry` module),
and a `days` threshold of 7 governs how far back the session count looks.

## 4. What the beacon actually does — experiments

### 4.1 Allowance before vs after a ping

`GET /v1/key` and `GET /v1/limits` immediately before, then a solved
`POST /cli/ping` (`204`), then the same two reads two seconds later. Both files
are in `captures/07-*`; the two reads are byte-identical:

```
key identical:    True
limits identical: True
```

Nothing moved: `credits{limit,used,remaining}`, `topup_credits.remaining`, every
window's `used`/`remaining`/`resets_at`, `models`, `limited`.

### 4.2 A turn with no beacon ever sent

```bash
mkdir /tmp/hP && chmod 700 /tmp/hP
# settings.json + credentials.json prepared as the app writes them; no check-in.json
CCODE_HOME=/tmp/hP CCODE_NO_TELEMETRY=1 ccode -p "Reply with exactly: ok" --model ccodepro/glm-5.3-flash
# -> "ok"; /tmp/hP/check-in.json still absent (no ping was sent)
```

The only observed change afterwards was that turn's metered cost
(`five_hour.used` 0.004157 → 0.005837). No refusal, no missing header, no
degraded catalog on the previous or following requests.

### 4.3 Server-side validation of the stamp

Full matrix in `captures/07-ping-validation-matrix.txt`. Summary:

| field | rule enforced by the server |
|---|---|
| `id` | 64 lowercase hex — `"id must be 64 lowercase hex characters"` |
| `sessions` | integer 0–1000 — `"sessions must be an integer 0-1000"` |
| `t` | unix seconds near now (1 day stale rejected, +1 h accepted) — `"t must be the current Unix time in seconds"` |
| `pow` | 1–32 letters or digits that meets the difficulty — `"pow does not meet the difficulty"` / `"pow must be 1-32 letters or digits"` |
| body | must be a JSON object |
| `v`, `os` | not validated (`0.0.1`, `99.0.0` and `plan9` all `204`) |
| reuse | a repeated identical stamp is accepted, so it is not single-use |
| rate | a burst earns `429 {"message":"Too many pings","type":"rate_limit_error"}` |

### 4.4 What the client does with the answer

```js
async function xce(o) {                 // returns "not-due" | "sent" | "refused" | "failed"
  ...
  if (status === 204 || REFUSED.has(status)) { settle(day); return status === 204 ? "sent" : "refused" }
  settle(); return "failed"
}

// the only caller, in the TUI's session startup:
let x = () => { if (D()) xce({ version: pkg.version })["catch"](() => {}) }
x(); let w = setInterval(x, 600000)     // every 10 minutes; the day key makes it once a day
```

The return value is discarded, and the only state written is `day` (and a
transient `claimedUntil`, a 60 s in-flight lock) in `check-in.json`. No UI reads
`sent`/`refused`, no request is gated on it, and nothing from the response body
is stored — the success response is `204 No Content`.

The `/usage` streak the TUI shows is computed locally from the user's own session
transcripts, not from this call.
