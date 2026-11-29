// Proves "Smart, quota first" for this plugin with magpie's own code path: the
// plugin's emitted usage JSON goes through magpie's quota conversion
// (provider.PluginAllowanceForTest) and its Smart strategy (routes.Apply) in a
// scratch copy of the magpie checkout, which is never edited in place.
//
//   MAGPIE_ROUTING_REFERENCE=/path/to/magpie bun test tests/routing.test.mjs
//
// Without that variable the test is skipped and says so.
import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { routingInput } from "./routing-input.mjs"

const reference = process.env.MAGPIE_ROUTING_REFERENCE
const goTest = fileURLToPath(new URL("./routing_test.go", import.meta.url))

test.skipIf(!reference)("the emitted allowance routes through magpie's own quota and Smart pipeline", async () => {
  const work = await mkdtemp(join(tmpdir(), "ccode-routing-"))
  const checkout = join(work, "magpie")
  try {
    // a scratch copy, never the checkout itself. The copy's own words are read
    // so a failure says why it failed, not only its exit code.
    const copy = Bun.spawn(["cp", "-a", resolve(reference), checkout], { stdout: "pipe", stderr: "pipe" })
    const [copied, copyError] = await Promise.all([copy.exited, new Response(copy.stderr).text()])
    expect(copied, `cp -a failed: ${copyError.trim()}`).toBe(0)

    const input = join(work, "usage.json")
    await writeFile(input, JSON.stringify(await routingInput()))
    const overlay = join(work, "overlay.json")
    await writeFile(
      overlay,
      JSON.stringify({
        Replace: { [join(checkout, "internal/routes/ccode_routing_test.go")]: goTest },
      }),
    )

    const child = Bun.spawn(
      ["go", "test", "-tags", "nogui", `-overlay=${overlay}`, "./internal/routes", "-run", "^TestCCodeSmartRouting$", "-count=1", "-v"],
      {
        cwd: checkout,
        env: { ...process.env, CCODE_ROUTING_INPUT: input, XDG_CONFIG_HOME: work },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    console.log(stdout + stderr)
    expect(code).toBe(0)
    expect(stdout).toContain("--- PASS: TestCCodeSmartRouting")
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}, 300000)
