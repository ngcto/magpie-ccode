import { expect, test } from "bun:test"
import { RETRY_ATTEMPTS, costIn } from "../src/wire.mjs"
import { account, pluginFor } from "./helpers.mjs"
import { rateHeaders, sse, standIn } from "./standin.mjs"

async function send(loader, origin, path, body, init = {}) {
  return loader.fetch(`${origin}${path}`, { method: "POST", body: JSON.stringify(body), ...init })
}

test("a chat stream is passed through byte for byte, and its cost is the one CCode streamed", async () => {
  const stand = standIn()
  const origin = await stand.listen()
  try {
    const { plugin, getAuth, store } = await pluginFor(origin)
    const loader = await plugin.auth.loader(getAuth)
    const response = await send(loader, origin, "/v1/chat/completions", { model: "glm-5.3-flash", messages: [], stream: true })
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toBe("text/event-stream")
    const text = await response.text()
    expect(text).toContain('"delta":{"role":"assistant","content":"hi"}')
    expect(text).toContain('"cost":0.000011')
    expect(text.trimEnd().endsWith("data: [DONE]")).toBe(true)

    // the vendor's own figure for the turn, read from the stream that carried it
    const logged = store.logs.find((entry) => /turn cost \$0\.000011/.test(entry.message))
    expect(logged).toBeDefined()
    expect(logged.service).toBe("ccode")
  } finally {
    await stand.close()
  }
})

test("a claude model goes to /v1/messages with the Anthropic version, whatever path the host asked for", async () => {
  const stand = standIn()
  const origin = await stand.listen()
  try {
    const { plugin, getAuth } = await pluginFor(origin)
    const loader = await plugin.auth.loader(getAuth)
    const body = { model: "claude-sonnet-5-5", max_tokens: 16, messages: [{ role: "user", content: "hi" }], stream: true }
    const response = await send(loader, origin, "/v1/chat/completions", body)
    expect(response.status).toBe(200)
    expect(await response.text()).toContain("message_stop")

    const sent = stand.requests.filter((request) => request.method === "POST").at(-1)
    expect(sent.path).toBe("/v1/messages")
    expect(sent.headers["anthropic-version"]).toBe("2023-06-01")
    expect(sent.headers["x-api-key"]).toBeUndefined()
    // the body is the app's as it came: the Messages path takes no stream_options
    expect(JSON.parse(sent.body)).toEqual(body)
  } finally {
    await stand.close()
  }
})

test("a streaming chat body asks for usage, because that is where the cost comes from", async () => {
  const stand = standIn()
  const origin = await stand.listen()
  try {
    const { plugin, getAuth } = await pluginFor(origin)
    const loader = await plugin.auth.loader(getAuth)
    await (await send(loader, origin, "/v1/chat/completions", { model: "glm-5.3", messages: [], stream: true, temperature: 0.2 })).text()
    const sent = JSON.parse(stand.requests.at(-1).body)
    expect(sent.stream_options).toEqual({ include_usage: true })
    expect(sent.temperature).toBe(0.2)

    // a non-streaming request has no usage chunk to ask for and is not touched
    await (await send(loader, origin, "/v1/chat/completions", { model: "glm-5.3", messages: [], stream: false })).text()
    expect(JSON.parse(stand.requests.at(-1).body).stream_options).toBeUndefined()

    // a stream_options the host already set keeps its other fields
    await (await send(loader, origin, "/v1/chat/completions", { model: "glm-5.3", messages: [], stream: true, stream_options: { foo: 1 } })).text()
    expect(JSON.parse(stand.requests.at(-1).body).stream_options).toEqual({ foo: 1, include_usage: true })
  } finally {
    await stand.close()
  }
})

test("the key never travels to another origin", async () => {
  const stand = standIn()
  const origin = await stand.listen()
  try {
    const { plugin, getAuth } = await pluginFor(origin)
    const loader = await plugin.auth.loader(getAuth)
    const response = await loader.fetch("https://elsewhere.example/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "glm-5.3", messages: [] }),
    })
    expect(response.status).toBe(400)
    expect(stand.requests).toHaveLength(0)
  } finally {
    await stand.close()
  }
})

test("a capacity refusal is backed off and retried, not shown to the agent", async () => {
  let calls = 0
  const stand = standIn({
    chat: (record) => {
      calls += 1
      if (calls === 1) {
        return {
          status: 429,
          headers: { "retry-after": "1" },
          body: { error: { message: "Too many concurrent requests (limit 4).", type: "rate_limit_error", code: "concurrency_limit_exceeded" } },
        }
      }
      return { status: 200, contentType: "text/event-stream", headers: rateHeaders(), body: sse({ choices: [{ index: 0, delta: { content: "ok" } }] }) }
    },
  })
  const origin = await stand.listen()
  try {
    const { plugin, getAuth } = await pluginFor(origin)
    const loader = await plugin.auth.loader(getAuth)
    const response = await send(loader, origin, "/v1/chat/completions", { model: "glm-5.3-flash", messages: [], stream: true })
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('"content":"ok"')
    expect(calls).toBe(2)
  } finally {
    await stand.close()
  }
})

