import { expect, test } from "bun:test"
import packageJson from "../package.json" with { type: "json" }
import { CLI_VERSION, VERSION } from "../src/version.mjs"

test("the version the plugin reports is package.json's, and the CLI it imitates is 1.12.2", () => {
  expect(VERSION).toBe(packageJson.version)
  expect(CLI_VERSION).toBe("1.12.2")
})

test("the package says what magpie reads: a name, a summary, a live https icon and a concurrency", () => {
  expect(packageJson.name).toBe("magpie-ccode")
  expect(packageJson.magpie.name).toBe("CCode")
  expect(packageJson.magpie.summary.en.length).toBeLessThanOrEqual(300)
  expect(packageJson.magpie.icon).toMatch(/^https:\/\//)
  expect(packageJson.magpie.maxConcurrency).toBeGreaterThan(0)
  // npm search finds a plugin by a keyword holding both "opencode" and "plugin",
  // which is the pair the Discover list is built from
  expect(packageJson.keywords.some((keyword) => keyword.includes("opencode"))).toBe(true)
  expect(packageJson.keywords.some((keyword) => keyword.includes("plugin"))).toBe(true)
  expect(packageJson.license).toBe("MIT")
})
