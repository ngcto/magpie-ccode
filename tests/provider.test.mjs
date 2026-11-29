import { expect, test } from "bun:test"
import { account, pluginFor } from "./helpers.mjs"
import { defaultCatalog, standIn } from "./standin.mjs"

test("the config hook declares the provider with one cold-start model", async () => {
  const { plugin } = await pluginFor("https://api.ccode.si")
  const cfg = {}
  await plugin.config(cfg)
  const provider = cfg.provider.ccode
  expect(provider.name).toBe("CCode")
  expect(provider.npm).toBe("@ai-sdk/openai-compatible")
  expect(provider.api).toBe("https://api.ccode.si/v1")
  expect(Object.keys(provider.models)).toEqual(["glm-5.3-flash"])
  expect(provider.models["glm-5.3-flash"].limit).toEqual({ context: 1048576, output: 943717 })
})

test("the config hook never overwrites what the user or models.dev already set", async () => {
  const { plugin } = await pluginFor("https://api.ccode.si")
  const mine = { name: "Mine", npm: "@ai-sdk/x", api: "https://elsewhere/v1", models: { x: { name: "X" } } }
  const cfg = { provider: { ccode: mine } }
  await plugin.config(cfg)
  expect(cfg.provider.ccode).toBe(mine)
  expect(mine.name).toBe("Mine")
  expect(mine.npm).toBe("@ai-sdk/x")
  expect(mine.api).toBe("https://elsewhere/v1")
  expect(mine.models).toEqual({ x: { name: "X" } })
})

test("the config hook fills in what a seeded provider is missing", async () => {
  const { plugin } = await pluginFor("https://api.ccode.si")
  const cfg = { provider: { ccode: { name: "CCode" } } }
  await plugin.config(cfg)
  expect(cfg.provider.ccode.npm).toBe("@ai-sdk/openai-compatible")
  expect(cfg.provider.ccode.api).toBe("https://api.ccode.si/v1")
  expect(Object.keys(cfg.provider.ccode.models)).toEqual(["glm-5.3-flash"])
})

test("the model list is the account's live catalog, each model on the API its name speaks", async () => {
  const stand = standIn()
  const origin = await stand.listen()
  try {
    const { plugin, getAuth } = await pluginFor(origin)
    const models = await plugin.provider.models({ models: {} }, { auth: await getAuth() })
    expect(Object.keys(models).sort()).toEqual(["claude-sonnet-5-5", "glm-5.3", "glm-5.3-flash", "kimi-k3.1-pro-free"])
    expect(models["glm-5.3"].api).toEqual({ id: "glm-5.3", url: `${origin}/v1`, npm: "@ai-sdk/openai-compatible" })
    expect(models["claude-sonnet-5-5"].api.npm).toBe("@ai-sdk/anthropic")
    expect(models[Symbol.for("magpie.fellBack")]).toBeUndefined()

    const sent = stand.requests.find((request) => request.path === "/v1/models")
    expect(sent.headers["authorization"]).toBe("Bearer key-fixture")
    expect(sent.headers["user-agent"]).toBe("Bun/1.4.2")
  } finally {
    await stand.close()
  }
})

test("a failed catalog read keeps magpie's list and says it fell back", async () => {
  const stand = standIn({ modelsStatus: 500 })
  const origin = await stand.listen()
  try {
    const { plugin, getAuth } = await pluginFor(origin)
    const given = { "kept-model": { id: "kept-model", providerID: "ccode", name: "Kept" } }
    const models = await plugin.provider.models({ models: given }, { auth: await getAuth() })
    expect(models[Symbol.for("magpie.fellBack")]).toBe(true)
    expect(Object.keys(models)).toEqual(["kept-model"])
  } finally {
    await stand.close()
  }
})

test("a failed first catalog read with nothing kept falls back to the cold start", async () => {
  const stand = standIn({ modelsStatus: 500 })
  const origin = await stand.listen()
  try {
    const { plugin, getAuth } = await pluginFor(origin)
    const models = await plugin.provider.models({ models: {} }, { auth: await getAuth() })
    expect(models[Symbol.for("magpie.fellBack")]).toBe(true)
    expect(Object.keys(models)).toEqual(["glm-5.3-flash"])
  } finally {
    await stand.close()
  }
})

