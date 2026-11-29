// Test scaffolding: the plugin wired to a stand-in CCode origin, and a client
// that keeps sign-ins the way magpie's host does.
import { CCodePlugin } from "../index.mjs"
import { standIn } from "./standin.mjs"

export const account = {
  type: "api",
  key: "key-fixture",
  metadata: { uid: "uid-fixture", accountId: "acc-fixture", prefix: "sk-lg-…", plan: "free", concurrency: 4 },
}

// fakeClient keeps what the plugin stores and answers get like magpie's host:
// the stored credential when there is one, so a settled allowance or plan is
// visible to the next call.
export function fakeClient(auth = {}) {
  const stored = { ...auth }
  const logs = []
  return {
    stored,
    logs,
    client: {
      auth: {
        async set({ path, body }) {
          stored[path.id] = body
          return { data: true }
        },
        async remove({ path }) {
          delete stored[path.id]
          return { data: true }
        },
        async get({ path }) {
          return { data: stored[path.id] }
        },
      },
      app: {
        async log({ body }) {
          logs.push(body)
          return { data: true }
        },
      },
    },
  }
}

export async function pluginFor(origin, { auth = account, options = {} } = {}) {
  const store = fakeClient({ ccode: auth })
  const plugin = await CCodePlugin({ client: store.client }, { apiBaseUrl: origin, ...options })
  return { plugin, getAuth: async () => store.stored["ccode"], store }
}

export async function withStandIn(run, options) {
  const stand = standIn(options)
  const origin = await stand.listen()
  try {
    await run({ stand, origin })
  } finally {
    await stand.close()
  }
}

// waitFor is how a test sees work the plugin started in the background.
export async function waitFor(check, { timeoutMs = 4000, what = "the expected call" } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((done) => setTimeout(done, 10))
  }
}
