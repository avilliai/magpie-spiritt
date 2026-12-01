import test from "node:test"
import assert from "node:assert/strict"
import { createPlugin, readCredentials, VIRTUAL_BASE } from "./index.mjs"
import { extractCookie, parseBilling, parseCookieExpiry, workspaceOrigin } from "./spiritt.mjs"
import { ToolBridge } from "./prompt.mjs"

test("workspaceOrigin validates spiritt.app subdomains", () => {
  assert.equal(workspaceOrigin("https://947808c5cf.spiritt.app/"), "https://947808c5cf.spiritt.app")
  assert.throws(() => workspaceOrigin("http://947808c5cf.spiritt.app"))
  assert.throws(() => workspaceOrigin("https://evil.example.com"))
  assert.throws(() => workspaceOrigin("https://947808c5cf.spiritt.app/chat"))
})

test("extractCookie handles raw token and Cookie header", () => {
  assert.equal(extractCookie("abc.def_123"), "abc.def_123")
  assert.equal(
    extractCookie("ph_foo=bar; __Host-spiritt-function=tok_123.xyz; other=1"),
    "tok_123.xyz",
  )
  assert.throws(() => extractCookie("ph_foo=bar"))
  assert.throws(() => extractCookie("a=1\nb=2"))
})

test("parseCookieExpiry decodes base64url payload", () => {
  const payload = Buffer.from(JSON.stringify({ e: 1700000000 })).toString("base64url")
  assert.equal(parseCookieExpiry(`${payload}.sig`), 1700000000 * 1000)
  assert.equal(parseCookieExpiry("invalid"), null)
})

test("readCredentials supports JSON key and separate fields", () => {
  const fromJson = readCredentials({
    type: "api",
    key: JSON.stringify({ origin: "https://947808c5cf.spiritt.app", cookie: "tok_1" }),
  })
  assert.deepEqual(fromJson, { origin: "https://947808c5cf.spiritt.app", cookie: "tok_1" })

  const fromFields = readCredentials({
    type: "api",
    key: "__Host-spiritt-function=tok_2",
    workspaceOrigin: "https://947808c5cf.spiritt.app",
  })
  assert.deepEqual(fromFields, { origin: "https://947808c5cf.spiritt.app", cookie: "tok_2" })
})

test("ToolBridge formats prompt and parses tool_calls", () => {
  const bridge = new ToolBridge([
    {
      type: "function",
      function: {
        name: "get_weather",
        parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
      },
    },
  ])
  const prompt = bridge.prompt([{ role: "user", content: "Weather in Tokyo?" }])
  assert.match(prompt, /CLIENT FUNCTION PROTOCOL/)
  const parsed = bridge.parse(
    JSON.stringify({ content: null, tool_calls: [{ name: "get_weather", arguments: { city: "Tokyo" } }] }),
  )
  assert.equal(parsed.finishReason, "tool_calls")
  assert.equal(parsed.message.tool_calls.length, 1)
  assert.equal(parsed.message.tool_calls[0].function.name, "get_weather")
})

test("createPlugin handles authorize, models, usage, and chat completion with mocked fetch", async () => {
  const calls = []
  const mockFetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method })
    if (String(url).endsWith("/api/v1/me")) {
      return Response.json({ id: "u1", email: "User@Example.com" })
    }
    if (String(url).endsWith("/api/v1/org/billing")) {
      return Response.json({
        balance: 42.5,
        paid_balance: 30,
        daily_free: { remaining: 12.5, limit: 20, reset_at: "2026-12-02T00:00:00Z" },
      })
    }
    if (String(url).endsWith("/api/models")) {
      return Response.json({
        models: [
          {
            providerID: "kay",
            modelID: "kay-nano",
            name: "Kay Nano",
            directChat: true,
            directChatAuthoritative: true,
            thinkingLevels: ["low", "high"],
            defaultEffort: "low",
          },
        ],
      })
    }
    if (String(url).endsWith("/api/chat/start")) {
      return Response.json({ conversationId: "conv_1", operationId: "op_1" })
    }
    if (String(url).endsWith("/api/pi/conversations/conv_1/history")) {
      return Response.json({
        runRecords: [{ runId: "op_1", outcome: "completed" }],
        messages: [
          {
            role: "assistant",
            status: "complete",
            parts: [{ type: "text", text: "Hello from Spiritt!" }],
            metadata: { model: "kay-nano", usage: { input: 10, output: 5, totalTokens: 15 } },
          },
        ],
      })
    }
    return new Response("Not Found", { status: 404 })
  }

  const plugin = createPlugin({ fetchImpl: mockFetch })
  const cfg = {}
  await plugin.config(cfg)
  assert.equal(cfg.provider.spiritt.api, VIRTUAL_BASE)

  const method = plugin.auth.methods[0]
  assert.ok(method.prompts.some((p) => p.type === "password" && p.key === "cookie"))
  const authRes = await method.authorize({
    workspaceOrigin: "https://947808c5cf.spiritt.app",
    cookie: "__Host-spiritt-function=secret_tok",
  })
  assert.equal(authRes.type, "success")
  assert.equal(authRes.accountId, "user@example.com")

  const getAuth = async () => ({ type: "api", key: authRes.key })
  const models = await plugin.provider.models(cfg.provider.spiritt, { auth: await getAuth() })
  assert.ok(models["kay/kay-nano"])

  const usage = await plugin.auth.usage(getAuth)
  assert.equal(usage.user, "user@example.com")
  assert.equal(usage.windows.length, 2)
  assert.equal(usage.windows[0].amount, 12.5)

  const loaded = await plugin.auth.loader(getAuth)
  const chatRes = await loaded.fetch(`${VIRTUAL_BASE}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "kay/kay-nano",
      messages: [{ role: "user", content: "hi" }],
    }),
  })
  assert.equal(chatRes.status, 200)
  const chatJson = await chatRes.json()
  assert.equal(chatJson.choices[0].message.content, "Hello from Spiritt!")
  assert.equal(chatJson.usage.total_tokens, 15)
})

test("parseBilling rejects malformed responses", () => {
  assert.throws(() => parseBilling(null))
  assert.throws(() => parseBilling({}))
})
