// The model catalog: CCode's own `/v1/models` answer, validated, and mapped to
// the shape magpie's provider hook lists.
import { CCodeError, expired, record } from "./api.mjs"
import { signInOf } from "./wire.mjs"

export const PROVIDER_ID = "ccode"
export const PROVIDER_NAME = "CCode"

// Which AI SDK package speaks a model's wire format. It is decided by name
// alone, exactly as the app decides it (`mixedFormat` + a `claude-` test), and
// it is what makes magpie build an Anthropic body for one family and an OpenAI
// body for everything else.
export const CHAT_NPM = "@ai-sdk/openai-compatible"
export const MESSAGES_NPM = "@ai-sdk/anthropic"

export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
export const REASONING_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"]
const MODEL_LIMIT = 500

// COLD_START_MODELS is the one model this plugin declares before an account has
// read its catalog: the cheapest model CCode serves on both its Free and paid
// plans, with the numbers its own catalog gives it. It is a cold start, not a
// list — adding to it would be inventing models nobody fetched.
export const COLD_START_MODELS = [
  {
    id: "glm-5.3-flash",
    name: "GLM 5.3 Flash",
    contextWindow: 1048576,
    maxTokens: 943717,
    pricing: { input: 0.15, output: 0.5, cache_read: 0.03, cache_write: null },
    efforts: [],
  },
]

// isClaude is the app's own format test: `/(^|\/)claude-/i`.
export function isClaude(modelId) {
  return /(^|\/)claude-/i.test(String(modelId ?? ""))
}

export function npmFor(modelId) {
  return isClaude(modelId) ? MESSAGES_NPM : CHAT_NPM
}

function invalid(detail) {
  return new CCodeError(502, `CCode returned a model catalog this plugin can't read${detail ? `: ${detail}` : "."}`, "ccode_catalog_invalid")
}

function positive(value) {
  return Number.isSafeInteger(value) && value > 0
}

