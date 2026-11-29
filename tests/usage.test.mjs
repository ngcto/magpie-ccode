import { expect, test } from "bun:test"
import { CCodeError } from "../src/api.mjs"
import { allowanceWindows, limitsOf, mergeSnapshot, planName, snapshotOf, usageError, usageOf, windowOf, WINDOWS } from "../src/usage.mjs"
import { defaultLimits, rateHeaders } from "./standin.mjs"

const fiveHour = WINDOWS[0]

test("the three windows are dollars in the spans Smart routing reads", () => {
  const windows = allowanceWindows({
    limits: {
      windows: {
        five_hour: { limit: 14, remaining: 3.1, resets_at: "2026-11-29T09:16:38.014Z" },
        weekly: { limit: 35, remaining: 9.8, resets_at: "2026-12-06T04:16:38.014Z" },
        monthly: { limit: 70, remaining: 41, resets_at: "2026-12-29T04:16:38.014Z" },
      },
    },
  })
  expect(windows.map((window) => window.span)).toEqual([18000, 604800, 2592000])
  expect(windows.map((window) => window.name)).toEqual(["5-hour", "Week", "Month"])
  expect(windows[0].amount).toBe(10.9)
  expect(windows[0].limit).toBe(14)
  expect(windows[0].unit).toBe("USD")
  expect(windows[0].used).toBeCloseTo((10.9 / 14) * 100, 4)
  expect(windows[0].resetsAt).toBe("2026-11-29T09:16:38.014Z")
  expect(windows[0].display).toBe("$3.10 left · $14.00 per 5 hours")
})

test("a window with unknown numbers is omitted, never zeroed", () => {
  const windows = allowanceWindows({
    limits: {
      windows: {
        five_hour: { limit: null, remaining: 3, resets_at: null },
        weekly: { limit: 35, remaining: null, resets_at: null },
        monthly: { limit: 70, remaining: 70, resets_at: null },
      },
    },
  })
  expect(windows).toHaveLength(1)
  expect(windows[0].name).toBe("Month")
  expect(windows[0].used).toBe(0)
  expect(windowOf(fiveHour, { limit: 0, remaining: 0 })).toBeNull()
})

test("an overspent window reads past 100 rather than being clipped", () => {
  const window = windowOf(fiveHour, { limit: 2, remaining: -0.5 })
  expect(window.used).toBe(125)
  expect(window.amount).toBe(2.5)
  expect(window.display).toBe("$0.00 left · $2.00 per 5 hours")
})

test("the per-response headers are read as the allowance, and fill in what a limits read leaves out", () => {
  const snapshot = snapshotOf(new Headers(rateHeaders()))
  expect(Object.keys(snapshot).sort()).toEqual(["five_hour", "monthly", "weekly"])
  expect(snapshot.five_hour).toEqual({ remaining: 1.999978, resetsAt: "2026-11-29T09:16:38.014Z" })

  // /v1/limits on a fresh account says resets_at: null; the headers know it
  const merged = mergeSnapshot(limitsOf(defaultLimits()), snapshot)
  const windows = allowanceWindows({ limits: defaultLimits(), snapshot: merged })
  expect(windows).toHaveLength(3)
  expect(windows[0].resetsAt).toBe("2026-11-29T09:16:38.014Z")
  // the limits read is authoritative for the dollars; the headers only filled in
  // the reset instant it left null
  expect(windows[0].amount).toBe(0)
})

test("a headers-only reading merges with the grant this process remembered", () => {
  const remembered = { five_hour: { limit: 2, remaining: 2, resetsAt: "2026-11-29T09:16:38.014Z" } }
  const merged = mergeSnapshot(remembered, snapshotOf(new Headers(rateHeaders())))
  const windows = allowanceWindows({ snapshot: merged })
  expect(windows[0].limit).toBe(2)
  expect(windows[0].amount).toBe(0.000022)
  // with no remembered grant at all, the window is omitted instead of invented
  expect(allowanceWindows({ snapshot: snapshotOf(new Headers(rateHeaders())) })).toHaveLength(0)
})

test("the allowance is answered with the plan's name and the key's prefix", () => {
  expect(planName("free")).toBe("Free")
  expect(planName("pro")).toBe("Pro")
  expect(planName("starter")).toBe("Starter")
  expect(planName(undefined)).toBeUndefined()
  const usage = usageOf({ limits: defaultLimits(), plan: "free", user: "sk-lg-…" })
  expect(usage.plan).toBe("Free")
  expect(usage.user).toBe("sk-lg-…")
  expect(usage.windows).toHaveLength(3)
})

test("a failed allowance read keeps the windows already recorded, and marks only a dead sign-in", () => {
  const snapshot = { five_hour: { limit: 2, remaining: 1, resetsAt: "2026-11-29T09:16:38.014Z" } }
  const kept = usageError(new CCodeError(500, "CCode answered 500.", "api_error"), { snapshot, plan: "free" })
  expect(kept.windows?.[0]?.limit).toBe(2)
  expect(kept.signIn).toBeUndefined()
  expect(kept.error).toBeUndefined()

  const dead = usageError(Object.assign(new CCodeError(401, "Invalid or expired API key.", "invalid_api_key"), { signIn: "expired" }), { snapshot })
  expect(dead.signIn).toBe("expired")
  expect(dead.windows).toHaveLength(1)

  const nothing = usageError(new CCodeError(502, "CCode could not be reached.", "ccode_unreachable"))
  expect(nothing.error).toBe("CCode could not be reached.")
  expect(nothing.windows).toBeUndefined()

  const plan = usageError(new CCodeError(403, "Free usage works in the CCode app only.", "plan_required"))
  expect(plan.signIn).toBe("kept")
})
