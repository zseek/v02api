import { ApiError, asApiError, invalid } from './errors'
import { pendingTask, ReasoningStream, renderContent } from './render'
import { continuation, forkNotice, forkPrompt, marker, readTurn } from './turn'
import { applyParts, events, V0Client, type Fetch, type Message, type Part, type Usage } from './v0'

const encoder = new TextEncoder()
const heartbeat = encoder.encode(': keep-alive\n\n')
const done = encoder.encode('data: [DONE]\n\n')

type State = { chatId?: string; id?: string; finished: boolean }
type Delta = { role?: 'assistant'; content?: string; reasoning_content?: string }

export async function chatCompletions(
  request: Request,
  fetcher: Fetch,
  busy: Set<string>,
  server?: Bun.Server<undefined>,
) {
  const token = request.headers.get('Authorization')?.match(/^Bearer ([^\s,]+)$/i)?.[1]
  if (!token) throw new ApiError(401, 'Provide your v0 API key as a Bearer token', 'missing_api_key')
  const key: string = token
  const explicit = request.headers.get('X-V0-Chat-Id')
  if (explicit !== null && !/^[\w-]+$/.test(explicit)) throw invalid('Invalid v0 chat ID', 'X-V0-Chat-Id')
  const turn = await readTurn(request)
  server?.timeout(request, 0)

  const aborter = new AbortController()
  const { signal } = aborter
  const client = new V0Client(key, fetcher)
  const state: State = { finished: false }
  let claimed: string | undefined
  const abort = () => {
    if (signal.aborted) return
    aborter.abort()
    if (state.chatId && state.id && !state.finished) {
      void client.stop(state.chatId, state.id).catch(() => console.warn('Could not stop v0 generation'))
    }
  }
  const dispose = () => {
    request.signal.removeEventListener('abort', abort)
    if (claimed) busy.delete(claimed)
  }
  request.signal.addEventListener('abort', abort, { once: true })
  if (request.signal.aborted) abort()

  let upstream: ReturnType<typeof events> | undefined
  let handedOff = false
  try {
    signal.throwIfAborted()
    const candidate = explicit === null ? continuation(turn, key) : undefined
    let chatId = explicit ?? candidate?.chatId
    if (chatId) {
      if (busy.has(chatId)) throw new ApiError(409, 'A response is already being generated in this v0 chat', 'chat_busy')
      busy.add(chatId)
      claimed = chatId
      if (candidate) {
        const head = await client.latest(chatId, signal).catch(error => {
          if (error instanceof ApiError && error.status === 404) return undefined
          throw error
        })
        if (head?.id !== candidate.messageId || head.role !== 'assistant' || head.finishReason === null) {
          busy.delete(chatId)
          claimed = chatId = undefined
        }
      }
    }
    const fork = !chatId && turn.previous !== -1
    const prompt = fork ? { ...turn.prompt, message: forkPrompt(turn) } : turn.prompt
    const source = events(await client.open(chatId, prompt, signal))
    upstream = source
    const opening = await source.next()
    if (!opening.done && opening.value.object === 'error') {
      const { code, message } = opening.value
      throw new ApiError(code === 'content_policy_violation' ? 422 : 502, message, code)
    }
    if (opening.done) throw incompleteStream()
    const first = opening.value
    if (!chatId && first.object === 'chat') {
      state.chatId = first.id
      busy.add(first.id)
      claimed = first.id
    } else if (chatId && first.object === 'message' && first.chatId === chatId && first.role === 'assistant') {
      state.chatId = chatId
      state.id = first.id
    } else {
      throw new ApiError(502, 'Unexpected opening event from v0', 'invalid_upstream_stream')
    }
    const resolvedChatId = state.chatId
    const headers = { 'X-V0-Chat-Id': resolvedChatId, 'Cache-Control': 'no-store' }
    const common = { id: `chatcmpl-${crypto.randomUUID()}`, created: Math.floor(Date.now() / 1000), model: turn.model }
    const base = { ...common, object: 'chat.completion.chunk' }
    const choice = (delta: Delta, finish_reason: string | null = null) => ({
      ...base,
      choices: [{ index: 0, delta, finish_reason, logprobs: null }],
      usage: null,
    })
    const reasoningStream = new ReasoningStream()
    const notice = fork ? `${forkNotice}\n\n` : ''
    let parts: Part[] = first.object === 'message' ? first.parts : []
    let usage: Usage | undefined
    let message: Message | undefined = first.object === 'message' && first.finishReason !== null ? first : undefined
    let closingChat = false

    async function* generate() {
      if (turn.stream) yield choice({ role: 'assistant' })
      if (turn.stream && notice) yield choice({ content: notice })
      while (!message && !closingChat) {
        const next = await source.next()
        signal.throwIfAborted()
        if (next.done) throw incompleteStream()
        const event = next.value
        switch (event.object) {
          case 'error':
            throw new ApiError(event.code === 'content_policy_violation' ? 422 : 502, event.message, event.code)
          case 'chat':
            if (chatId || event.id !== state.chatId) throw incompleteStream()
            closingChat = true
            state.finished = true
            break
          case 'message':
            if (event.chatId !== state.chatId || event.role !== 'assistant' || (state.id && state.id !== event.id)) throw incompleteStream()
            state.id = event.id
            if (event.finishReason !== null) {
              message = event
              state.finished = true
            } else {
              parts = event.parts
            }
            break
          case 'message.parts.chunk':
            if (state.id && state.id !== event.id) throw incompleteStream()
            state.id = event.id
            parts = applyParts(parts, event.delta)
            break
          case 'message.usage':
            if (state.id && state.id !== event.id) throw incompleteStream()
            state.id = event.id
            usage = event.usage
            break
        }
        if (turn.stream && (event.object === 'message.parts.chunk' || (event.object === 'message' && !message))) {
          const delta = reasoningStream.update(parts)
          if (delta) yield choice({ reasoning_content: delta })
        }
      }
      state.finished = true
      await source.return(undefined)
      signal.throwIfAborted()
      if (!message) {
        const id = state.id ?? (await client.latest(resolvedChatId, signal))?.id
        if (!id) throw incompleteStream()
        message = await client.message(resolvedChatId, id, signal)
      }
      if (message.role !== 'assistant' || message.chatId !== state.chatId || message.finishReason === null) throw incompleteStream()
      if (message.finishReason === 'error') throw new ApiError(502, 'v0 generation failed', 'upstream_generation_failed')
      const reasoning = reasoningStream.update(message.parts)
      // v0 can rewrite provisional prose; OpenAI deltas cannot retract it.
      let body = renderContent(message.parts, message.content ?? '')
      const pending = pendingTask(message.parts)
      if (pending) body += (body ? '\n\n' : '') + pending
      if (turn.stream) {
        if (reasoning) yield choice({ reasoning_content: reasoning })
        if (body) yield choice({ content: body })
      }
      const content = notice + body
      const seal = marker(turn, key, message.chatId, message.id, content)
      const finish = message.finishReason === 'length' ? 'length' : message.finishReason === 'content-filter' ? 'content_filter' : 'stop'
      const tokens = (usage ?? message.usage)?.tokens
      const credit = usage?.creditsCost?.total ?? message.usage?.creditsCost?.total
      const metrics = tokens ? {
        prompt_tokens: tokens.input + tokens.cacheRead + tokens.cacheWrite,
        completion_tokens: tokens.output,
        total_tokens: tokens.total,
        prompt_tokens_details: { cached_tokens: tokens.cacheRead, cache_write_tokens: tokens.cacheWrite },
        ...(credit !== undefined && { credit }),
      } : null
      return { content: content + seal, seal, reasoning, finish, metrics }
    }

    if (!turn.stream) {
      const result = await generate().next()
      if (!result.done) throw new Error('Non-streaming completion emitted a chunk')
      const { content, reasoning, finish, metrics } = result.value
      return Response.json({
        ...common, object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content, ...(reasoning && { reasoning_content: reasoning }) }, finish_reason: finish, logprobs: null }],
        usage: metrics,
      }, { headers })
    }

    async function* packets() {
      try {
        const generated = generate()
        for (;;) {
          const result = await generated.next()
          if (!result.done) {
            yield result.value
            continue
          }
          const { seal, finish, metrics } = result.value
          yield choice({ content: seal })
          yield choice({}, finish)
          if (metrics) yield { ...base, choices: [], usage: metrics }
          return true
        }
      } catch (error) {
        if (!signal.aborted) yield asApiError(error).payload()
        return false
      }
    }

    const iterator = packets()
    let cancelled = false
    let timer: ReturnType<typeof setInterval>
    const close = async () => {
      clearInterval(timer)
      dispose()
      await source.return(undefined)
    }
    const response = new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        timer = setInterval(() => {
          if (!signal.aborted && (controller.desiredSize ?? 0) > 0) controller.enqueue(heartbeat)
        }, 15_000)
      },
      async pull(controller) {
        const item = await iterator.next()
        if (cancelled) return
        if (signal.aborted) {
          controller.close()
          await close()
          return
        }
        if (item.done) {
          if (item.value) controller.enqueue(done)
          controller.close()
          await close()
        } else {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(item.value)}\n\n`))
        }
      },
      async cancel() {
        cancelled = true
        abort()
        await iterator.return(false)
        await close()
      },
    }), { headers: {
      ...headers, 'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, no-transform', 'X-Accel-Buffering': 'no',
    } })
    handedOff = true
    return response
  } catch (error) {
    await upstream?.return(undefined)
    throw error
  } finally {
    if (!handedOff) dispose()
  }
}

function incompleteStream() {
  return new ApiError(502, 'v0 stream ended without a matching completed assistant message', 'incomplete_upstream_stream')
}
