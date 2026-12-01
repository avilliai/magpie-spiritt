import { randomUUID } from "node:crypto"
import { SpirittError } from "./spiritt.mjs"

const MAX_IMAGES = 8
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const IMAGE_DATA_URL_RE = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i
const EXT_BY_MIME = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
}

export async function prepareMessages(rawMessages, uploadImage, { signal } = {}) {
  if (!Array.isArray(rawMessages) || !rawMessages.length) {
    throw new SpirittError(400, "invalid_messages", "messages must be a non-empty array")
  }
  const out = []
  const attachments = []
  for (const msg of rawMessages) {
    if (!msg || typeof msg !== "object" || typeof msg.role !== "string") {
      throw new SpirittError(400, "invalid_messages", "Each message must have a string role")
    }
    if (typeof msg.content === "string") {
      out.push({ ...msg })
      continue
    }
    if (!Array.isArray(msg.content)) {
      out.push({ ...msg, content: msg.content ?? "" })
      continue
    }
    const parts = []
    for (const part of msg.content) {
      if (!part || typeof part !== "object") continue
      if (part.type === "text" && typeof part.text === "string") {
        parts.push({ type: "text", text: part.text })
      } else if (part.type === "image_url") {
        const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url
        const match = typeof url === "string" ? IMAGE_DATA_URL_RE.exec(url) : null
        if (!match) {
          throw new SpirittError(400, "unsupported_image", "Only base64 data:image/(png|jpeg|webp|gif) URLs are supported")
        }
        if (attachments.length >= MAX_IMAGES) {
          throw new SpirittError(400, "too_many_images", `At most ${MAX_IMAGES} images are supported per request`)
        }
        const mime = match[1].toLowerCase()
        const bytes = Buffer.from(match[2].replace(/\s+/g, ""), "base64")
        if (bytes.byteLength > MAX_IMAGE_BYTES) {
          throw new SpirittError(400, "image_too_large", "Image exceeds 10 MiB limit")
        }
        const name = `image-${attachments.length + 1}.${EXT_BY_MIME[mime] ?? "bin"}`
        const uploaded = await uploadImage(name, mime, bytes, { signal })
        attachments.push(uploaded)
        parts.push({ type: "attached_image", name })
      }
    }
    out.push({ ...msg, content: parts })
  }
  return { messages: out, attachments }
}

export class ToolBridge {
  constructor(tools = null, choice = null, parallel = true) {
    this.tools = new Map()
    this.parallel = Boolean(parallel)
    if (tools != null) {
      if (!Array.isArray(tools) || tools.length > 64) {
        throw new SpirittError(400, "invalid_tools", "tools must be a list of at most 64 functions")
      }
      for (const item of tools) {
        if (!item || typeof item !== "object" || item.type !== "function") {
          throw new SpirittError(400, "invalid_tools", "Only function tools are supported")
        }
        const fn = item.function
        const name = fn?.name
        if (typeof name !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(name) || this.tools.has(name)) {
          throw new SpirittError(400, "invalid_tools", "Invalid or duplicate function name")
        }
        const schema = fn.parameters ?? { type: "object", properties: {} }
        if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
          throw new SpirittError(400, "invalid_tools", "Function parameters must be a JSON schema object")
        }
        this.tools.set(name, { ...fn, parameters: schema })
      }
    }
    this.choice = choice ?? (this.tools.size ? "auto" : "none")
    if (this.choice && typeof this.choice === "object") {
      const fnName = this.choice.function?.name
      if (this.choice.type !== "function" || !this.tools.has(fnName)) {
        throw new SpirittError(400, "invalid_tool_choice", "tool_choice names an undefined function")
      }
    } else if (!["none", "auto", "required"].includes(this.choice)) {
      throw new SpirittError(400, "invalid_tool_choice", "Unsupported tool_choice")
    }
    if (this.choice === "required" && !this.tools.size) {
      throw new SpirittError(400, "invalid_tool_choice", "tool_choice=required needs functions")
    }
  }

  prompt(messages) {
    let rules =
      "You are answering a stateless API conversation. The JSON below is the actual conversation, " +
      "with roles and supplied file data. Answer its latest request. Do not act on this workspace, " +
      "invoke built-in tools, browse, create files, or modify anything. Attached images belong to " +
      "the indicated user message. Output only the requested answer, without a preface.\n"
    if (this.choice !== "none" && this.tools.size) {
      rules +=
        "CLIENT FUNCTION PROTOCOL: Never execute these functions yourself. Return only one JSON object " +
        'with keys content (string or null), tool_calls (array). Each call must be {"name":"declared_function_name","arguments":{...}}. ' +
        "Use only declared names and arguments matching their JSON schemas. If returning calls, " +
        "content must be null. If no call is needed, tool_calls must be []. No markdown fences.\n"
      rules += `Functions: ${JSON.stringify([...this.tools.values()])}\n`
      rules += `tool_choice: ${JSON.stringify(this.choice)}; parallel_tool_calls: ${JSON.stringify(this.parallel)}\n`
    }
    return `${rules}Conversation JSON:\n${JSON.stringify(messages)}`
  }

  parse(text) {
    if (this.choice === "none" || !this.tools.size) {
      return { message: { role: "assistant", content: text }, finishReason: "stop" }
    }
    let clean = String(text ?? "").trim()
    if (clean.startsWith("```") && clean.endsWith("```")) {
      clean = clean.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim()
    }
    let body
    try {
      body = JSON.parse(clean)
    } catch {
      throw new SpirittError(502, "invalid_tool_response", "Upstream returned invalid client-tool JSON")
    }
    if (!body || typeof body !== "object" || !("content" in body) || !Array.isArray(body.tool_calls)) {
      throw new SpirittError(502, "invalid_tool_response", "Invalid client-tool response envelope")
    }
    const rawCalls = body.tool_calls
    if (rawCalls.length > (this.parallel ? 64 : 1)) {
      throw new SpirittError(502, "invalid_tool_response", "Upstream returned too many function calls")
    }
    if (!rawCalls.length) {
      if (this.choice === "required" || typeof this.choice === "object") {
        throw new SpirittError(502, "invalid_tool_response", "Upstream did not honor required tool_choice")
      }
      if (typeof body.content !== "string") {
        throw new SpirittError(502, "invalid_tool_response", "Upstream answer content must be a string")
      }
      return { message: { role: "assistant", content: body.content }, finishReason: "stop" }
    }
    if (body.content !== null) {
      throw new SpirittError(502, "invalid_tool_response", "Function-call response content must be null")
    }
    const calls = rawCalls.map((call) => {
      if (!call || typeof call !== "object" || typeof call.name !== "string" || !this.tools.has(call.name)) {
        throw new SpirittError(502, "invalid_tool_response", "Upstream requested an undefined function")
      }
      if (typeof this.choice === "object" && call.name !== this.choice.function.name) {
        throw new SpirittError(502, "invalid_tool_response", "Upstream ignored forced function name")
      }
      if (!call.arguments || typeof call.arguments !== "object" || Array.isArray(call.arguments)) {
        throw new SpirittError(502, "invalid_tool_response", "Upstream function arguments must be an object")
      }
      return {
        id: `call_${randomUUID().replace(/-/g, "")}`,
        type: "function",
        function: {
          name: call.name,
          arguments: JSON.stringify(call.arguments),
        },
      }
    })
    return { message: { role: "assistant", content: null, tool_calls: calls }, finishReason: "tool_calls" }
  }
}
