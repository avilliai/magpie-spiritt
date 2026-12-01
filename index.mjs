import { randomUUID } from "node:crypto"
import { completionResponse, sseResponse } from "./openai.mjs"
import { prepareMessages, ToolBridge } from "./prompt.mjs"
import {
  extractCookie,
  parseCookieExpiry,
  SpirittError,
  SpirittSession,
  workspaceOrigin,
} from "./spiritt.mjs"

export const PROVIDER_ID = "spiritt"
export const PROVIDER_NAME = "Spiritt"
export const VIRTUAL_BASE = "https://spiritt.invalid/v1"

const SEED_MODELS = {
  "kay/kay-nano": {
    name: "Kay Nano",
    limit: { context: 128000, output: 16384 },
    tool_call: true,
    reasoning: true,
    attachment: true,
    modalities: { input: ["text", "image"], output: ["text"] },
  },
}

function errorJson(status, message, type = "spiritt_error") {
  return new Response(JSON.stringify({ error: { message, type } }), {
    status,
    headers: { "Content-Type": "application/json" },
  })
}

export function readCredentials(auth) {
  if (!auth || typeof auth !== "object") return null
  const raw = auth.key ?? auth.access
  let origin = auth.workspaceOrigin ?? auth.metadata?.workspaceOrigin ?? null
  let cookieText = typeof raw === "string" ? raw.trim() : ""

  if (cookieText.startsWith("{")) {
    try {
      const parsed = JSON.parse(cookieText)
      if (parsed && typeof parsed === "object") {
        origin = parsed.origin ?? origin
        cookieText = parsed.cookie ?? ""
      }
    } catch {
      return null
    }
  }

  if (!origin || !cookieText) return null
  try {
    return {
      origin: workspaceOrigin(origin),
      cookie: extractCookie(cookieText),
    }
  } catch {
    return null
  }
}

function mapCatalogModel(m) {
  const id = `${m.providerID ?? ""}/${m.modelID ?? ""}`
  const levels = Array.isArray(m.thinkingLevels) ? m.thinkingLevels : []
  return [
    id,
    {
      name: m.name || m.displayName || id,
      limit: {
        context: Number(m.contextWindow || m.contextLength || 128000),
        output: Number(m.maxOutputTokens || 16384),
      },
      tool_call: true,
      reasoning: levels.length > 0,
      attachment: true,
      modalities: { input: ["text", "image"], output: ["text"] },
    },
  ]
}

