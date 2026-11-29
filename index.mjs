import { checkOrigin, createApi, resolveOrigin } from "./src/api.mjs"
import { createAccounts, createSlots } from "./src/accounts.mjs"
import { signIn } from "./src/auth.mjs"
import { CHAT_NPM, COLD_START_MODELS, PROVIDER_ID, PROVIDER_NAME, coldStartModels, createCatalog, magpieModel } from "./src/catalog.mjs"
import { apiHeaders, userAgentOf } from "./src/headers.mjs"
import { limitsOf, snapshotOf, usageError, usageOf } from "./src/usage.mjs"
import { createTransport, signInOf } from "./src/wire.mjs"

function messageOf(error) {
  if (error instanceof Error && error.message) return error.message.slice(0, 500)
  return "CCode could not finish the sign-in."
}

export const CCodePlugin = async (input = {}, options = {}) => {
  const { client } = input
  const origin = resolveOrigin(options?.apiBaseUrl ?? process.env.CCODE_API_URL)
  checkOrigin(origin)
  const api = createApi({ origin })
  const userAgent = userAgentOf(options)
  const accounts = createAccounts({
    save: async (auth) => {
      try {
        await client?.auth?.set?.({ path: { id: PROVIDER_ID }, body: auth })
      } catch {
        // a host that refuses the write leaves this process' state in memory,
        // which is still one allowance and one concurrency count per account
      }
    },
  })
  const slots = createSlots()

  const catalog = createCatalog({
    api,
    requestHeaders: async ({ auth }) => apiHeaders({ apiKey: auth.key, userAgent }),
  })

  function transportFor(auth, state) {
    return createTransport({
      api,
      apiKey: auth.key,
      userAgent,
      slots,
      slotKey: state.uid,
      capacity: () => state.concurrency,
      // Every model answer carries this account's dollars left in its headers.
      // That is the allowance the request path knows about, and it is kept here
      // because magpie's scheduled check-in is off for a plugin id it doesn't
      // hard-code: the request path is what keeps Smart routing fresh.
      onHeaders: (headers) => {
        const snapshot = snapshotOf(headers)
        if (Object.keys(snapshot).length > 0) void accounts.remember(state, auth, { snapshot }).catch(() => {})
      },
      // The cost of the turn as CCode reported it, read from the stream that ends
      // the turn: no second request is made to learn what a call cost.
      // A vendor-side failure that is being asked again is worth one line: it
      // explains a slow turn without the agent ever seeing an error.
      onRetry: logRetry,
      onCost: (cost) => {
        if (cost === null) return
        Promise.resolve(
          client?.app?.log?.({
            body: { service: "ccode", level: "info", message: `${auth.metadata?.prefix ?? "ccode"} turn cost $${cost}` },
          }),
        ).catch(() => {})
      },
    })
  }

  // logRetry says when the vendor's proxy refused a read and it is being asked
  // again, so a slow sign-in or a slow allowance read explains itself.
  function logRetry({ status, attempt, waitMs }) {
    Promise.resolve(
      client?.app?.log?.({
        body: {
          service: "ccode",
          level: "warn",
          message: `CCode answered ${status}; asking again in ${waitMs} ms (attempt ${attempt + 1}).`,
        },
      }),
    ).catch(() => {})
  }

  const methods = [
    {
      type: "api",
      label: "CCode API key",
      prompts: [
        {
          type: "password",
          key: "key",
          message: "CCode API key (ccode.si → API keys)",
          placeholder: "sk-…",
          validate: (value) => {
            const key = typeof value === "string" ? value.trim() : ""
            if (!key) return "Paste the CCode API key from ccode.si → API keys."
            if (!/^[\x21-\x7e]{8,512}$/.test(key)) return "That does not look like a CCode API key: copy the whole key, with no spaces."
            return undefined
          },
        },
      ],
      // The key is checked with the app's own key check. A refusal is the
      // vendor's sentence plus what to do about it, shown in the sign-in where
      // the key was typed.
      authorize: async (inputs, { signal } = {}) => {
        try {
          const result = await signIn({ api, apiKey: inputs?.key, userAgent, signal, onRetry: logRetry })
          return { type: "success", key: result.key, metadata: result.metadata }
        } catch (error) {
          return { type: "failed", error: messageOf(error) }
        }
      },
    },
  ]

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      // Fields are filled in one at a time rather than the whole entry: a
      // provider magpie seeded from models.dev keeps what it has, and still gets
      // this plugin's npm, API base and cold-start model where it has none.
      const provider = (cfg.provider[PROVIDER_ID] ??= {})
      provider.name ??= PROVIDER_NAME
      provider.npm ??= CHAT_NPM
      provider.api ??= api.baseURL
      if (!provider.models || Object.keys(provider.models).length === 0) provider.models = coldStartModels({ base: api.baseURL })
    },

    auth: {
      provider: PROVIDER_ID,
      methods,

      loader: async (getAuth) => {
        const auth = await getAuth()
        if (auth?.type !== "api" || typeof auth.key !== "string" || !auth.key) return {}
        const state = accounts.state(auth)
        return { baseURL: api.baseURL, fetch: transportFor(auth, state) }
      },

      // The three windows come from /v1/key and /v1/limits; when that read fails,
      // the dollars left and the reset instants this process recorded from model
      // answers are the answer, and a window nothing is known about is omitted
      // rather than reported as empty.
      usage: async (getAuth) => {
        const auth = await getAuth()
        if (auth?.type !== "api" || !auth.key) return {}
        const state = accounts.state(auth)
        const headers = apiHeaders({ apiKey: auth.key, userAgent })
        const [keyRead, limitsRead] = await Promise.allSettled([
          api.json(`${api.baseURL}/key`, { headers, timeoutMs: 20000 }),
          api.json(`${api.baseURL}/limits`, { headers, timeoutMs: 20000 }),
        ])
        const info = keyRead.status === "fulfilled" ? keyRead.value : undefined
        const limits = limitsRead.status === "fulfilled" ? limitsRead.value : undefined
        const plan = limits?.plan ?? info?.plan ?? state.plan
        if (limits) {
          await accounts.remember(state, auth, {
            limits: limitsOf(limits),
            plan,
            concurrency: info?.rate_limits?.concurrent_requests,
          })
        }
        const user = auth.metadata?.prefix
        // a dead key is the read's answer whichever endpoint said so
        if (keyRead.status === "rejected" && signInOf(keyRead.reason?.status, keyRead.reason?.body) === "expired") {
          return usageError(keyRead.reason, { snapshot: state.limits, plan, user })
        }
        if (limits) return usageOf({ limits, snapshot: state.limits, plan, user })
        if (limitsRead.status === "rejected") return usageError(limitsRead.reason, { snapshot: state.limits, plan, user })
        return usageOf({ snapshot: state.limits, plan, user })
      },
    },

    provider: {
      id: PROVIDER_ID,
      async models(given, { auth } = {}) {
        // Every list this hook answers is marked when it is a fallback rather
        // than the vendor's own, so magpie says it is old instead of presenting
        // it as the account's.
        const fellBack = (models) => {
          models[Symbol.for("magpie.fellBack")] = true
          return models
        }
        const listed = (models) => Object.fromEntries(models.map((model) => [model.id, magpieModel(model, { base: api.baseURL })]))
        // A list that couldn't be read keeps the models magpie had; with none,
        // the last list this process read is what can be stood behind, and with
        // neither, the cold start.
        const fallback = (uid) => {
          const kept = Object.entries(given?.models ?? {})
          if (kept.length === 0) return fellBack(listed(catalog.known(uid)?.models ?? COLD_START_MODELS))
          return fellBack(Object.fromEntries(kept.map(([id, model]) => [id, { ...model, id, providerID: PROVIDER_ID }])))
        }
        if (auth?.type !== "api" || !auth.key) return fellBack(listed(COLD_START_MODELS))
        const state = accounts.state(auth)
        try {
          const { models, fellBack: stale } = await catalog.list({ auth, instanceId: state.uid })
          if (stale) return fallback(state.uid)
          return listed(models)
        } catch (error) {
          if (error?.signIn === "expired" || signInOf(error?.status, error?.body) === "expired") throw error
          return fallback(state.uid)
        }
      },
    },
  }
}
