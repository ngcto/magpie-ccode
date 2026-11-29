// Sign-in: a pasted API key, checked against the catalog endpoint the app itself
// uses as its key check. CCode has no OAuth, no loopback receiver, no device
// code and no refresh token, so there is nothing else to run.
import { CCodeError, record, vendorCode, vendorMessage } from "./api.mjs"
import { accountDigest } from "./accounts.mjs"
import { decodeModels } from "./catalog.mjs"
import { apiHeaders } from "./headers.mjs"

// SignInError is a refusal whose message is shown to the person as it stands.
export class SignInError extends Error {
  constructor(message) {
    super(message)
    this.name = "SignInError"
  }
}

const NETWORK_MESSAGE = "CCode could not be reached. Check your connection and try again."

function sentence(text) {
  return /[.!?]$/.test(text) ? text : `${text}.`
}

// refusal is CCode's answer to the key check as a sentence a person can act on.
export function refusal(error) {
  if (error instanceof SignInError) return error.message
  if (!(error instanceof CCodeError)) return NETWORK_MESSAGE
  const words = vendorMessage(error.body, error.message)
  const code = vendorCode(error.body) ?? error.code
  if (error.status === 401) {
    return `CCode rejected that API key: ${sentence(words)} Create or copy a key at ccode.si → API keys.`
  }
  if (error.status === 403 && code === "plan_required") {
    return `CCode accepted that key but refuses it from any client that is not its own app (403 plan_required): ${words}`
  }
  if (error.status === 403) return `CCode refused that key (403): ${sentence(words)}`
  if (error.status === 429) return `CCode throttled the key check from this address. Wait a minute and try again.`
  if (error.status === 404) return `CCode's key check answered 404: ${sentence(words)}`
  if (error.status === 504) return "CCode did not answer the key check in time. Try again."
  if (error.status === 502) return NETWORK_MESSAGE
  return `CCode refused that key (${error.status}): ${sentence(words)}`
}

// signIn validates a key and mints the account magpie keeps. The catalog answer
// is parsed here rather than only counted, so a key that validates but returns
// something this plugin can't read is refused now instead of at the first turn.
export async function signIn({ api, apiKey, userAgent, signal }) {
  const key = typeof apiKey === "string" ? apiKey.trim() : ""
  if (!key) throw new SignInError("Paste the CCode API key from ccode.si → API keys.")
  if (!/^[\x21-\x7e]{8,512}$/.test(key)) throw new SignInError("That does not look like a CCode API key: copy the whole key, with no spaces.")
  const headers = apiHeaders({ apiKey: key, userAgent })
  let catalog
  try {
    catalog = await api.json(`${api.baseURL}/models`, { headers, signal, timeoutMs: 20000 })
  } catch (error) {
    throw new SignInError(refusal(error))
  }
  decodeModels(catalog)
  // The key's identity and plan come from /v1/key, which the app never calls but
  // is there for exactly this. A failure here is not a bad key: the catalog has
  // already proved the key, so the account id falls back to its digest.
  const info = await api.json(`${api.baseURL}/key`, { headers, signal, timeoutMs: 10000 }).catch(() => undefined)
  const uid = accountDigest(key)
  const limits = record(info?.rate_limits)
  return {
    key,
    metadata: {
      uid,
      accountId: typeof record(info)?.id === "string" && info.id ? info.id : uid,
      ...(typeof record(info)?.prefix === "string" ? { prefix: info.prefix } : {}),
      ...(typeof record(info)?.plan === "string" ? { plan: info.plan } : {}),
      concurrency: Number.isSafeInteger(limits?.concurrent_requests) && limits.concurrent_requests > 0 ? limits.concurrent_requests : 4,
    },
  }
}
