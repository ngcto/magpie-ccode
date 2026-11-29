import { expect, test } from "bun:test"
import { DEFAULT_USER_AGENT, apiHeaders, modelHeaders, userAgentOf } from "../src/headers.mjs"
import { pluginFor } from "./helpers.mjs"
import { standIn } from "./standin.mjs"

test("the app's own user agent is the default, and a value the vendor would refuse is refused here", () => {
  expect(userAgentOf(undefined)).toBe(DEFAULT_USER_AGENT)
  expect(DEFAULT_USER_AGENT).toBe("Bun/1.4.2")
  expect(userAgentOf({ userAgent: "  Bun/9.9.9 " })).toBe("Bun/9.9.9")
  // the vendor's match is a case-sensitive prefix on "Bun/", so these are the
  // values that would turn a working key into 403 plan_required and no models
  for (const bad of ["bun/1.4.2", "Bun", "Bun 1.4.2", "Mozilla/5.0 Bun/1.4.2", "", "  "]) {
    expect(() => userAgentOf({ userAgent: bad })).toThrow(/must start with "Bun\/"/)
  }
})

test("the API header set is the credential and the app's user agent, and nothing else", () => {
  const headers = apiHeaders({ apiKey: "k-1", userAgent: "Bun/1.4.2" })
  expect([...headers.keys()].sort()).toEqual(["authorization", "user-agent"])
  expect(headers.get("authorization")).toBe("Bearer k-1")
})

test("a model request carries the app's four headers plus the Anthropic version only on /messages", () => {
  const chat = modelHeaders({ apiKey: "k-1", userAgent: "Bun/1.4.2" })
  expect([...chat.keys()].sort()).toEqual(["accept", "authorization", "content-type", "user-agent"])
  expect(chat.get("accept")).toBe("text/event-stream")
  expect(chat.get("authorization")).toBe("Bearer k-1")
  // the app never sends x-api-key on either path, not even for Claude
  expect(chat.get("x-api-key")).toBeNull()

  const messages = modelHeaders({ apiKey: "k-1", userAgent: "Bun/1.4.2", messages: true })
  expect(messages.get("anthropic-version")).toBe("2023-06-01")
  expect(messages.get("x-api-key")).toBeNull()
})

test("on the wire: the chat path carries no Anthropic version and no SDK header", async () => {
  const stand = standIn()
  const origin = await stand.listen()
  try {
    const { plugin, getAuth } = await pluginFor(origin)
    const loader = await plugin.auth.loader(getAuth)
    const response = await loader.fetch(`${origin}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "glm-5.3-flash", messages: [] }),
      headers: { "x-ai-sdk-internal": "not-ccode" },
    })
    await response.text()
    const sent = stand.requests.find((request) => request.path === "/v1/chat/completions")
    expect(sent.headers["authorization"]).toBe("Bearer key-fixture")
    expect(sent.headers["user-agent"]).toBe("Bun/1.4.2")
    expect(sent.headers["content-type"]).toBe("application/json")
    expect(sent.headers["accept"]).toBe("text/event-stream")
    expect(sent.headers["anthropic-version"]).toBeUndefined()
    expect(sent.headers["x-api-key"]).toBeUndefined()
    expect(sent.headers["x-ai-sdk-internal"]).toBeUndefined()
  } finally {
    await stand.close()
  }
})

test("a plugin option changes the user agent, and the same key then presents as another Bun version", async () => {
  const stand = standIn()
  const origin = await stand.listen()
  try {
    const { plugin, getAuth } = await pluginFor(origin, { options: { userAgent: "Bun/9.9.9" } })
    const models = await plugin.provider.models({ models: {} }, { auth: await getAuth() })
    expect(Object.keys(models)).toContain("glm-5.3-flash")
    expect(stand.requests.find((request) => request.path === "/v1/models").headers["user-agent"]).toBe("Bun/9.9.9")
  } finally {
    await stand.close()
  }
})
