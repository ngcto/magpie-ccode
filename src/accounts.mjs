// Per-account state: the allowance the last answers reported and the account's
// share of CCode's concurrent-request limit. Nothing here identifies the machine:
// CCode's model path carries no install id, and this plugin mints none.
import { createHash } from "node:crypto"
import { mergeSnapshot } from "./usage.mjs"

// accountDigest is the account's identity for magpie's own de-duplication: a
// re-sign-in with the same key replaces the account instead of adding one.
export function accountDigest(apiKey) {
  return createHash("sha256").update(String(apiKey)).digest("hex")
}

// how long the recorded allowance is trusted before it is written back: every
// model answer carries fresh numbers, and rewriting the credential file on each
// one would be a write per turn.
const PERSIST_EVERY_MS = 300000

// createSlots is an account's concurrent-request allowance, counted rather than
// single: CCode serves 4 at once on a Free plan and 8 on a paid one, and a
// request over that is refused with 429 concurrency_limit_exceeded. A waiter
// that is cancelled steps out of line without releasing someone else's slot.
export function createSlots() {
  const rooms = new Map()
  function roomOf(key) {
    let room = rooms.get(key)
    if (!room) {
      room = { active: 0, waiters: [] }
      rooms.set(key, room)
    }
    return room
  }
  function release(key) {
    const room = rooms.get(key)
    if (!room) return
    room.active = Math.max(0, room.active - 1)
    const next = room.waiters.shift()
    if (next) next.take()
    else if (room.active === 0) rooms.delete(key)
  }
  return {
    async acquire(key, capacity, signal) {
      signal?.throwIfAborted()
      const room = roomOf(key)
      if (room.active < Math.max(1, capacity)) {
        room.active += 1
        return () => release(key)
      }
      await new Promise((resolve, reject) => {
        const waiter = {
          take: () => {
            signal?.removeEventListener("abort", stop)
            resolve()
          },
        }
        const stop = () => {
          const at = room.waiters.indexOf(waiter)
          if (at >= 0) room.waiters.splice(at, 1)
          reject(signal?.reason ?? new Error("cancelled"))
        }
        signal?.addEventListener("abort", stop, { once: true })
        room.waiters.push(waiter)
      })
      room.active += 1
      return () => release(key)
    },
  }
}

function keptString(value) {
  return typeof value === "string" && value ? value : null
}

function keptTime(value) {
  const at = Date.parse(value ?? "")
  return Number.isFinite(at) ? at : -Infinity
}

// createAccounts keeps one state per credential, keyed by the digest of its key
// so the key is never a map key.
export function createAccounts({ now = Date.now, save } = {}) {
  const states = new Map()

  function stateOf(auth) {
    const uid = accountDigest(auth.key)
    let state = states.get(uid)
    if (state) return state
    const md = auth?.metadata ?? {}
    state = {
      uid,
      limits: md.limits && typeof md.limits === "object" && !Array.isArray(md.limits) ? { ...md.limits } : {},
      limitsAt: keptTime(md.limitsAt),
      concurrency: Number.isSafeInteger(md.concurrency) && md.concurrency > 0 ? md.concurrency : 4,
      plan: keptString(md.plan),
    }
    states.set(uid, state)
    return state
  }

  // build is the credential with this account's state beside it. Every key the
  // state owns is written, so a value the vendor withdrew is dropped rather than
  // left looking current.
  function build(auth, state) {
    return {
      ...auth,
      metadata: {
        ...(auth?.metadata ?? {}),
        uid: state.uid,
        ...(state.plan ? { plan: state.plan } : {}),
        limits: Object.keys(state.limits).length > 0 ? state.limits : undefined,
        limitsAt: state.limitsAt > 0 ? new Date(state.limitsAt).toISOString() : undefined,
        concurrency: state.concurrency,
      },
    }
  }

  async function persist(state, auth) {
    if (typeof save !== "function" || !auth) return
    await save(build(auth, state), auth)
  }

  return {
    state: stateOf,
    build,

    // remember takes what an answer said about the allowance, and writes it back
    // at most every few minutes: the numbers move on every turn, the file does
    // not need to.
    async remember(state, auth, { limits, snapshot, plan, concurrency } = {}) {
      if (limits) state.limits = { ...state.limits, ...limits }
      if (snapshot) state.limits = mergeSnapshot(state.limits, snapshot)
      if (typeof plan === "string" && plan) state.plan = plan
      if (Number.isSafeInteger(concurrency) && concurrency > 0) state.concurrency = concurrency
      if (!limits && !snapshot) return
      const due = now() - state.limitsAt > PERSIST_EVERY_MS
      state.limitsAt = now()
      if (due) await persist(state, auth)
    },

    // settle writes the state as it now stands: an allowance read, a plan.
    async settle(state, auth) {
      await persist(state, auth)
    },
  }
}
