// A stand-in CCode origin for tests: a real socket on port 0, synthetic
// credentials, and a record of exactly what reached the vendor.
import { createServer } from "node:http"

export function standIn({ catalog, keyInfo, limits, limitsStatus, keyStatus, chat, messages, modelsStatus } = {}) {
  const requests = []
  const state = {
    // an explicit null is the "catalog unreadable" state; only an omitted
    // option means the default catalog
    catalog: modelsStatus === undefined && catalog === undefined ? defaultCatalog() : catalog,
    modelsStatus: modelsStatus ?? 200,
    keyInfo: keyInfo ?? defaultKeyInfo(),
    keyStatus: keyStatus ?? 200,
    limits: limits ?? defaultLimits(),
    limitsStatus: limitsStatus ?? 200,
    chat: chat ?? ((record) => chatAnswer(record)),
    messages: messages ?? ((record) => messagesAnswer(record)),
  }

  const server = createServer((request, response) => {
    const chunks = []
    request.on("data", (chunk) => chunks.push(chunk))
    request.on("end", async () => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1")
      const body = Buffer.concat(chunks).toString("utf8")
      const record = { method: request.method, path: url.pathname, headers: lowercase(request.headers), body }
      if (url.pathname !== "/__health") requests.push(record)
      let answer
      try {
        answer = await dispatch(url, record, body)
      } catch (error) {
        answer = { status: 500, body: { error: { message: `stand-in handler failed: ${error?.message ?? error}`, type: "standin_error" } } }
      }
      send(response, answer)
    })
  })

  async function dispatch(url, record, body) {
    if (url.pathname === "/__health") return { status: 200, body: { ok: true } }
    if (url.pathname === "/v1/models") {
      // a handler answers each call itself, for a test that needs the first
      // attempts to fail the way the vendor's proxy fails
      if (typeof state.catalog === "function") return await state.catalog(record)
      if (state.catalog === null || state.modelsStatus !== 200) {
        const status = state.modelsStatus === 200 ? 500 : state.modelsStatus
        return { status, body: refusalBody(status) }
      }
      return { status: 200, body: state.catalog }
    }
    if (url.pathname === "/v1/key") {
      return state.keyStatus === 200
        ? { status: 200, body: state.keyInfo }
        : { status: state.keyStatus, body: { error: { message: "bad key", code: "invalid_api_key", type: "authentication_error" } } }
    }
    if (url.pathname === "/v1/limits") {
      return state.limitsStatus === 200
        ? { status: 200, body: state.limits }
        : { status: state.limitsStatus, body: { error: { message: "limits unavailable", type: "api_error" } } }
    }
    if (url.pathname === "/v1/chat/completions") return await state.chat(record)
    if (url.pathname === "/v1/messages") return await state.messages(record)
    return { status: 404, body: { error: { message: "Not found", type: "invalid_request_error" } } }
  }

  function send(response, answer) {
    const body = typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body ?? {})
    const headers = {
      "content-type": answer.contentType ?? (typeof answer.body === "string" ? "text/event-stream" : "application/json"),
      ...(answer.headers ?? {}),
    }
    response.writeHead(answer.status ?? 200, headers)
    response.end(body)
  }

  return {
    state,
    requests,
    origin: `http://127.0.0.1:${server.address()?.port ?? 0}`,
    async listen(port = 0) {
      await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve))
      this.origin = `http://127.0.0.1:${server.address().port}`
      return this.origin
    },
    async close() {
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
    },
    reset() {
      requests.length = 0
    },
  }
}

// refusalBody is CCode's own refusal shape for the statuses its key check uses,
// so a test reads the words a person would read.
export function refusalBody(status) {
  if (status === 401) return { error: { message: "Invalid or expired API key.", type: "authentication_error", code: "invalid_api_key" } }
  if (status === 403) {
    return {
      error: {
        message: "Free usage works in the CCode app only. To use the API from other tools you need a paid plan: https://app.ccode.si/plans",
        type: "permission_error",
        code: "plan_required",
      },
    }
  }
  return { error: { message: "catalog unavailable", type: "api_error" } }
}

export function lowercase(headers) {
  const out = {}
  for (const [name, value] of Object.entries(headers)) out[name.toLowerCase()] = Array.isArray(value) ? value.join(",") : value
  return out
}