export function createPlugin({ client, fetchImpl = globalThis.fetch } = {}) {
  const sessions = new Map()

  function sessionFor(auth, getAuth) {
    const creds = readCredentials(auth)
    if (!creds) {
      throw new SpirittError(401, "missing_credentials", "Spiritt workspace origin and cookie are required", {
        expired: true,
      })
    }
    const cacheKey = `${creds.origin}|${creds.cookie}`
    let session = sessions.get(cacheKey)
    if (!session) {
      session = new SpirittSession({
        origin: creds.origin,
        cookie: creds.cookie,
        fetchImpl,
        onCookieRotated: async (newCookie) => {
          sessions.delete(cacheKey)
          sessions.set(`${creds.origin}|${newCookie}`, session)
          const current = (await getAuth?.().catch(() => null)) ?? auth
          const payload = JSON.stringify({ origin: creds.origin, cookie: newCookie })
          if (current?.type === "oauth") {
            await client?.auth?.set?.({
              path: { id: PROVIDER_ID },
              body: {
                type: "oauth",
                access: payload,
                refresh: current.refresh ?? "",
                expires: parseCookieExpiry(newCookie) ?? 0,
                accountId: current.accountId,
              },
            })
          } else {
            await client?.auth?.set?.({
              path: { id: PROVIDER_ID },
              body: { type: "api", key: payload },
            })
          }
        },
      })
      sessions.set(cacheKey, session)
    }
    return session
  }

  return {
    async config(cfg) {
      cfg.provider ??= {}
      const existing = cfg.provider[PROVIDER_ID] ?? {}
      cfg.provider[PROVIDER_ID] = {
        name: PROVIDER_NAME,
        npm: "@ai-sdk/openai-compatible",
        api: VIRTUAL_BASE,
        ...existing,
        models: {
          ...SEED_MODELS,
          ...(existing.models ?? {}),
        },
      }
    },

    provider: {
      id: PROVIDER_ID,
      async models(provider, { auth } = {}) {
        const creds = readCredentials(auth)
        if (!creds) return provider?.models ?? SEED_MODELS
        try {
          const session = sessionFor(auth)
          const list = await session.models()
          const usable = list.filter((m) => !(m.directChatAuthoritative && !m.directChat))
          if (usable.length) {
            return Object.fromEntries(usable.map(mapCatalogModel))
          }
        } catch {}
        return provider?.models ?? SEED_MODELS
      },
    },

    auth: {
      provider: PROVIDER_ID,
      maxConcurrency: 1,
      methods: [
        {
          type: "api",
          label: "Spiritt Workspace Cookie (__Host-spiritt-function)",
          prompts: [
            {
              type: "text",
              key: "workspaceOrigin",
              message: "Workspace URL (e.g. https://947808c5cf.spiritt.app)",
              placeholder: "https://xxxxxxxxxx.spiritt.app",
              validate: (v) => {
                try {
                  workspaceOrigin(v)
                  return undefined
                } catch (err) {
                  return err?.message ?? "Invalid workspace URL"
                }
              },
            },
            {
              type: "password",
              key: "cookie",
              message: "Cookie (__Host-spiritt-function=... or raw token)",
              placeholder: "__Host-spiritt-function=...",
              validate: (v) => {
                try {
                  extractCookie(v)
                  return undefined
                } catch (err) {
                  return err?.message ?? "Invalid cookie"
                }
              },
            },
          ],
          async authorize(inputs = {}) {
            try {
              const origin = workspaceOrigin(inputs.workspaceOrigin)
              const cookie = extractCookie(inputs.cookie ?? inputs.key)
              const session = new SpirittSession({ origin, cookie, fetchImpl })
              const identity = await session.me()
              return {
                type: "success",
                key: JSON.stringify({ origin, cookie: session.cookie }),
                accountId: identity.email,
                name: identity.email,
              }
            } catch (err) {
              return {
                type: "failed",
                error: err?.message ?? "Failed to verify Spiritt workspace cookie",
              }
            }
          },
        },
      ],

      async loader(getAuth) {
        return {
          baseURL: VIRTUAL_BASE,
          apiKey: "spiritt-plugin",
          async fetch(input, init = {}) {
            const req = input instanceof Request ? new Request(input, init) : null
            const url = new URL(req ? req.url : String(input))
            const method = req ? req.method : (init.method ?? "GET")
            if (url.origin !== new URL(VIRTUAL_BASE).origin || method !== "POST" || !url.pathname.endsWith("/chat/completions")) {
              return errorJson(404, "Spiritt plugin only serves POST /chat/completions", "not_found")
            }

            const signal = req ? req.signal : init.signal
            let body
            try {
              const rawText = req
                ? await req.text()
                : typeof init.body === "string"
                  ? init.body
                  : await new Response(init.body).text()
              body = JSON.parse(rawText)
            } catch {
              return errorJson(400, "Request body must be valid JSON", "invalid_request_error")
            }

            try {
              const auth = await getAuth()
              const session = sessionFor(auth, getAuth)
              const model = String(body.model ?? "kay/kay-nano").replace(/^spiritt\//, "")
              const bridge = new ToolBridge(body.tools, body.tool_choice, body.parallel_tool_calls ?? true)
              const { messages, attachments } = await prepareMessages(
                body.messages,
                (name, mime, bytes, opts) => session.uploadImage(name, mime, bytes, opts),
                { signal },
              )
              const result = await session.complete({
                prompt: bridge.prompt(messages),
                attachments,
                model,
                reasoningEffort: body.reasoning_effort,
                signal,
              })
              const { message, finishReason } = bridge.parse(result.text)
              const id = `chatcmpl-${randomUUID().replace(/-/g, "")}`

              if (body.stream) {
                return sseResponse({
                  id,
                  model: result.model,
                  message,
                  finishReason,
                  usage: result.usage,
                  includeUsage: Boolean(body.stream_options?.include_usage),
                })
              }
              return Response.json(
                completionResponse({
                  id,
                  model: result.model,
                  message,
                  finishReason,
                  usage: result.usage,
                  conversationId: result.conversationId,
                  upstreamModel: result.upstreamModel,
                }),
              )
            } catch (err) {
              if (err?.name === "AbortError" || err?.name === "TimeoutError") throw err
              if (err instanceof SpirittError) {
                return errorJson(err.status, err.message, err.code)
              }
              return errorJson(502, String(err?.message ?? err), "spiritt_error")
            }
          },
        }
      },

      async usage(getAuth) {
        const auth = await getAuth()
        const creds = readCredentials(auth)
        if (!creds) return null
        try {
          const session = sessionFor(auth, getAuth)
          const [identity, billing] = await Promise.all([session.me(), session.billing()])
          const windows = []
          if (billing.dailyLimit != null && billing.dailyLimit > 0 && billing.dailyRemaining != null) {
            const usedPct = Math.max(
              0,
              Math.min(100, ((billing.dailyLimit - billing.dailyRemaining) / billing.dailyLimit) * 100),
            )
            windows.push({
              name: "Daily Free",
              used: usedPct,
              amount: billing.dailyRemaining,
              limit: billing.dailyLimit,
              display: `${billing.dailyRemaining} / ${billing.dailyLimit}`,
              unit: "credits",
              ...(billing.resetAt ? { resetsAt: billing.resetAt } : {}),
            })
          }
          windows.push({
            name: "Total Balance",
            used: 0,
            amount: billing.total,
            limit: billing.total,
            display: `${billing.total} credits`,
            unit: "credits",
          })
          return {
            plan: PROVIDER_NAME,
            user: identity.email,
            windows,
          }
        } catch (err) {
          return {
            plan: PROVIDER_NAME,
            error: err?.expired
              ? "Spiritt workspace session expired; please paste a fresh __Host-spiritt-function cookie"
              : String(err?.message ?? "Failed to query Spiritt billing"),
          }
        }
      },

      async refresh(getAuth) {
        const auth = await getAuth()
        const creds = readCredentials(auth)
        if (!creds) return false
        const session = sessionFor(auth, getAuth)
        return await session.refresh()
      },
    },
  }
}

export async function SpirittPlugin({ client } = {}) {
  return createPlugin({ client })
}

export default SpirittPlugin
