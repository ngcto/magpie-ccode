// The allowance: CCode sells dollars in three rolling windows, and those
// windows are what magpie's Smart (quota-first) strategy ranks accounts on. The
// mapping here is deliberately shape-for-shape with the amount spent, the grant
// and the reset instant, because a window magpie can't read is a window it
// routes as if it knew nothing.
import { record } from "./api.mjs"
import { signInOf } from "./wire.mjs"

// The three windows, with the spans magpie wants in seconds. `unit` is how the
// vendor's own plan table names each one.
export const WINDOWS = [
  { key: "five_hour", name: "5-hour", span: 18000, unit: "5 hours" },
  { key: "weekly", name: "Week", span: 604800, unit: "week" },
  { key: "monthly", name: "Month", span: 2592000, unit: "month" },
]

const PLANS = { free: "Free", starter: "Starter", pro: "Pro", topup: "Credits" }

export function planName(plan) {
  if (typeof plan !== "string" || !plan.trim()) return undefined
  const key = plan.trim().toLowerCase()
  return PLANS[key] ?? key.charAt(0).toUpperCase() + key.slice(1)
}

function amount(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value.trim())) return Number(value.trim())
  return null
}

function timestamp(value) {
  if (typeof value !== "string") return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined
}

function money(value) {
  return `$${value.toFixed(2)}`
}

function round(value) {
  return Number(value.toFixed(6))
}

// windowOf is one window in magpie's shape, or null when the numbers aren't
// known. It is omitted rather than zeroed: a window of 0 reads as a used-up
// account, which would take an account with quota out of the rotation.
export function windowOf(window, source) {
  const limit = amount(source?.limit)
  const remaining = amount(source?.remaining)
  if (limit === null || remaining === null || limit <= 0) return null
  const left = Math.max(0, remaining)
  // an overspent window keeps its real spend, so routing reads it as past 100
  const spent = Math.max(0, limit - remaining)
  const resetsAt = timestamp(source?.resetsAt ?? source?.resets_at)
  return {
    name: window.name,
    amount: round(spent),
    limit: round(limit),
    unit: "USD",
    used: round((spent / limit) * 100),
    span: window.span,
    ...(resetsAt ? { resetsAt } : {}),
    display: `${money(left)} left · ${money(limit)} per ${window.unit}`,
  }
}

// allowanceWindows merges the two places CCode reports the numbers. `/v1/limits`
// is the full answer and wins where it speaks; the per-response
// `x-ccode-limit-*` headers are fresher and fill in what a limits read leaves
// out — a window's reset instant is `null` on an untouched account, and the
// headers carry it.
export function allowanceWindows({ limits, snapshot } = {}) {
  const windows = record(limits)?.windows
  const out = []
  for (const window of WINDOWS) {
    const live = record(windows?.[window.key])
    const kept = record(snapshot?.[window.key])
    if (!live && !kept) continue
    const mapped = windowOf(window, {
      limit: live?.limit ?? kept?.limit,
      remaining: live?.remaining ?? kept?.remaining,
      resetsAt: live?.resets_at ?? kept?.resetsAt,
    })
    if (mapped) out.push(mapped)
  }
  return out
}

// snapshotOf is what the request path records from a model answer's headers:
// dollars left and when the window turns, per window, and nothing invented for a
// window the answer didn't name.
export function snapshotOf(headers) {
  const out = {}
  for (const window of WINDOWS) {
    const name = window.key === "five_hour" ? "5h" : window.key
    const remaining = amount(headers?.get?.(`x-ccode-limit-${name}-remaining`))
    const reset = timestamp(headers?.get?.(`x-ccode-limit-${name}-reset`))
    if (remaining === null && !reset) continue
    out[window.key] = { ...(remaining === null ? {} : { remaining }), ...(reset ? { resetsAt: reset } : {}) }
  }
  return out
}

// limitsOf is `/v1/limits` as the state keeps it: each window's grant and what
// is left, so a later answer that only carries the headers can still say what
// the grant was.
export function limitsOf(payload) {
  const windows = record(payload)?.windows
  const out = {}
  for (const window of WINDOWS) {
    const live = record(windows?.[window.key])
    if (!live) continue
    const limit = amount(live.limit)
    const remaining = amount(live.remaining)
    if (limit === null && remaining === null) continue
    out[window.key] = {
      ...(limit === null ? {} : { limit }),
      ...(remaining === null ? {} : { remaining }),
      ...(timestamp(live.resets_at) ? { resetsAt: timestamp(live.resets_at) } : {}),
    }
  }
  return out
}

// mergeSnapshot folds a model answer's headers into what this account already
// knows: fresh dollars left, the grant it was measured against, and the reset
// the headers carry even when the limits endpoint left it null.
export function mergeSnapshot(snapshot, incoming) {
  const out = { ...(snapshot ?? {}) }
  for (const [key, fresh] of Object.entries(incoming ?? {})) {
    out[key] = { ...(out[key] ?? {}), ...fresh }
  }
  return out
}

// usageOf is an account's allowance as magpie's usage hook answers it.
export function usageOf({ limits, snapshot, plan, user } = {}) {
  const windows = allowanceWindows({ limits, snapshot })
  const named = planName(plan ?? record(limits)?.plan)
  return {
    ...(named ? { plan: named } : {}),
    ...(user ? { user } : {}),
    ...(windows.length > 0 ? { windows } : {}),
  }
}

// usageError says what a failed read means for the account, classified the way
// the wire layer classifies a model refusal, and keeps the windows this process
// already recorded when it has them rather than showing an empty allowance.
export function usageError(error, { snapshot, plan, user } = {}) {
  const kept = usageOf({ snapshot, plan, user })
  const said = error?.signIn === "expired" ? "expired" : signInOf(error?.status, error?.body)
  const words = wordsOf(error)
  if (said === "expired") return { ...kept, signIn: "expired", error: "CCode refused this sign-in. Sign in again." }
  if (kept.windows) return { ...kept, ...(said === "kept" ? { signIn: "kept" } : {}) }
  return { ...(said === "kept" ? { signIn: "kept" } : {}), error: words }
}

function wordsOf(error) {
  return error instanceof Error && error.message ? error.message : "CCode could not read this account's allowance."
}