export function defaultCatalog() {
  return {
    object: "list",
    data: [
      {
        id: "glm-5.3-flash",
        object: "model",
        display_name: "GLM 5.3 Flash",
        context_window: 1048576,
        max_output_tokens: 943717,
        pricing: { unit: "credits per 1M tokens", input: 0.15, output: 0.5, reasoning: 0.5, cache_read: 0.03, cache_write: null },
        capabilities: { reasoning: null },
      },
      {
        id: "glm-5.3",
        object: "model",
        display_name: "GLM 5.3",
        context_window: 1048576,
        max_output_tokens: 943718,
        pricing: { unit: "credits per 1M tokens", input: 1.4, output: 4.4, reasoning: 4.4, cache_read: 0.26, cache_write: null },
        capabilities: { reasoning: { modes: ["none", "effort"], efforts: ["low", "max"], default: null } },
      },
      {
        id: "kimi-k3.1-pro-free",
        object: "model",
        display_name: "Kimi K3.1 Pro Free",
        context_window: 1048576,
        max_output_tokens: 943718,
        pricing: { unit: "credits per 1M tokens", input: 2, output: 10, reasoning: 10, cache_read: 0.2, cache_write: null },
        capabilities: { reasoning: { modes: ["none", "effort"], efforts: ["low", "medium", "high", "max"], default: null } },
      },
      {
        id: "claude-sonnet-5-5",
        object: "model",
        display_name: "Claude Sonnet 5.5",
        context_window: 1000000,
        max_output_tokens: 128000,
        pricing: { unit: "credits per 1M tokens", input: 2, output: 10, reasoning: 10, cache_read: 0.2, cache_write: 2.5 },
        capabilities: { reasoning: { modes: ["effort"], efforts: ["low", "medium", "high", "max"], default: null } },
      },
    ],
  }
}

export function defaultKeyInfo() {
  return {
    id: "6065020b-ef7e-4408-a339-2978a30322b1",
    prefix: "sk-lg-…",
    plan: "free",
    credits: { limit: 0, used: 0, remaining: 0 },
    topup_credits: { remaining: 0 },
    rate_limits: { requests_per_minute: 30, tokens_per_minute: null, concurrent_requests: 4 },
    expires_at: "2026-12-29T04:15:28.205Z",
  }
}

export function defaultLimits() {
  return {
    plan: "free",
    windows: {
      five_hour: { used: 0, limit: 2, remaining: 2, percent: 0, resets_at: null },
      weekly: { used: 0, limit: 5, remaining: 5, percent: 0, resets_at: null },
      monthly: { used: 0, limit: 10, remaining: 10, percent: 0, resets_at: null },
    },
    models: {},
    limited: null,
  }
}

// chatAnswer is a chat completion in CCode's own shape, streamed as SSE when the
// request asked for it, with the final chunk carrying `usage.cost`.
export function chatAnswer(record) {
  let body = {}
  try {
    body = JSON.parse(record.body ?? "{}")
  } catch {}
  const model = body.model ?? "glm-5.3-flash"
  const id = "chatcmpl-req_VSLz7q3x4HTo161zPyGounFp"
  const usage = { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6, cost: 0.000011 }
  if (body.stream === true) {
    return {
      status: 200,
      contentType: "text/event-stream",
      headers: rateHeaders(),
      body: sse(
        { id, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { role: "assistant", content: "hi" } }] },
        { id, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage },
      ),
    }
  }
  return {
    status: 200,
    headers: rateHeaders(),
    body: {
      id,
      object: "chat.completion",
      model,
      choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
      usage,
    },
  }
}

// messagesAnswer is what the Anthropic-format endpoint streams, with the usage
// numbers on the path CCode reports them there.
export function messagesAnswer(record) {
  let body = {}
  try {
    body = JSON.parse(record.body ?? "{}")
  } catch {}
  const model = body.model ?? "claude-sonnet-5-5"
  if (body.stream === true) {
    return {
      status: 200,
      contentType: "text/event-stream",
      headers: rateHeaders(),
      body:
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", model, usage: { input_tokens: 4, output_tokens: 1 } } })}\n\n` +
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } })}\n\n` +
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } })}\n\n` +
        `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
    }
  }
  return {
    status: 200,
    headers: rateHeaders(),
    body: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model,
      content: [{ type: "text", text: "hi" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 4, output_tokens: 2 },
    },
  }
}

export function rateHeaders(overrides = {}) {
  return {
    "x-request-id": "req_VSLz7q3x4HTo161zPyGounFp",
    "x-ratelimit-limit-requests": "30",
    "x-ratelimit-remaining-requests": "29",
    "x-ccode-limit-5h-remaining": "1.999978",
    "x-ccode-limit-5h-reset": "2026-11-29T09:16:38.014Z",
    "x-ccode-limit-weekly-remaining": "4.999978",
    "x-ccode-limit-weekly-reset": "2026-12-06T04:16:38.014Z",
    "x-ccode-limit-monthly-remaining": "9.999978",
    "x-ccode-limit-monthly-reset": "2026-12-29T04:16:38.014Z",
    ...overrides,
  }
}

export function sse(...chunks) {
  return chunks.map((chunk) => `data: ${typeof chunk === "string" ? chunk : JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n"
}
