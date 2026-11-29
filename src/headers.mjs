// The headers CCode wants, and the one value that decides whether a plan's key
// works at all. Everything here is built rather than inherited from a fetch: a
// header the app sends and we omit, or one the SDK adds and the app never sent,
// is a bug against the vendor's own client.

// The app's user agent is Bun's own default, not a CCode constant: the CLI *is*
// a Bun binary, so its fetch says `Bun/<runtime version>`. CCode gates app-only
// (Free-plan) access on a case-sensitive `Bun/` prefix, which is why this is
// sent on every /v1 request.
export const DEFAULT_USER_AGENT = "Bun/1.4.2"
export const USER_AGENT_PREFIX = "Bun/"

// Required by CCode on /v1/messages and by nothing else.
export const ANTHROPIC_VERSION = "2023-06-01"

// userAgentOf is the app's user agent as this build presents it. A value the
// vendor would read as "not the app" is refused here rather than saved and then
// surfacing as a 403 on every request.
export function userAgentOf(options) {
  const given = options?.userAgent
  if (given === undefined) return DEFAULT_USER_AGENT
  const value = typeof given === "string" ? given.trim() : ""
  if (!value.startsWith(USER_AGENT_PREFIX)) {
    throw new Error(
      `userAgent must start with "${USER_AGENT_PREFIX}": CCode answers a Free-plan key that is not presented as its own Bun app with 403 plan_required and an empty model list.`,
    )
  }
  return value
}

// apiHeaders is what the key check, the catalog and the allowance reads send:
// the credential and the app's user agent, nothing else.
export function apiHeaders({ apiKey, userAgent }) {
  return new Headers({ authorization: `Bearer ${apiKey}`, "user-agent": userAgent })
}

// modelHeaders is the app's whole set on a model request: bearer auth, a JSON
// body, SSE expected, the app's user agent, and the Anthropic version on the
// Messages path.
export function modelHeaders({ apiKey, userAgent, messages = false }) {
  const headers = new Headers({
    authorization: `Bearer ${apiKey}`,
    "content-type": "application/json",
    accept: "text/event-stream",
    "user-agent": userAgent,
  })
  if (messages) headers.set("anthropic-version", ANTHROPIC_VERSION)
  return headers
}
