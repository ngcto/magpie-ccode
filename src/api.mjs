// CCode's wire boundary: the one origin, JSON reads with deadlines, and its
// refusals as classifiable errors. Every other module goes through here.

export const DEFAULT_API_ORIGIN = "https://api.ccode.si"
const ERROR_BODY_LIMIT = 65536
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"])

// A bodyless 5xx is Caddy in front of the API failing before the request reaches
// it — measured at 8–25% of requests in a bad minute and 0% in a good one. A read
// of the catalog, the key or the limits was never served that way, so it is asked
// again. Model requests are streamed and carry their own retry in wire.mjs.
export const RETRY_ATTEMPTS = 3
export const RETRY_DELAYS_MS = [400, 1200]

export const TIMEOUT_MESSAGE = "CCode did not answer in time. Check your connection and try again."
export const UNREACHABLE_MESSAGE = "CCode could not be reached from this network."
export const BROKEN_STREAM_MESSAGE = "CCode's reply broke off. Please retry the turn."

export class CCodeError extends Error {
  constructor(status, message, code = "ccode_api_error", body) {
    super(message)
    this.name = "CCodeError"
    this.status = status
    this.code = code
    this.body = body
  }
}

// expired is the one error that means the saved key is gone, as magpie's
// sign-in mark reads it.
export function expired(message, code = "ccode_sign_in_required") {
  return Object.assign(new CCodeError(401, message, code), { signIn: "expired" })
}

export function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined
}