test("a refusal keeps the vendor's words and says what it meant for the sign-in", async () => {
  const cases = [
    {
      answer: { status: 401, body: { error: { message: "Invalid or expired API key.", type: "authentication_error", code: "invalid_api_key" } } },
      said: "expired",
    },
    {
      answer: {
        status: 403,
        body: { type: "error", error: { type: "permission_error", message: "The model `claude-sonnet-5-5` is not available on your plan." } },
      },
      said: "kept",
    },
    {
      answer: { status: 403, body: { error: { message: "Free usage works in the CCode app only.", type: "permission_error", code: "plan_required" } } },
      said: "kept",
    },
  ]
  for (const { answer, said } of cases) {
    const stand = standIn({ chat: () => answer, messages: () => answer })
    const origin = await stand.listen()
    try {
      const { plugin, getAuth } = await pluginFor(origin)
      const loader = await plugin.auth.loader(getAuth)
      const model = answer.status === 403 && answer.body.type === "error" ? "claude-sonnet-5-5" : "glm-5.3-flash"
      const response = await send(loader, origin, "/v1/chat/completions", { model, messages: [], stream: true })
      expect(response.status).toBe(answer.status)
      expect(response.headers.get("x-magpie-sign-in")).toBe(said)
      // the vendor's sentence reaches the agent unchanged
      const body = await response.json()
      expect(JSON.stringify(body)).toContain(answer.body.error.message)
    } finally {
      await stand.close()
    }
  }
})

test("an account takes no more requests at once than its plan serves", async () => {
  let active = 0
  let most = 0
  const stand = standIn({
    chat: () =>
      new Promise((done) => {
        active += 1
        most = Math.max(most, active)
        setTimeout(() => {
          active -= 1
          done({ status: 200, headers: rateHeaders(), body: { ok: true } })
        }, 40)
      }),
  })
  const origin = await stand.listen()
  try {
    const { plugin, getAuth } = await pluginFor(origin, { auth: { ...account, metadata: { ...account.metadata, concurrency: 1 } } })
    const loader = await plugin.auth.loader(getAuth)
    const body = { model: "glm-5.3-flash", messages: [] }
    // each answer is read as it arrives, as the gateway reads one, so the slot a
    // reply holds until its body is done is released for the next request
    const answers = await Promise.all(
      [0, 1, 2].map(async () => {
        const response = await send(loader, origin, "/v1/chat/completions", body)
        return { status: response.status, body: await response.text() }
      }),
    )
    expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200])
    expect(most).toBe(1)
  } finally {
    await stand.close()
  }
})

test("a request with no model, or a body that isn't JSON, is answered rather than sent", async () => {
  const stand = standIn()
  const origin = await stand.listen()
  try {
    const { plugin, getAuth } = await pluginFor(origin)
    const loader = await plugin.auth.loader(getAuth)
    expect((await send(loader, origin, "/v1/chat/completions", { messages: [] })).status).toBe(400)
    expect((await loader.fetch(`${origin}/v1/chat/completions`, { method: "POST", body: "{oops" })).status).toBe(400)
    expect(stand.requests).toHaveLength(0)
  } finally {
    await stand.close()
  }
})

test("the cost reader takes the last figure a stream carried, and nothing from words", () => {
  expect(costIn('data: {"usage":{"cost":0.000011}}\n\ndata: [DONE]\n')).toBe(0.000011)
  expect(costIn('data: {"usage":{"prompt_tokens":4}}\n')).toBeNull()
  expect(costIn("")).toBeNull()
  expect(costIn('data: {"usage":{"cost":0.031,"total_tokens":900}}\n')).toBe(0.031)
})

test("an empty 502 from the proxy in front of the API is asked again, and the turn goes through", async () => {
  // Caddy answers 502 with no body and no vendor headers when its upstream
  // fails: the request never reached the API, so asking again is safe
  let calls = 0
  const stand = standIn({
    chat: () => {
      calls += 1
      if (calls === 1) return { status: 502, body: "" }
      return { status: 200, contentType: "text/event-stream", headers: rateHeaders(), body: sse({ choices: [{ index: 0, delta: { content: "ok" } }] }) }
    },
  })
  const origin = await stand.listen()
  try {
    const { plugin, getAuth } = await pluginFor(origin)
    const loader = await plugin.auth.loader(getAuth)
    const response = await send(loader, origin, "/v1/chat/completions", { model: "glm-5.3-flash-free", messages: [], stream: true })
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('"content":"ok"')
    expect(calls).toBe(2)
  } finally {
    await stand.close()
  }
})

test("a 502 that keeps happening reaches the agent after a bounded number of tries", async () => {
  let calls = 0
  const stand = standIn({
    chat: () => {
      calls += 1
      return { status: 502, body: "" }
    },
  })
  const origin = await stand.listen()
  try {
    const { plugin, getAuth } = await pluginFor(origin)
    const loader = await plugin.auth.loader(getAuth)
    const response = await send(loader, origin, "/v1/chat/completions", { model: "glm-5.3-flash-free", messages: [], stream: true })
    expect(response.status).toBe(502)
    expect(await response.text()).toBe("")
    expect(calls).toBe(RETRY_ATTEMPTS)
  } finally {
    await stand.close()
  }
})

test("a refusal that asking again cannot fix is not asked again", async () => {
  let calls = 0
  const stand = standIn({
    chat: () => {
      calls += 1
      return { status: 400, body: { error: { message: "context_length_exceeded", type: "invalid_request_error", code: "context_length_exceeded" } } }
    },
  })
  const origin = await stand.listen()
  try {
    const { plugin, getAuth } = await pluginFor(origin)
    const loader = await plugin.auth.loader(getAuth)
    const response = await send(loader, origin, "/v1/chat/completions", { model: "glm-5.3-flash-free", messages: [], stream: true })
    expect(response.status).toBe(400)
    expect(calls).toBe(1)
  } finally {
    await stand.close()
  }
})
