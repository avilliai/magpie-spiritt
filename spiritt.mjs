import { randomBytes, randomUUID } from "node:crypto"

export const COOKIE_NAME = "__Host-spiritt-function"
const DEFAULT_POLL_INTERVAL_MS = 800
const DEFAULT_COMPLETE_TIMEOUT_MS = 180_000
const DEFAULT_HTTP_TIMEOUT_MS = 30_000

export class SpirittError extends Error {
  constructor(status, code, message, { expired = false } = {}) {
    super(message)
    this.name = "SpirittError"
    this.status = status
    this.code = code
    this.expired = expired
  }
}

export function workspaceOrigin(value) {
  const raw = typeof value === "string" ? value.trim() : ""
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    throw new SpirittError(400, "invalid_origin", "Expected one HTTPS workspace origin: https://WORKSPACE.spiritt.app")
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.port !== "" ||
    parsed.search ||
    parsed.hash ||
    (parsed.pathname !== "" && parsed.pathname !== "/") ||
    !/^[a-z0-9]{6,64}\.spiritt\.app$/i.test(parsed.hostname)
  ) {
    throw new SpirittError(400, "invalid_origin", "Expected one HTTPS workspace origin: https://WORKSPACE.spiritt.app")
  }
  return `https://${parsed.hostname.toLowerCase()}`
}

export function extractCookie(text) {
  const cleaned = (typeof text === "string" ? text.trim() : "").replace(/\\+_/g, "_")
  if (!cleaned || cleaned.length > 65536 || /[\r\n]/.test(cleaned)) {
    throw new SpirittError(400, "invalid_cookie", "Cookie must be a single non-empty line, at most 64 KiB")
  }
  if (!cleaned.includes("=")) {
    if (!/^[A-Za-z0-9_.-]+$/.test(cleaned)) {
      throw new SpirittError(400, "invalid_cookie", `Expected a valid ${COOKIE_NAME} value`)
    }
    return cleaned
  }
  const matches = [...cleaned.matchAll(/(?:^|;\s*)__Host-spiritt-function=([A-Za-z0-9_.-]+)(?=;|$)/g)]
  if (matches.length !== 1) {
    throw new SpirittError(400, "invalid_cookie", `Expected exactly one ${COOKIE_NAME} cookie`)
  }
  return matches[0][1]
}

export function parseCookieExpiry(token) {
  try {
    const first = String(token ?? "").split(".")[0]
    if (!first) return null
    const padded = first.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((first.length + 3) % 4)
    const parsed = JSON.parse(Buffer.from(padded, "base64").toString("utf8"))
    const exp = Number(parsed?.e)
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : null
  } catch {
    return null
  }
}

export function uuid7() {
  const ms = BigInt(Date.now())
  const rand = randomBytes(10)
  const buf = Buffer.alloc(16)
  buf[0] = Number((ms >> 40n) & 0xffn)
  buf[1] = Number((ms >> 32n) & 0xffn)
  buf[2] = Number((ms >> 24n) & 0xffn)
  buf[3] = Number((ms >> 16n) & 0xffn)
  buf[4] = Number((ms >> 8n) & 0xffn)
  buf[5] = Number(ms & 0xffn)
  buf[6] = (rand[0] & 0x0f) | 0x70
  buf[7] = rand[1]
  buf[8] = (rand[2] & 0x3f) | 0x80
  rand.copy(buf, 9, 3, 10)
  const hex = buf.toString("hex")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function setCookiesOf(headers) {
  if (!headers) return []
  if (typeof headers.getSetCookie === "function") return headers.getSetCookie()
  const single = headers.get("set-cookie")
  return single ? [single] : []
}

function extractRotatedHostCookie(headers) {
  for (const raw of setCookiesOf(headers)) {
    const parts = raw.split(";").map((p) => p.trim())
    const [nv, ...attrs] = parts
    if (!nv || !nv.startsWith(`${COOKIE_NAME}=`)) continue
    const value = nv.slice(COOKIE_NAME.length + 1)
    if (!/^[A-Za-z0-9_.-]+$/.test(value)) continue
    let hasSecure = false
    let hasDomain = false
    let path = "/"
    for (const attr of attrs) {
      const lower = attr.toLowerCase()
      if (lower === "secure") hasSecure = true
      else if (lower.startsWith("domain=")) hasDomain = true
      else if (lower.startsWith("path=")) path = attr.slice(5).trim()
    }
    if (hasSecure && !hasDomain && path === "/") return value
  }
  return null
}

function assertRelativePath(path) {
  if (
    typeof path !== "string" ||
    !path.startsWith("/") ||
    path.startsWith("//") ||
    path.includes("\\") ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(path)
  ) {
    throw new SpirittError(400, "invalid_path", "Workspace requests must remain on the exact imported origin")
  }
}

export function parseBilling(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new SpirittError(502, "invalid_billing", "Spiritt billing response is invalid")
  }
  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null)
  const total = num(data.balance)
  if (total === null) {
    throw new SpirittError(502, "invalid_billing", "Spiritt billing response lacks balance")
  }
  const daily = data.daily_free && typeof data.daily_free === "object" ? data.daily_free : {}
  return {
    total,
    paid: num(data.paid_balance),
    dailyRemaining: num(daily.remaining),
    dailyLimit: num(daily.limit),
    resetAt: typeof daily.reset_at === "string" ? daily.reset_at : null,
  }
}