function price(value) {
  if (value === null || value === undefined) return null
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

function decodePricing(value, id) {
  if (value === null || value === undefined) return { input: null, output: null, cache_read: null, cache_write: null }
  const pricing = record(value)
  if (!pricing) throw invalid(`${id}'s pricing is not an object`)
  const out = {}
  for (const key of ["input", "output", "cache_read", "cache_write"]) {
    const amount = price(pricing[key])
    if (amount === undefined) throw invalid(`${id}'s ${key} price is not a number of dollars`)
    out[key] = amount
  }
  return out
}

// decodeEfforts is `capabilities.reasoning.efforts` as the effort levels
// magpie knows, plus "off" when the model takes "none" as a real level. A level
// magpie has no name for is dropped rather than invented into one.
function decodeEfforts(value, id) {
  if (value === null || value === undefined) return []
  const reasoning = record(value)
  if (!reasoning) throw invalid(`${id}'s reasoning capabilities are not an object`)
  const efforts = reasoning.efforts
  if (efforts === null || efforts === undefined) return []
  if (!Array.isArray(efforts)) throw invalid(`${id}'s reasoning efforts are not a list`)
  const levels = []
  for (const effort of efforts) {
    if (typeof effort !== "string") throw invalid(`${id}'s reasoning efforts are not names`)
    if (REASONING_LEVELS.includes(effort) && !levels.includes(effort)) levels.push(effort)
  }
  // `modes: ["none", …]` is CCode saying "none" is a real level, not the absence
  // of reasoning; magpie names that level "off".
  if (Array.isArray(reasoning.modes) && reasoning.modes.includes("none") && levels.length > 0) levels.unshift("off")
  return levels
}

// decodeModels is CCode's catalog, refusal for refusal: a list that breaks a
// rule is refused whole rather than half-read. An empty list is refused with
// the vendor's own explanation, because that is exactly what a Free-plan key
// that isn't presented as the app gets — saying "invalid catalog" would hide the
// one fact that explains it.
export function decodeModels(payload) {
  const list = record(payload)?.data
  if (!Array.isArray(list)) throw invalid("there is no list of models")
  if (list.length === 0) {
    throw new CCodeError(
      403,
      "CCode returned no models for this key. That is what it answers a Free-plan key presented by a client that is not its own app with; check the plan at ccode.si, or try another key.",
      "ccode_empty_catalog",
    )
  }
  if (list.length > MODEL_LIMIT) throw invalid(`there are ${list.length} models`)
  const ids = new Set()
  const models = []
  for (const item of list) {
    const m = record(item)
    if (!m || typeof m.id !== "string" || !ID_PATTERN.test(m.id)) throw invalid("a model has no usable id")
    if (ids.has(m.id)) throw invalid(`${m.id} is listed twice`)
    if (!positive(m.context_window) || !positive(m.max_output_tokens) || m.max_output_tokens > m.context_window) {
      throw invalid(`${m.id}'s context or output limit is missing or impossible`)
    }
    const display = m.display_name
    if (display !== null && display !== undefined && typeof display !== "string") throw invalid(`${m.id}'s name is not text`)
    ids.add(m.id)
    models.push({
      id: m.id,
      name: display && display.trim() ? display.trim().slice(0, 100) : m.id,
      contextWindow: m.context_window,
      maxTokens: m.max_output_tokens,
      pricing: decodePricing(m.pricing, m.id),
      efforts: decodeEfforts(record(m.capabilities)?.reasoning, m.id),
    })
  }
  return models
}

export function isFree(model) {
  return model.pricing.input === 0 && model.pricing.output === 0
}

function dollars(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}

// magpieModel is a catalog entry as magpie's models hook lists it. The prices
// are the vendor's own per-million-token rates, so magpie's ledger prices a turn
// at what CCode charges for it rather than a guess.
export function magpieModel(model, { providerID = PROVIDER_ID, base } = {}) {
  const levels = model.efforts ?? []
  return {
    id: model.id,
    providerID,
    name: model.name,
    api: { id: model.id, url: base, npm: npmFor(model.id) },
    status: "active",
    headers: {},
    options: {},
    cost: {
      input: dollars(model.pricing?.input),
      output: dollars(model.pricing?.output),
      cache: { read: dollars(model.pricing?.cache_read), write: dollars(model.pricing?.cache_write) },
    },
    limit: { context: model.contextWindow, output: model.maxTokens },
    capabilities: {
      temperature: true,
      reasoning: levels.length > 0,
      // CCode's catalog never advertises vision; its docs say images work, so
      // image parts are allowed here and a refusal is what would turn them off.
      attachment: true,
      toolcall: true,
      input: { text: true, image: true, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    release_date: "",
    variants: Object.fromEntries(levels.map((level) => [level, { reasoningEffort: level === "off" ? "none" : level }])),
    free: isFree(model),
  }
}

// coldStartModels are the config hook's models, in magpie's provider-config
// shape, for the moment before an account's catalog has been read.
export function coldStartModels({ base } = {}) {
  return Object.fromEntries(
    COLD_START_MODELS.map((model) => [
      model.id,
      {
        name: model.name,
        limit: { context: model.contextWindow, output: model.maxTokens },
        reasoning: (model.efforts ?? []).length > 0,
        attachment: true,
        tool_call: true,
        modalities: { input: ["text", "image"], output: ["text"] },
        cost: {
          input: dollars(model.pricing?.input),
          output: dollars(model.pricing?.output),
          cache: { read: dollars(model.pricing?.cache_read), write: dollars(model.pricing?.cache_write) },
        },
        ...(base ? { provider: { api: base } } : {}),
      },
    ]),
  )
}

// createCatalog fetches one account's catalog. A read that fails keeps the list
// in hand and says it fell back; only a refusal about the sign-in is thrown for
// magpie to mark the account with.
export function createCatalog({ api, requestHeaders } = {}) {
  const cache = new Map()
  return {
    async list({ auth, instanceId, signal } = {}) {
      const kept = cache.get(instanceId)
      try {
        const headers = await requestHeaders({ auth, instanceId })
        const payload = await api.json(`${api.baseURL}/models`, { headers, signal, timeoutMs: 20000 })
        const models = decodeModels(payload)
        cache.set(instanceId, { models, stale: false })
        return { models, fellBack: false }
      } catch (error) {
        if (error?.signIn === "expired" || signInOf(error?.status, error?.body) === "expired") {
          throw expired("CCode refused this sign-in. Sign in again.")
        }
        if (kept) {
          cache.set(instanceId, { models: kept.models, stale: true })
          return { models: kept.models, fellBack: true }
        }
        throw error
      }
    },

    known(instanceId) {
      return cache.get(instanceId)
    },
  }
}
