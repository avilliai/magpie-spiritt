const enc = new TextEncoder()

export function completionResponse({ id, model, message, finishReason, usage, conversationId, upstreamModel }) {
  return {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: finishReason }],
    usage,
    ...(conversationId ? { spiritt_conversation_id: conversationId } : {}),
    ...(upstreamModel ? { spiritt_upstream_model: upstreamModel } : {}),
  }
}

export function sseResponse({ id, model, message, finishReason, usage, includeUsage = false }) {
  const created = Math.floor(Date.now() / 1000)
  const chunk = (delta, finish = null, extra = {}) =>
    enc.encode(
      `data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta, finish_reason: finish }],
        ...extra,
      })}\n\n`,
    )

  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(chunk({ role: "assistant", content: "" }))
      if (Array.isArray(message.tool_calls) && message.tool_calls.length) {
        controller.enqueue(
          chunk({
            tool_calls: message.tool_calls.map((c, index) => ({ index, ...c })),
          }),
        )
      } else {
        const text = String(message.content ?? "")
        for (let i = 0; i < text.length; i += 120) {
          controller.enqueue(chunk({ content: text.slice(i, i + 120) }))
        }
      }
      controller.enqueue(chunk({}, finishReason))
      if (includeUsage && usage) {
        controller.enqueue(chunk({}, null, { choices: [], usage }))
      }
      controller.enqueue(enc.encode("data: [DONE]\n\n"))
      controller.close()
    },
  })

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
    },
  })
}
