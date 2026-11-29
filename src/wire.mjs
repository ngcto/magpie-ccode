// The model transport: which endpoint a model speaks, the app's exact header
// set, the account's concurrency allowance, the watchdog on the body, and
// refusals as magpie reads them.
import { CCodeError, delay, record, streamError, vendorCode, vendorMessage } from "./api.mjs"
import { isClaude } from "./catalog.mjs"
import { modelHeaders } from "./headers.mjs"

export const IDLE_TIMEOUT_MS = 330000
export const REQUEST_TIMEOUT_MS = 930000
export const HEADER_TIMEOUT_MS = 30000
// A bodyless 5xx is Caddy in front of the API failing before the request reaches
// it — measured at 8–25% of requests in a bad minute and 0% in a good one, on
// both plans and every model. CCode's own provider doesn't retry it either: its
// session loop does. magpie has no such loop, so this one lives here.
export const RETRY_ATTEMPTS = 3
export const RETRY_DELAYS_MS = [400, 1200]
const BACKPRESSURE_ATTEMPTS = 3
const MAX_RETRY_AFTER = 30
const MIN_RETRY_AFTER = 1

// The two paths CCode serves, by the same name test its own client uses.
export const CHAT_PATH = "/v1/chat/completions"
export const MESSAGES_PATH = "/v1/messages"

export function endpointFor(model) {
  return isClaude(model) ? MESSAGES_PATH : CHAT_PATH
}

// signInOf says what a refusal means for the account, as magpie's
// X-Magpie-Sign-In header reads it. Only 401 about the credential marks the
// sign-in; a plan that can't use the API from another tool, a model the plan
// doesn't have, and a spent allowance all keep it.
export function signInOf(status, body) {
  const code = vendorCode(body)
  if (status === 401) {
    if (code === "missing_api_key" || code === "invalid_api_key") return "expired"
    // a 401 that names only a model is the model's refusal, as magpie reads it;
    // any other 401 is the credential's, and leaving it unmarked would keep
    // sending to a dead key
    if (MODEL_WORDS.test(vendorMessage(body, "")) && !CREDENTIAL_WORDS.test(vendorMessage(body, ""))) return "kept"
    return "expired"
  }
  if (status === 402) return "kept"
  if (status === 403) return "kept"
  if (status === 404) return namesModel(body) ? "kept" : undefined
  return undefined
}

export function namesModel(body) {
  const code = vendorCode(body)
  if (typeof code === "string" && /model/i.test(code)) return true
  return MODEL_WORDS.test(vendorMessage(body, ""))
}

const MODEL_WORDS = /model|模型/i
const CREDENTIAL_WORDS = /api.?key|sign.?in|token|credential|session|密钥|登录/i

// adjustedBody adds the one field the app sends that a stock OpenAI client does
// not: `stream_options.include_usage`, without which CCode puts no usage chunk —
// and so no `usage.cost` — at the end of a stream. The Messages path has no such
// option and is sent as it came.
export function adjustedBody(body, { messages }) {
  if (messages || !body) return body
  let parsed
  try {
    parsed = JSON.parse(body)
  } catch {
    return body
  }
  if (!record(parsed) || parsed.stream !== true) return body
  const options = record(parsed.stream_options) ?? {}
  if (options.include_usage === true) return body
  return JSON.stringify({ ...parsed, stream_options: { ...options, include_usage: true } })
}

// costIn is the last `usage.cost` a stream carried, in dollars. It is read from
// the stream the agent is already receiving, never by a second call.
export function costIn(text) {
  if (typeof text !== "string" || !text) return null
  let found = null
  for (const line of text.split("\n")) {
    const match = /"cost"\s*:\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(line)
    if (match) found = Number(match[1])
  }
  return found !== null && Number.isFinite(found) && found >= 0 ? found : null
}

// costTap watches the tail of a body without changing a byte of it, and reports
// the cost the final chunk carried. A stream it can't read is still a stream.
export function costTap(response, report) {
  if (typeof report !== "function" || !response.body) return response
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let tail = ""
  const stream = new ReadableStream({
    async pull(out) {
      try {
        const next = await reader.read()
        if (next.done) {
          report(costIn(tail))
          out.close()
          return
        }
        tail = (tail + decoder.decode(next.value, { stream: true })).slice(-8192)
        out.enqueue(next.value)
      } catch (error) {
        out.error(error)
      }
    },
    cancel(reason) {
      return reader.cancel(reason)
    },
  })
  return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers })
}