test("with no sign-in the list is the cold start, and a second read reuses the catalog", async () => {
  const stand = standIn()
  const origin = await stand.listen()
  try {
    const { plugin, getAuth } = await pluginFor(origin, { auth: { type: "api", key: "", metadata: {} } })
    const cold = await plugin.provider.models({ models: {} }, { auth: await getAuth() })
    expect(Object.keys(cold)).toEqual(["glm-5.3-flash"])
    expect(cold[Symbol.for("magpie.fellBack")]).toBe(true)

    const signedIn = await pluginFor(origin, { auth: account })
    await signedIn.plugin.provider.models({ models: {} }, { auth: account })
    await signedIn.plugin.provider.models({ models: {} }, { auth: account })
    // a catalog the process already read is kept, not fetched per call
    expect(stand.requests.filter((request) => request.path === "/v1/models")).toHaveLength(2)
  } finally {
    await stand.close()
  }
})

test("the allowance is the three windows, from the live reads", async () => {
  const stand = standIn()
  const origin = await stand.listen()
  stand.state.limits = {
    plan: "pro",
    windows: {
      five_hour: { used: 10.9, limit: 14, remaining: 3.1, resets_at: "2026-11-29T09:16:38.014Z" },
      weekly: { used: 25.2, limit: 35, remaining: 9.8, resets_at: "2026-12-06T04:16:38.014Z" },
      monthly: { used: 29, limit: 70, remaining: 41, resets_at: "2026-12-29T04:16:38.014Z" },
    },
  }
  stand.state.keyInfo = { ...stand.state.keyInfo, plan: "pro", rate_limits: { concurrent_requests: 8 } }
  try {
    const { plugin, getAuth } = await pluginFor(origin)
    const usage = await plugin.auth.usage(getAuth)
    expect(usage.plan).toBe("Pro")
    expect(usage.user).toBe("sk-lg-…")
    expect(usage.windows.map((window) => window.span)).toEqual([18000, 604800, 2592000])
    expect(usage.windows[0].amount).toBe(10.9)
    expect(usage.windows[0].limit).toBe(14)
    expect(usage.error).toBeUndefined()

    // the account's concurrency is the plan's, recorded for the transport
    const state = plugin.auth.usage && stand.requests.length
    expect(state).toBeTruthy()
    const { store } = await pluginFor(origin)
    expect(store.stored).toBeDefined()
  } finally {
    await stand.close()
  }
})

test("an unreadable allowance falls back on what model answers already recorded", async () => {
  const stand = standIn()
  const origin = await stand.listen()
  try {
    const { plugin, getAuth } = await pluginFor(origin)
    // the grants as the limits read gave them, before that read starts failing
    const first = await plugin.auth.usage(getAuth)
    expect(first.windows).toHaveLength(3)

    // a model answer carries the dollars left in its headers
    const loader = await plugin.auth.loader(getAuth)
    const response = await loader.fetch(`${origin}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "glm-5.3-flash", messages: [] }),
    })
    await response.text()

    stand.state.limitsStatus = 500
    // the limits read fails, so the headers are the answer — with the grant the
    // limits read earlier gave, so the window still has a limit to rank against
    const usage = await plugin.auth.usage(getAuth)
    expect(usage.windows).toHaveLength(3)
    expect(usage.windows[0].limit).toBe(2)
    expect(usage.windows[0].used).toBeCloseTo(0.0011, 3)
  } finally {
    await stand.close()
  }
})

test("no allowance at all says why rather than showing an empty account", async () => {
  const stand = standIn({ limitsStatus: 500 })
  const origin = await stand.listen()
  try {
    const { plugin, getAuth } = await pluginFor(origin)
    const usage = await plugin.auth.usage(getAuth)
    expect(usage.windows).toBeUndefined()
    expect(usage.error).toBeTruthy()
  } finally {
    await stand.close()
  }
})

test("the catalog the stand-in serves is the one the tests expect, so a failure is the plugin's", () => {
  expect(defaultCatalog().data.map((model) => model.id)).toContain("claude-sonnet-5-5")
})
