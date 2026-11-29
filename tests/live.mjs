// The live check: the plugin against the real CCode API, with a real key. It is
// not part of `bun test` (no unit test touches the network); run it by hand:
//
//   CCODE_API_KEY=… bun tests/live.mjs
//
// It never prints the key, and it changes nothing on the account: one catalog
// read, one short chat turn, one allowance read, one attempt at a Claude model.
import { CCodePlugin } from "../index.mjs"
import { createApi } from "../src/api.mjs"
import { signIn } from "../src/auth.mjs"

const key = process.env.CCODE_API_KEY
if (!key) {
  console.error("CCODE_API_KEY is not set: nothing live to check.")
  process.exit(2)
}

const out = {}
const note = (name, value) => {
  out[name] = value
  console.log(`${name}:`, typeof value === "string" ? value : JSON.stringify(value))
}

const store = { ccode: null }
const logs = []
const client = {
  auth: {
    async set({ path, body }) {
      store[path.id] = body
      return { data: true }
    },
    async get({ path }) {
      return { data: store[path.id] }
    },
  },
  app: {
    async log({ body }) {
      logs.push(body)
      return { data: true }
    },
  },
}

const plugin = await CCodePlugin({ client })
const origin = "https://api.ccode.si"
const api = createApi({ origin })

// 1. Sign-in: the pasted key, checked with the catalog endpoint, refused inline
// if it isn't good.
const method = plugin.auth.methods[0]
const signedIn = await method.authorize({ key }, {})
note("sign-in", { type: signedIn.type, error: signedIn.error ?? null })
if (signedIn.type !== "success") process.exit(1)
store.ccode = { type: "api", key: signedIn.key, metadata: signedIn.metadata }
note("identity", {
  uid: signedIn.metadata.uid.slice(0, 12) + "…",
  accountId: signedIn.metadata.accountId,
  prefix: signedIn.metadata.prefix,
  plan: signedIn.metadata.plan,
  concurrency: signedIn.metadata.concurrency,
})

const getAuth = async () => store.ccode

// 2. The key without the app's user agent, and with it: the same request, the
// one header that decides whether a Free plan may use the API at all.
const modelsUrl = `${origin}/v1/models`
// Bun's own fetch would send `user-agent: Bun/…` even when none is set, so the
// client that is *not* the app says so explicitly.
const bare = await fetch(modelsUrl, { headers: { authorization: `Bearer ${key}`, "user-agent": "ccode-plugin-check/1.0" } })
const bareText = await bare.text()
note("models without the Bun user agent", {
  status: bare.status,
  models: (() => {
    try {
      return JSON.parse(bareText).data?.length
    } catch {
      return null
    }
  })(),
  body: bareText.slice(0, 200),
})
const withApp = await fetch(modelsUrl, { headers: { authorization: `Bearer ${key}`, "user-agent": "Bun/1.4.2" } })
const withAppBody = await withApp.json()
note("models with the Bun user agent", { status: withApp.status, models: withAppBody.data?.length })

// 3. The catalog through the plugin, mapped to magpie's model shape.
const models = await plugin.provider.models({ models: {} }, { auth: store.ccode })
note("catalog", {
  count: Object.keys(models).length,
  ids: Object.keys(models).slice(0, 6),
  claude: Object.keys(models).filter((id) => id.includes("claude")),
  sample: Object.keys(models).length > 0 ? { id: Object.keys(models)[0], ...models[Object.keys(models)[0]] } : null,
})

// 4. One streamed chat turn, end to end through the plugin's transport, and the
// cost read from the stream's own final usage chunk.
const loader = await plugin.auth.loader(getAuth)
const requested = ["glm-5.3-flash", ...Object.keys(models)].find((id) => id in models) ?? "glm-5.3-flash"
const began = Date.now()
const response = await loader.fetch(`${origin}/v1/chat/completions`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    model: requested,
    messages: [{ role: "user", content: "In one short sentence, say what CCode is." }],
    max_tokens: 200,
    stream: true,
  }),
})
const streamed = await response.text()
const chunks = streamed.split("\n").filter((line) => line.startsWith("data: ") && !line.includes("[DONE]"))
const text = chunks
  .map((line) => {
    try {
      return JSON.parse(line.slice(6)).choices?.[0]?.delta?.content ?? ""
    } catch {
      return ""
    }
  })
  .join("")
const usageLine = chunks
  .map((line) => {
    try {
      const chunk = JSON.parse(line.slice(6))
      return chunk.usage ?? null
    } catch {
      return null
    }
  })
  .filter(Boolean)
  .at(-1)
note("chat turn", {
  model: requested,
  elapsedMs: Date.now() - began,
  status: response.status,
  chunks: chunks.length,
  text: text.slice(0, 200),
  usage: usageLine ?? null,
  costFromStream: usageLine?.cost ?? null,
  loggedCost: logs.find((entry) => /turn cost/.test(entry.message))?.message ?? null,
})

// 5. The allowance as magpie's usage hook answers it, and the same three windows
// from the response headers the turn carried.
const usage = await plugin.auth.usage(getAuth)
note("allowance", usage)

// 6. A Claude model: a working stream, or the vendor's refusal, never a blank one.
// The catalog's own Claude entries when the plan has them; otherwise a Claude id
// the vendor knows, to see what a plan without Claude is answered.
const claudeId = Object.keys(models).find((id) => id.includes("claude")) ?? "claude-sonnet-5-5"
{
  const claudeLoader = await plugin.auth.loader(getAuth)
  const answer = await claudeLoader.fetch(`${origin}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: claudeId,
      max_tokens: 64,
      messages: [{ role: "user", content: "Say hi in one word." }],
      stream: true,
    }),
  })
  const body = await answer.text()
  note("claude model", {
    model: claudeId,
    status: answer.status,
    signInHeader: answer.headers.get("x-magpie-sign-in"),
    streamed: body.includes("message_stop"),
    body: body.slice(0, 300),
    firstEvent: body.split("\n").find((line) => line.startsWith("data:"))?.slice(0, 220) ?? null,
  })
}

// 7. The icon magpie would fetch: public, https, an image, under a mebibyte.
const iconResponse = await fetch("https://ccode.si/favicon.svg", { headers: { accept: "image/*" } })
const iconBytes = new Uint8Array(await iconResponse.arrayBuffer())
note("icon", {
  url: "https://ccode.si/favicon.svg",
  status: iconResponse.status,
  contentType: iconResponse.headers.get("content-type"),
  bytes: iconBytes.length,
  sniffsAsSvg: new TextDecoder().decode(iconBytes.slice(0, 1024)).toLowerCase().includes("<svg"),
})

await Bun.write(`${import.meta.dir}/../.live-report.json`, JSON.stringify(out, null, 2))
console.log("\nreport written to .live-report.json")
