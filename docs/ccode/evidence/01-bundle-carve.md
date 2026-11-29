# Evidence 01 — carrier: carve, deobfuscate, and observe the CLI

Everything below was produced from `@ccode-si/cli@1.12.2`, platform package
`@ccode-si/cli-linux-x64@1.12.2` (the file `bin/ccode`, 115,652,064 bytes, ELF
x86-64, "not stripped").

## 1. Getting the bundle out

```bash
npm pack @ccode-si/cli@1.12.2
npm pack @ccode-si/cli-linux-x64@1.12.2
tar xzf ccode-si-cli-linux-x64-1.12.2.tgz     # package/bin/ccode
```

The launcher script `bin/ccode.js` only spawns the platform binary, so all
behaviour lives in that ELF file. It is a Bun single-file executable: the app's
JavaScript is one minified module graph sitting in the file's text region.

Locating the region: 1 MiB windows are 100% printable ASCII from offset
81,260,560 to 99,186,104 (a sampled block at 99,086,352 is 25.6% printable, the
start of the bytecode/data section):

```
81260560 1.0  82309136 1.0 ... 98037776 1.0  99086352 0.256 <- stop
```

Carving 81,260,560 → 99,186,104 gives a 17,925,544-byte JavaScript file
(`/tmp/ccode-bundle.js`, never committed). Its first bytes:

```js
var IIt=Object.create;var{getPrototypeOf:DIt,...
```

## 2. Why grepping raw strings is not enough

The app's own modules are minified with `javascript-obfuscator`: every literal
is a base64 entry in a rotated string array, read through a per-module decoder:

```js
function bg(e,t){e=e-320;let n=Wj(),r=n[e];...}
```

so `bg(347)` is `"sha256"`. Raw `strings` on the binary therefore shows Bun,
React, syntax-highlighting grammars and Playwright, and almost no app text.

`evidence/scripts/deob2.cjs` undoes it:

1. find every `function X(e,t){e=e-OFF;let n=ARR(),...}` decoder;
2. load `ARR`'s array literal, replay the checksum-guarded rotation IIFE
   (`(function(e,t){...})(ARR,CHECKSUM)`) to the same permutation the runtime
   arrives at;
3. base64-decode each entry with the obfuscator's alphabet
   (`a–zA–Z0–9+/`) and percent-UTF-8-decode it;
4. rewrite `DECODER(n)` and `alias(n)` call sites to literals, resolving each
   alias to the assignment nearest above the call site (names like `n`/`e`/`t`
   are reused for different decoders in different modules).

```
$ node deob2.cjs /tmp/ccode-bundle.js /tmp/ccode-deob.js
decoders 186
rewrote 37940 missed 15
out size 18183006
```

Spot check — the same beacon function before and after:

```js
// before
body:JSON["stringify"]({id:o,os:e.os??process[t(351)],v:e[t(363)],sessions:s,t:c,pow:u})
// after
body:JSON["stringify"]({id:o,os:e.os??process["platform"],v:e["version"],sessions:s,t:c,pow:u})
```

## 3. Traffic interception

The Bun binary honours the usual proxy variables and trust extras. This
combination works with `mitmproxy 12.3.1` (see `scripts/mitm-addon.py`, which
logs every flow to JSONL with `authorization`/`cookie` values truncated):

```bash
mitmdump -p 8080 -s mitm-addon.py --set confdir=./mitmconf
HTTPS_PROXY=http://127.0.0.1:8080 \
HTTP_PROXY=http://127.0.0.1:8080 \
NODE_EXTRA_CA_CERTS=./mitmconf/mitmproxy-ca-cert.pem \
CCODE_HOME=/tmp/h5 TERM=xterm-256color ./bin/ccode
```

First proof on an unauthenticated call (npm's update check) and then on CCode's
own unauthenticated endpoint — captured request headers, verbatim:

```
GET https://registry.npmjs.org/@ccode-si%2fcli/latest
Connection: keep-alive | User-Agent: Bun/1.4.2 | Accept: */* | Host: registry.npmjs.org
Accept-Encoding: gzip, deflate, br, zstd            -> 200

POST https://api.ccode.si/cli/ping
Content-Type: application/json | Connection: keep-alive | User-Agent: Bun/1.4.2
Accept: */* | Host: api.ccode.si | Accept-Encoding: gzip, deflate, br, zstd
Content-Length: 140                                  -> 204
```

No `NODE_TLS_REJECT_UNAUTHORIZED`, no iptables, no DNS redirect was needed.
`NODE_EXTRA_CA_CERTS` alone is enough for Bun to trust mitmproxy's CA; note Bun
sends `User-Agent: Bun/1.4.2` on every request, which is the CLI's own fingerprint
and not something the app sets.

## 4. Driving the TUI headlessly

The TUI needs a pty; `tmux` works:

```bash
tmux new-session -d -s cv -x 140 -y 45 "cd /tmp/ws && CCODE_HOME=/tmp/h5 ... ./bin/ccode"
tmux send-keys -t cv Down Enter          # "Yes, I trust this folder"
tmux send-keys -t cv C-p                 # command palette
tmux send-keys -t cv "provider"; Enter   # -> "Connect provider"
tmux send-keys -t cv Enter               # -> provider list: 1. CCode Pro
tmux send-keys -t cv Enter               # -> "Connect CCode Pro / API key"
```

That last screen is a single text field labelled `API key` with `enter submit`
under it — the whole sign-in (see evidence 02).
