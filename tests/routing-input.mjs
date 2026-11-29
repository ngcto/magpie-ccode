// The routing proof's input: the plugin's own usage answers, built by its own
// mapper, fed to magpie's quota conversion and Smart strategy by a Go test in a
// scratch copy of the magpie checkout.
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { usageOf } from "../src/usage.mjs"

const NOW = "2026-11-29T12:00:00Z"
const SOON = "2026-11-29T16:00:00Z"
const WEEK = "2026-12-06T04:16:38.014Z"
const MONTH = "2026-12-29T04:16:38.014Z"
const MONTH_SOONER = "2026-12-02T04:16:38.014Z"

// allowance is one account's answer as the plugin emits it: CCode's three
// windows in dollars, each with its grant, what is left, and when it turns.
function allowance({ fiveHour = [2, 2, SOON], week = [5, 5, WEEK], month = [10, 10, MONTH], plan = "free" } = {}) {
  const window = ([limit, remaining, resets_at]) => ({ used: limit - remaining, limit, remaining, resets_at })
  return usageOf({
    plan,
    limits: { plan, windows: { five_hour: window(fiveHour), weekly: window(week), monthly: window(month) } },
  })
}

const used = (usage) => usage.windows.map((window) => window.used)

const cases = [
  {
    name: "an account with allowance left ranks ahead of a spent one",
    usages: [allowance({ fiveHour: [2, 0, SOON], week: [5, 0, WEEK], month: [10, 0, MONTH] }), allowance()],
    order: [1, 0],
    known: [true, true],
    used: [100, 0],
    renews: [[MONTH, WEEK, SOON], [MONTH, WEEK, SOON]],
  },
  {
    name: "one spent window is enough to rank the account as spent",
    usages: [allowance({ month: [10, 0, MONTH] }), allowance()],
    order: [1, 0],
    known: [true, true],
    used: [100, 0],
    renews: [[MONTH, WEEK, SOON], [MONTH, WEEK, SOON]],
  },
  {
    name: "an overspent window reads past 100 and ranks behind a fresh one",
    usages: [allowance({ month: [10, -1, MONTH] }), allowance()],
    order: [1, 0],
    known: [true, true],
    used: [110, 0],
    renews: [[MONTH, WEEK, SOON], [MONTH, WEEK, SOON]],
  },
  {
    name: "two accounts with different grants are ranked by their own share, not by dollars left",
    usages: [
      allowance({ fiveHour: [2, 0.2, SOON], month: [10, 10, MONTH] }),
      allowance({ fiveHour: [14, 7.6, SOON], month: [70, 61, MONTH] }),
    ],
    order: [1, 0],
    known: [true, true],
    used: [90, 45.7143],
    renews: [[MONTH, WEEK, SOON], [MONTH, WEEK, SOON]],
  },
  {
    name: "the account whose biggest window renews sooner goes first",
    usages: [allowance({ month: [10, 5, MONTH] }), allowance({ month: [10, 5, MONTH_SOONER] })],
    order: [1, 0],
    known: [true, true],
    used: [50, 50],
    renews: [[MONTH, WEEK, SOON], [MONTH_SOONER, WEEK, SOON]],
  },
  {
    name: "a sooner five-hour window does not outrank the bigger window that decides the renewal",
    usages: [
      allowance({ fiveHour: [2, 1, SOON], month: [10, 5, MONTH] }),
      allowance({ fiveHour: [2, 1, "2026-11-29T20:00:00Z"], month: [10, 5, MONTH_SOONER] }),
    ],
    order: [1, 0],
    known: [true, true],
    used: [50, 50],
    renews: [[MONTH, WEEK, SOON], [MONTH_SOONER, WEEK, "2026-11-29T20:00:00Z"]],
  },
  {
    name: "two accounts alike keep their listed order",
    usages: [allowance(), allowance()],
    order: [0, 1],
    known: [true, true],
    used: [0, 0],
    renews: [[MONTH, WEEK, SOON], [MONTH, WEEK, SOON]],
  },
  {
    name: "an account whose allowance was not read is unknown, not empty",
    usages: [usageOf({ plan: "free" }), allowance()],
    order: [1, 0],
    known: [false, true],
    used: null,
    renews: null,
  },
]

export async function routingInput() {
  return { now: NOW, cases }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  const input = await routingInput()
  console.log(
    JSON.stringify(
      {
        now: input.now,
        cases: input.cases.map((c) => ({ ...c, usages: c.usages.map((u) => ({ windows: u.windows?.map((w) => w.used) })) })),
      },
      null,
      2,
    ),
  )
  console.log("used of the first case's first account:", used(input.cases[0].usages[0]))
}