// withSignIn adds the header magpie reads, keeping the vendor's status, words
// and body as they came. A successful reply is handed on untouched: reading its
// body here would buffer a stream the agent is waiting on.
export async function withSignIn(response) {
  if (response.ok) return response
  const text = await response.text()
  let body
  try {
    body = text ? JSON.parse(text) : undefined
  } catch {
    body = text
  }
  const said = signInOf(response.status, body)
  const headers = new Headers(response.headers)
  if (said) headers.set("x-magpie-sign-in", said)
  return new Response(text, { status: response.status, statusText: response.statusText, headers })
}

// watchdog fails the request after IDLE_TIMEOUT between bytes or REQUEST_TIMEOUT
// in all, as the app's byte-level timer does.
export function watchdog(response, signal, { idleMs = IDLE_TIMEOUT_MS, totalMs = REQUEST_TIMEOUT_MS } = {}) {
  if (!response.body) return response
  const controller = new AbortController()
  const expired = () => controller.abort(new CCodeError(504, "CCode stopped answering. Please retry the turn.", "ccode_timeout"))
  let idle = setTimeout(expired, idleMs)
  const overall = setTimeout(expired, totalMs)
  const reader = response.body.getReader()
  const release = () => {
    clearTimeout(idle)
    clearTimeout(overall)
    controller.signal.removeEventListener("abort", cancel)
    signal?.removeEventListener("abort", relay)
  }
  const cancel = () => {
    reader.cancel(controller.signal.reason).catch(() => {})
  }
  const relay = () => controller.abort(signal.reason)
  controller.signal.addEventListener("abort", cancel, { once: true })
  signal?.addEventListener("abort", relay, { once: true })
  const stream = new ReadableStream({
    async pull(out) {
      try {
        controller.signal.throwIfAborted()
        const next = await reader.read()
        controller.signal.throwIfAborted()
        if (next.done) {
          release()
          out.close()
          return
        }
        clearTimeout(idle)
        idle = setTimeout(expired, idleMs)
        out.enqueue(next.value)
      } catch (error) {
        release()
        out.error(streamError(error, signal))
      }
    },
    cancel(reason) {
      release()
      return reader.cancel(reason)
    },
  })
  return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers })
}

// releaseAtEnd holds the account's slot until the reply is done, not until its
// headers arrive: a slot freed early would let one more request in than the plan
// allows while a stream is still running.
export function releaseAtEnd(response, release, signal) {
  if (!response.body) {
    release()
    return response
  }
  const reader = response.body.getReader()
  let done = false
  const finish = () => {
    if (done) return
    done = true
    signal?.removeEventListener("abort", aborted)
    release()
  }
  const aborted = () => {
    finish()
    reader.cancel(signal?.reason).catch(() => {})
  }
  signal?.addEventListener("abort", aborted, { once: true })
  const stream = new ReadableStream({
    async pull(out) {
      try {
        signal?.throwIfAborted()
        const next = await reader.read()
        signal?.throwIfAborted()
        if (next.done) {
          finish()
          out.close()
          return
        }
        out.enqueue(next.value)
      } catch (error) {
        finish()
        out.error(streamError(error, signal))
      }
    },
    cancel(reason) {
      finish()
      return reader.cancel(reason)
    },
  })
  return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers })
}

function retryAfterMs(response) {
  const seconds = Number(response.headers.get("retry-after") ?? 2)
  const clamped = Number.isFinite(seconds) ? Math.min(MAX_RETRY_AFTER, Math.max(MIN_RETRY_AFTER, seconds)) : 2
  return clamped * 1000
}

function isBackpressure(status, body) {
  if (status !== 429) return false
  const code = vendorCode(body)
  return code === "concurrency_limit_exceeded" || code === "rate_limit_exceeded" || code === "usage_limit_reached" || code === undefined
}

// theVendorFailed is the class worth asking again for: any 5xx, which is either
// the API's own upstream failing (502 `api_error`, 503/529 with a retry-after) or
// the proxy in front of it answering with nothing at all. A turn refused this way
// was never served, so asking again cannot double-charge it.
function theVendorFailed(status) {
  return status >= 500 && status <= 599
}