export class SpirittSession {
  constructor({
    origin,
    cookie,
    fetchImpl = globalThis.fetch,
    userAgent = "opencode-spiritt-auth/0.1.0",
    onCookieRotated = null,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    completeTimeoutMs = DEFAULT_COMPLETE_TIMEOUT_MS,
  }) {
    this.origin = workspaceOrigin(origin)
    this.cookie = extractCookie(cookie)
    this.fetchImpl = fetchImpl
    this.userAgent = userAgent
    this.onCookieRotated = onCookieRotated
    this.pollIntervalMs = pollIntervalMs
    this.completeTimeoutMs = completeTimeoutMs
    this.modelsCache = null
  }

  async rawRequest(method, path, { jsonBody, formData, signal } = {}) {
    assertRelativePath(path)
    const headers = {
      Cookie: `${COOKIE_NAME}=${this.cookie}`,
      "User-Agent": this.userAgent,
      Accept: "application/json",
      Origin: this.origin,
      Referer: `${this.origin}/`,
    }
    let body
    if (jsonBody !== undefined) {
      headers["Content-Type"] = "application/json"
      body = JSON.stringify(jsonBody)
    } else if (formData !== undefined) {
      body = formData
    }
    const timeoutSig = AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS)
    const combinedSig = signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig
    const res = await this.fetchImpl(`${this.origin}${path}`, {
      method,
      headers,
      body,
      redirect: "manual",
      signal: combinedSig,
    })
    const rotated = extractRotatedHostCookie(res.headers)
    if (rotated && rotated !== this.cookie) {
      this.cookie = rotated
      if (typeof this.onCookieRotated === "function") {
        await Promise.resolve(this.onCookieRotated(rotated, parseCookieExpiry(rotated))).catch(() => {})
      }
    }
    return res
  }

  async refresh({ signal } = {}) {
    const res = await this.rawRequest("POST", "/_auth/function/refresh", { signal })
    return res.ok
  }

  async requestJson(method, path, { jsonBody, formData, signal, retryAuth = true } = {}) {
    let res = await this.rawRequest(method, path, { jsonBody, formData, signal })
    if (retryAuth && (res.status === 401 || (res.status >= 300 && res.status < 400))) {
      const ok = await this.refresh({ signal })
      if (ok) {
        res = await this.rawRequest(method, path, { jsonBody, formData, signal })
      }
    }
    if (res.status >= 300 && res.status < 400) {
      throw new SpirittError(401, "session_expired", "Workspace session expired; paste a new cookie", { expired: true })
    }
    let data = null
    try {
      data = await res.json()
    } catch {
      throw new SpirittError(502, "upstream_invalid_response", "Spiritt upstream did not return JSON")
    }
    if (!res.ok) {
      const code = String(data?.error?.code ?? "upstream_http_error")
      const status = [401, 402, 403, 409, 429].includes(res.status) ? res.status : 502
      throw new SpirittError(status, code, `Spiritt request failed (HTTP ${res.status})`, {
        expired: res.status === 401,
      })
    }
    return data
  }

  async me({ signal } = {}) {
    const data = await this.requestJson("GET", "/api/v1/me", { signal })
    if (!data || typeof data !== "object" || typeof data.id !== "string" || typeof data.email !== "string" || !data.email.includes("@")) {
      throw new SpirittError(502, "invalid_identity", "Spiritt identity response lacks a verified id/email")
    }
    return { ...data, email: data.email.trim().toLowerCase() }
  }

  async billing({ signal } = {}) {
    const data = await this.requestJson("GET", "/api/v1/org/billing", { signal })
    return parseBilling(data)
  }

  async models({ signal, force = false } = {}) {
    if (!force && this.modelsCache) return this.modelsCache
    const data = await this.requestJson("GET", "/api/models", { signal })
    if (!data || typeof data !== "object" || !Array.isArray(data.models)) {
      throw new SpirittError(502, "invalid_models", "Spiritt model catalog is invalid")
    }
    this.modelsCache = data.models
    return data.models
  }

  async uploadImage(name, mime, bytes, { signal } = {}) {
    const form = new FormData()
    form.append("file", new Blob([bytes], { type: mime }), name)
    form.append("uploadId", `magpie-spiritt-${randomUUID().replace(/-/g, "")}`)
    const data = await this.requestJson("POST", "/api/upload", { formData: form, signal })
    if (!data || typeof data.path !== "string") {
      throw new SpirittError(502, "invalid_upload", "Spiritt upload did not return a path")
    }
    return { type: "image", name, path: data.path, mediaType: mime }
  }

  async complete({ prompt, attachments = [], model, reasoningEffort, signal } = {}) {
    const catalog = await this.models({ signal })
    const requested = model || "kay/kay-nano"
    let chosen = catalog.find((m) => `${m.providerID ?? ""}/${m.modelID ?? ""}` === requested)
    if (!chosen) {
      const refreshed = await this.models({ signal, force: true })
      chosen = refreshed.find((m) => `${m.providerID ?? ""}/${m.modelID ?? ""}` === requested)
    }
    if (!chosen) {
      throw new SpirittError(400, "unknown_model", `Unknown Spiritt model: ${requested}`)
    }
    if (chosen.directChatAuthoritative && !chosen.directChat) {
      throw new SpirittError(400, "unsupported_model", `Model ${requested} is marked unavailable for direct chat`)
    }
    const levels = Array.isArray(chosen.thinkingLevels) ? chosen.thinkingLevels : []
    let effectiveEffort = reasoningEffort || chosen.defaultEffort || "low"
    if (levels.length && !levels.includes(effectiveEffort)) {
      if (reasoningEffort) {
        throw new SpirittError(400, "unsupported_effort", `Model ${requested} does not support reasoningEffort=${reasoningEffort}`)
      }
      effectiveEffort = levels[0]
    } else if (!levels.length) {
      effectiveEffort = "off"
    }

    const requestId = uuid7()
    const submissionId = uuid7()
    const startData = await this.requestJson("POST", "/api/chat/start", {
      signal,
      jsonBody: {
        requestId,
        submissionId,
        createdAt: Date.now(),
        harness: "pi",
        text: prompt,
        attachments,
        model: { providerID: chosen.providerID, modelID: chosen.modelID },
        reasoningEffort: effectiveEffort,
        firstPromptCandidate: false,
      },
    })

    const conversationId = startData?.conversationId
    if (typeof conversationId !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(conversationId)) {
      throw new SpirittError(502, "invalid_conversation", "Spiritt did not return a valid conversationId")
    }

    const historyPath = `/api/pi/conversations/${conversationId}/history`
    const deadline = Date.now() + this.completeTimeoutMs
    let terminal = false
    try {
      while (Date.now() < deadline) {
        if (signal?.aborted) {
          throw signal.reason ?? new DOMException("Aborted", "AbortError")
        }
        const history = await this.requestJson("GET", historyPath, { signal })
        const runs = Array.isArray(history?.runRecords) ? history.runRecords : []
        const run = runs.find(
          (r) =>
            (Array.isArray(r?.messageIds) && r.messageIds.includes(submissionId)) ||
            (startData?.operationId && r?.runId === startData.operationId),
        )
        if (run && run.outcome != null) {
          terminal = true
          if (run.outcome !== "completed") {
            throw new SpirittError(502, "upstream_run_failed", `Spiritt run ended with outcome: ${run.outcome}`)
          }
          const messages = (Array.isArray(history?.messages) ? history.messages : []).filter(
            (m) => m?.role === "assistant" && m?.status === "complete",
          )
          if (!messages.length) {
            throw new SpirittError(502, "empty_upstream_answer", "Spiritt completed without an assistant answer")
          }
          const final = messages[messages.length - 1]
          const answer = (Array.isArray(final?.parts) ? final.parts : [])
            .filter((p) => p?.type === "text" && typeof p.text === "string")
            .map((p) => p.text)
            .join("")
          if (!answer) {
            throw new SpirittError(502, "empty_upstream_answer", "Spiritt did not return a text answer")
          }
          const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
          for (const m of messages) {
            const u = m?.metadata?.usage ?? {}
            usage.prompt_tokens += (Number(u.input) || 0) + (Number(u.cacheRead) || 0) + (Number(u.cacheWrite) || 0)
            usage.completion_tokens += Number(u.output) || 0
            usage.total_tokens += Number(u.totalTokens) || 0
          }
          return {
            text: answer,
            usage,
            conversationId,
            model: requested,
            upstreamModel: final?.metadata?.model ?? null,
          }
        }
        await sleep(this.pollIntervalMs, signal)
      }
      throw new SpirittError(504, "upstream_timeout", "Spiritt generation timed out")
    } finally {
      if (!terminal) {
        this.rawRequest("POST", `/api/pi/conversations/${conversationId}/abort`, {
          jsonBody: { operationId: startData?.operationId },
        }).catch(() => {})
      }
    }
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}
