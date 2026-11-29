import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { signIn } from "../src/auth.mjs"
import { createApi } from "../src/api.mjs"
import { pluginFor } from "./helpers.mjs"
import { standIn } from "./standin.mjs"

const KEY = "key-fixture-alpha"

async function attempt(origin, key = KEY) {
  const { plugin, store } = await pluginFor(origin)
  const method = plugin.auth.methods[0]
  return { result: await method.authorize({ key }, {}), method, store }
}

test("a good key is checked against the catalog with the app's user agent, and stored as magpie's api account", async () => {
  const stand = standIn()
  const origin = await stand.listen()
  try {
    const { result, method } = await attempt(origin)
    expect(result.type).toBe("success")
    expect(result.key).toBe(KEY)
    expect(result.metadata.uid).toBe(createHash("sha256").update(KEY).digest("hex"))
    expect(result.metadata.accountId).toBe("6065020b-ef7e-4408-a339-2978a30322b1")
    expect(result.metadata.prefix).toBe("sk-lg-…")
    expect(result.metadata.plan).toBe("free")
    expect(result.metadata.concurrency).toBe(4)
    // nothing install-scoped is minted: CCode's model path carries no such id
    expect(result.metadata.installId).toBeUndefined()

    // the key check is the catalog endpoint, presented as CCode's own app
    const sent = stand.requests.find((request) => request.path === "/v1/models")
    expect(sent.headers["authorization"]).toBe(`Bearer ${KEY}`)
    expect(sent.headers["user-agent"]).toBe("Bun/1.4.2")
    expect(method.type).toBe("api")
  } finally {
    await stand.close()
  }
})

test("a key the vendor refuses is refused inline, in words a person can act on", async () => {
  for (const [status, message] of [
    [401, /CCode rejected that API key: Invalid or expired API key\. Create or copy a key at ccode\.si/],
    [403, /plan_required.*paid plan/],
    [500, /CCode is having trouble answering its key check \(HTTP 500/],
  ]) {
    const stand = standIn({ modelsStatus: status })
    const origin = await stand.listen()
    try {
      const { result } = await attempt(origin)
      expect(result.type).toBe("failed")
      expect(result.error).toMatch(message)
      expect(result.error.length).toBeLessThanOrEqual(500)
    } finally {
      await stand.close()
    }
  }
})

test("an empty catalog is named for the app-only gate it means", async () => {
  const gate = standIn({ catalog: { object: "list", data: [] } })
  const gateOrigin = await gate.listen()
  try {
    const { result } = await attempt(gateOrigin)
    expect(result.type).toBe("failed")
    expect(result.error).toMatch(/no models for this key/)
  } finally {
    await gate.close()
  }
})

test("an unreachable vendor is a human sentence, not a stack trace", async () => {
  const { result } = await attempt("http://127.0.0.1:1")
  expect(result.type).toBe("failed")
  expect(result.error).toMatch(/CCode could not be reached|CCode did not answer/)
})

test("the same key always lands on the same account, and another key on another", async () => {
  const api = createApi({ origin: "https://api.ccode.si" })
  const fetchImpl = async () =>
    Response.json({ object: "list", data: [{ id: "glm-5.3-flash", display_name: "GLM 5.3 Flash", context_window: 1000, max_output_tokens: 100 }] })
  const withFetch = createApi({ origin: "https://api.ccode.si", fetchImpl })
  const once = await signIn({ api: withFetch, apiKey: KEY, userAgent: "Bun/1.4.2" })
  const again = await signIn({ api: withFetch, apiKey: KEY, userAgent: "Bun/1.4.2" })
  const other = await signIn({ api: withFetch, apiKey: "key-fixture-beta", userAgent: "Bun/1.4.2" })
  expect(once.metadata.uid).toBe(again.metadata.uid)
  expect(other.metadata.uid).not.toBe(once.metadata.uid)
  // with no /v1/key answer the account id is the key's own digest
  expect(once.metadata.accountId).toBe(once.metadata.uid)
  expect(api.apiOrigin).toBe("https://api.ccode.si")
})

test("a vendor 502 during the key check is asked again, and a good key then signs in", async () => {
  const stand = standIn({ modelsStatus: 200 })
  let calls = 0
  // the vendor's proxy fails the first two attempts the way it does on the wire
  stand.state.catalog = () => {
    calls += 1
    if (calls < 3) return { status: 502, body: "" }
    return { status: 200, body: { object: "list", data: [{ id: "glm-5.3-flash", display_name: "GLM 5.3 Flash", context_window: 1000, max_output_tokens: 100 }] } }
  }
  const origin = await stand.listen()
  try {
    const { result } = await attempt(origin)
    expect(result.type).toBe("success")
    expect(calls).toBe(3)
  } finally {
    await stand.close()
  }
})

test("a vendor 502 that survives the retries is reported as CCode's trouble, not a bad key", async () => {
  const stand = standIn({ modelsStatus: 502 })
  const origin = await stand.listen()
  try {
    const { result } = await attempt(origin)
    expect(result.type).toBe("failed")
    expect(result.error).toMatch(/having trouble answering its key check \(HTTP 502, asked 3 times\)/)
    expect(result.error).toMatch(/not this key/)
    expect(stand.requests.filter((request) => request.path === "/v1/models")).toHaveLength(3)
  } finally {
    await stand.close()
  }
})

test("the key prompt refuses an empty key or one with spaces before anything is sent", async () => {
  const stand = standIn()
  const origin = await stand.listen()
  try {
    const { plugin } = await pluginFor(origin)
    const validate = plugin.auth.methods[0].prompts[0].validate
    expect(validate("")).toMatch(/Paste the CCode API key/)
    expect(validate("  ")).toMatch(/Paste the CCode API key/)
    expect(validate("sk-abc def")).toMatch(/no spaces/)
    expect(validate("sk-abcdefgh")).toBeUndefined()
    expect(stand.requests).toHaveLength(0)
  } finally {
    await stand.close()
  }
})