// readRefusal reads a refusal's body once and answers it as a response the
// caller can still read, plus what it said.
async function readRefusal(response) {
  const text = await response.text().catch(() => "")
  let body
  try {
    body = text ? JSON.parse(text) : undefined
  } catch {
    body = text
  }
  const rebuilt = new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers })
  return { response: rebuilt, text, body }
}

// createTransport is the account's model transport. Every request goes to the
// configured CCode origin whatever URL the host hands it, with the endpoint the
// model's own name decides; `beforeRequest` is the account's bookkeeping (the
// beacon), run in the background so it never delays or fails a turn.
export function createTransport({
  api,
  apiKey,
  userAgent,
  slots,
  slotKey,
  capacity = () => 4,
  beforeRequest,
  onHeaders,
  onCost,
  onRetry,
}) {
  async function send(url, headers, body, signal) {
    const deadline = Date.now() + 60000
    let failures = 0
    let busy = 0
    for (;;) {
      const response = await api.stream(url, { method: "POST", headers, body, signal, timeoutMs: HEADER_TIMEOUT_MS })
      onHeaders?.(response.headers)
      if (response.ok) return response
      const refusal = await readRefusal(response)
      const backpressure = isBackpressure(response.status, refusal.body)
      const failed = theVendorFailed(response.status)
      if (!backpressure && !failed) return refusal.response
      if (failed) {
        failures += 1
        if (failures >= RETRY_ATTEMPTS || Date.now() >= deadline) return refusal.response
        // a 503 or 529 says when to come back; a bodyless 5xx says nothing
        const wait = response.headers.get("retry-after") ? retryAfterMs(response) : RETRY_DELAYS_MS[failures - 1]
        onRetry?.({ status: response.status, attempt: failures, waitMs: wait })
        await delay(wait, signal)
        continue
      }
      // back-pressure: CCode is full, not refusing this account
      busy += 1
      if (busy >= BACKPRESSURE_ATTEMPTS || Date.now() >= deadline) {
        return Response.json(
          {
            error: {
              message: "CCode kept this account at its concurrency limit. Please retry the turn.",
              type: "rate_limit_error",
              code: "concurrency_limit_exceeded",
            },
          },
          { status: 429, headers: { "x-magpie-sign-in": "kept" } },
        )
      }
      await delay(retryAfterMs(response), signal)
    }
  }

  return async function fetch(input, init = {}) {
    const signal = init.signal ?? (input instanceof Request ? input.signal : undefined)
    signal?.throwIfAborted()
    const url = input instanceof Request ? input.url : String(input)
    if (new URL(url).origin !== api.apiOrigin) {
      return Response.json(
        { error: { message: `CCode model requests go to ${api.apiOrigin}.`, type: "invalid_request_error" } },
        { status: 400 },
      )
    }
    let body = init.body
    if (body === undefined && input instanceof Request) body = await input.text()
    if (body instanceof ArrayBuffer) body = new TextDecoder().decode(new Uint8Array(body))
    if (ArrayBuffer.isView(body)) body = new TextDecoder().decode(body)
    if (typeof body !== "string") {
      return Response.json(
        { error: { message: "CCode model requests carry a JSON body.", type: "invalid_request_error" } },
        { status: 400 },
      )
    }
    let parsed
    try {
      parsed = body ? JSON.parse(body) : undefined
    } catch {
      return Response.json(
        { error: { message: "The model request body is not valid JSON.", type: "invalid_request_error" } },
        { status: 400 },
      )
    }
    const model = record(parsed)?.model
    if (typeof model !== "string" || !model) {
      return Response.json(
        { error: { message: "A CCode model request names its model.", type: "invalid_request_error" } },
        { status: 400 },
      )
    }
    const messages = isClaude(model)
    const headers = modelHeaders({ apiKey, userAgent, messages })
    const release = await slots.acquire(slotKey, capacity(), signal)
    let held = false
    try {
      beforeRequest?.()
      const answered = await withSignIn(
        watchdog(
          costTap(await send(`${api.apiOrigin}${endpointFor(model)}`, headers, adjustedBody(body, { messages }), signal), onCost),
          signal,
        ),
      )
      held = true
      return releaseAtEnd(answered, release, signal)
    } catch (error) {
      throw signal?.aborted ? (signal.reason ?? error) : error
    } finally {
      if (!held) release()
    }
  }
}