// vendorMessage is CCode's own words from a refusal, in both shapes it uses:
// OpenAI's {"error":{"message","type","code"}} and Anthropic's
// {"type":"error","error":{"type","message"}}.
export function vendorMessage(body, fallback) {
  if (typeof body === "string" && body.trim() && !/^\s*<(?:!doctype|html)/i.test(body)) return body.trim()
  const outer = record(body)
  const inner = record(outer?.error)
  for (const value of [inner?.message, outer?.message, outer?.detail, inner?.error]) {
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return fallback
}

// vendorCode is the refusal's code where CCode gives one. The Anthropic-shaped
// refusal carries a type and no code, so the type stands in for it.
export function vendorCode(body) {
  const outer = record(body)
  const inner = record(outer?.error)
  for (const value of [inner?.code, inner?.type, outer?.code, outer?.type]) {
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return undefined
}

export function parseJson(text) {
  if (typeof text !== "string" || !text) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

// httpError is a non-2xx answer as a CCodeError carrying the vendor's words,
// with the raw body kept for the sign-in classification.
export function httpError(status, text) {
  const body = parseJson(text)
  const message = vendorMessage(body === undefined ? text : body, `CCode answered ${status}.`)
  return new CCodeError(status, message, vendorCode(body) ?? "ccode_api_error", body === undefined ? text : body)
}

// streamError is a failure while a body is being read, as the plugin's own
// error: a cancellation is the caller's reason, the watchdog's failures are
// already classified, and anything else is the connection dropping mid-reply.
export function streamError(error, signal) {
  if (signal?.aborted) return signal.reason ?? error
  if (error instanceof CCodeError) return error
  return new CCodeError(502, BROKEN_STREAM_MESSAGE, "ccode_unreachable", error)
}

export function retryAfterMs(response) {
  const seconds = Number(response.headers.get("retry-after") ?? 2)
  const clamped = Number.isFinite(seconds) ? Math.min(30, Math.max(1, seconds)) : 2
  return clamped * 1000
}

// theVendorFailed is the class worth asking again for: a 5xx, which is either the
// API's own upstream failing or the proxy in front of it answering with nothing.
export function theVendorFailed(status) {
  return status >= 500 && status <= 599
}

export async function delay(ms, signal) {
  if (signal?.aborted) throw signal.reason
  return new Promise((resolve, reject) => {
    const done = () => {
      signal?.removeEventListener("abort", abort)
      resolve()
    }
    const timer = setTimeout(done, Math.max(0, ms))
    const abort = () => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", abort)
      reject(signal.reason)
    }
    signal?.addEventListener("abort", abort, { once: true })
  })
}

// resolveOrigin is the QA switch the template's plugins share: a loopback
// stand-in for the vendor in tests and in the QA harness, never in production.
export function resolveOrigin(configured) {
  const value = typeof configured === "string" ? configured.trim() : ""
  return value || DEFAULT_API_ORIGIN
}

// checkOrigin refuses an origin the API key must not travel to: plain http is
// only for loopback, which is where a stand-in lives.
export function checkOrigin(origin) {
  const parsed = new URL(origin)
  const loopback = LOOPBACK_HOSTS.has(parsed.hostname) || parsed.hostname.endsWith(".localhost")
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("The CCode API URL must be an http(s) URL without credentials, a query, or a fragment.")
  }
  if (parsed.protocol === "http:" && !loopback) {
    throw new Error("The CCode API URL must be https, except at a loopback address: the API key is sent to it.")
  }
  return parsed
}

export function createApi({ origin = DEFAULT_API_ORIGIN, fetchImpl = globalThis.fetch } = {}) {
  const parsed = checkOrigin(origin)
  const apiOrigin = parsed.origin
  // baseUrl as the app stores it: with /v1 on it, which is what every model's
  // `api.url` is built from.
  const baseURL = `${apiOrigin}/v1`

  function failure(error, signal, controller) {
    if (signal?.aborted) return signal.reason
    if (controller.signal.aborted) {
      return controller.signal.reason instanceof CCodeError ? controller.signal.reason : new CCodeError(504, TIMEOUT_MESSAGE, "ccode_timeout", error)
    }
    return new CCodeError(502, UNREACHABLE_MESSAGE, "ccode_unreachable", error)
  }

  async function call(url, { method = "GET", headers, body, signal, timeoutMs = 30000 } = {}) {
    signal?.throwIfAborted()
    const controller = new AbortController()
    const timer =
      timeoutMs > 0
        ? setTimeout(() => controller.abort(new CCodeError(504, TIMEOUT_MESSAGE, "ccode_timeout")), timeoutMs)
        : undefined
    const deadline = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    try {
      const response = await fetchImpl(url, { method, headers, body, signal: deadline, redirect: "error" })
      return { response, controller, signal, timer }
    } catch (error) {
      clearTimeout(timer)
      throw failure(error, signal, controller)
    }
  }

  async function text({ response, controller, signal, timer }) {
    try {
      const body = await response.text()
      return response.ok ? body : body.slice(0, ERROR_BODY_LIMIT)
    } catch (error) {
      throw failure(error, signal, controller)
    } finally {
      clearTimeout(timer)
    }
  }

  async function open(url, options = {}) {
    const started = await call(url, options)
    return { response: started.response, text: await text(started) }
  }

  // stream is a request whose body is not read here: the deadline covers the
  // headers only, and the caller's watchdog governs the body afterwards.
  async function stream(url, options = {}) {
    const started = await call(url, options)
    clearTimeout(started.timer)
    return started.response
  }

  async function json(url, options = {}) {
    for (let attempt = 1; ; attempt += 1) {
      const { response, text: body } = await open(url, options)
      if (response.ok) {
        const parsed = parseJson(body)
        if (parsed === undefined) throw new CCodeError(502, "CCode returned an invalid response.", "ccode_invalid_response", body)
        return parsed
      }
      if (!theVendorFailed(response.status) || attempt >= RETRY_ATTEMPTS) throw httpError(response.status, body)
      const wait = response.headers.get("retry-after") ? retryAfterMs(response) : RETRY_DELAYS_MS[attempt - 1]
      options.onRetry?.({ status: response.status, attempt, waitMs: wait })
      await delay(wait, options.signal)
    }
  }

  return { apiOrigin, baseURL, fetchImpl, open, stream, json }
}
