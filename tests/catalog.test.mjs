import { expect, test } from "bun:test"
import {
  CHAT_NPM,
  COLD_START_MODELS,
  MESSAGES_NPM,
  coldStartModels,
  createCatalog,
  decodeModels,
  isClaude,
  magpieModel,
  npmFor,
} from "../src/catalog.mjs"
import { account, pluginFor } from "./helpers.mjs"
import { defaultCatalog, standIn } from "./standin.mjs"

test("the catalog is read as CCode serves it, with its prices and its reasoning levels", () => {
  const [flash, glm, , claude] = decodeModels(defaultCatalog())
  expect(flash.id).toBe("glm-5.3-flash")
  expect(flash.name).toBe("GLM 5.3 Flash")
  expect(flash.contextWindow).toBe(1048576)
  expect(flash.maxTokens).toBe(943717)
  expect(flash.pricing).toEqual({ input: 0.15, output: 0.5, cache_read: 0.03, cache_write: null })
  expect(flash.efforts).toEqual([])
  expect(glm.efforts).toEqual(["off", "low", "max"])
  expect(claude.efforts).toEqual(["low", "medium", "high", "max"])
})

test("a catalog that breaks a rule is refused whole rather than half-read", () => {
  const broken = (patch) => {
    const catalog = defaultCatalog()
    Object.assign(catalog.data[0], patch)
    return catalog
  }
  expect(() => decodeModels({ data: [] })).toThrow(/no models for this key/)
  expect(() => decodeModels({})).toThrow(/can't read/)
  expect(() => decodeModels(broken({ id: "has space" }))).toThrow(/no usable id/)
  expect(() => decodeModels(broken({ context_window: 0 }))).toThrow(/context or output limit/)
  expect(() => decodeModels(broken({ max_output_tokens: 2_000_000 }))).toThrow(/context or output limit/)
  expect(() => decodeModels(broken({ pricing: { input: "free" } }))).toThrow(/price/)
  const duplicated = defaultCatalog()
  duplicated.data.push({ ...duplicated.data[0] })
  expect(() => decodeModels(duplicated)).toThrow(/listed twice/)
})

test("an empty catalog says what it means: the app-only door, not a broken list", () => {
  const failure = (() => {
    try {
      decodeModels({ object: "list", data: [] })
    } catch (error) {
      return error
    }
  })()
  expect(failure.status).toBe(403)
  expect(failure.message).toMatch(/Free-plan key/)
})

test("a model is mapped to magpie's shape with its own prices, limits and reasoning variants", () => {
  const [flash, glm, kimi, claude] = decodeModels(defaultCatalog())

  const flashModel = magpieModel(flash, { base: "https://api.ccode.si/v1" })
  expect(flashModel.providerID).toBe("ccode")
  expect(flashModel.api).toEqual({ id: "glm-5.3-flash", url: "https://api.ccode.si/v1", npm: CHAT_NPM })
  expect(flashModel.cost).toEqual({ input: 0.15, output: 0.5, cache: { read: 0.03, write: 0 } })
  expect(flashModel.limit).toEqual({ context: 1048576, output: 943717 })
  expect(flashModel.capabilities.reasoning).toBe(false)
  expect(flashModel.variants).toEqual({})
  expect(flashModel.free).toBe(false)

  const glmModel = magpieModel(glm, { base: "https://api.ccode.si/v1" })
  expect(glmModel.capabilities.reasoning).toBe(true)
  // "none" is a real effort level, so it is offered as the off switch the rest
  // of magpie names that way
  expect(glmModel.variants).toEqual({
    off: { reasoningEffort: "none" },
    low: { reasoningEffort: "low" },
    max: { reasoningEffort: "max" },
  })
  expect(kimiModelName(kimi)).toBe("Kimi K3.1 Pro Free")

  const claudeModel = magpieModel(claude, { base: "https://api.ccode.si/v1" })
  expect(claudeModel.api.npm).toBe(MESSAGES_NPM)
  expect(claudeModel.free).toBe(false)
  expect(flashModel.capabilities.attachment).toBe(true)
})

function kimiModelName(model) {
  return magpieModel(model, { base: "https://api.ccode.si/v1" }).name
}

test("the wire format is decided by the model's name alone, as the app decides it", () => {
  expect(isClaude("claude-sonnet-5-5")).toBe(true)
  expect(isClaude("claude-opus-5-5")).toBe(true)
  expect(isClaude("vendor/claude-haiku-4-5")).toBe(true)
  expect(isClaude("glm-5.3")).toBe(false)
  expect(isClaude("gpt-6.2-sol")).toBe(false)
  expect(npmFor("claude-sonnet-5-5")).toBe("@ai-sdk/anthropic")
  expect(npmFor("glm-5.3")).toBe("@ai-sdk/openai-compatible")
})

test("the cold start is one honest model, not a padded list", () => {
  expect(COLD_START_MODELS).toHaveLength(1)
  expect(COLD_START_MODELS[0].id).toBe("glm-5.3-flash")
  const models = coldStartModels({ base: "https://api.ccode.si/v1" })
  expect(Object.keys(models)).toEqual(["glm-5.3-flash"])
  expect(models["glm-5.3-flash"].provider).toEqual({ api: "https://api.ccode.si/v1" })
  expect(models["glm-5.3-flash"].limit).toEqual({ context: 1048576, output: 943717 })
})

test("the catalog read keeps the last good list and says it fell back", async () => {
  const stand = standIn()
  const origin = await stand.listen()
  try {
    const requestHeaders = async () => new Headers({ authorization: "Bearer key-fixture", "user-agent": "Bun/1.4.2" })
    const { createApi } = await import("../src/api.mjs")
    const catalog = createCatalog({ api: createApi({ origin }), requestHeaders })
    const first = await catalog.list({ auth: account, instanceId: "x" })
    expect(first.models).toHaveLength(4)
    expect(first.fellBack).toBe(false)

    stand.state.modelsStatus = 500
    const second = await catalog.list({ auth: account, instanceId: "x" })
    expect(second.fellBack).toBe(true)
    expect(second.models).toHaveLength(4)
  } finally {
    await stand.close()
  }
})

test("a catalog refused as the sign-in's is thrown for magpie to mark the account", async () => {
  const stand = standIn({ modelsStatus: 401 })
  const origin = await stand.listen()
  try {
    const { plugin, getAuth } = await pluginFor(origin)
    const failure = await plugin.provider.models({ models: {} }, { auth: await getAuth() }).then(
      () => null,
      (error) => error,
    )
    expect(failure?.signIn).toBe("expired")
  } finally {
    await stand.close()
  }
})
