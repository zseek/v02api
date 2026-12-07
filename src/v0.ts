import { patch, type Delta } from 'jsondiffpatch'
import { z } from 'zod'
import { ApiError } from './errors'

export type Fetch = (url: string, init: RequestInit) => Promise<Response>
export type Usage = { tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number } }
export type Part =
  | { type: 'text' | 'thinking'; text: string }
  | { type: 'file-read'; paths: string[] }
  | { type: 'file-edit'; operation: 'create' | 'update' | 'delete' | 'rename' | 'patch'; path: string; toPath?: string }
  | { type: 'search'; scope: 'repo' | 'web'; query: string }
  | { type: 'bash'; command: string; exitCode?: number }
  | { type: 'tool-call'; name: string; status: string; suggestedPermissions?: unknown[] }
  | { type: 'agent-action'; name: string; summary: string; data?: { questions?: { question: string; options: { label: string }[] }[] } }
const usageSchema = z.object({ tokens: z.object({
  input: z.number(), output: z.number(), cacheRead: z.number(), cacheWrite: z.number(), total: z.number(),
}) })
const idSchema = z.string().regex(/^[\w-]+$/)
const headSchema = z.object({
  id: idSchema,
  chatId: idSchema.optional(),
  role: z.enum(['user', 'assistant']),
  finishReason: z.enum(['stop', 'length', 'content-filter', 'tool-calls', 'error', 'other']).nullable(),
})
const partsSchema = z.array(z.custom<Part>(value => value !== null && typeof value === 'object' && 'type' in value && typeof value.type === 'string'))
const messageSchema = headSchema.extend({
  chatId: idSchema, content: z.string().optional(), parts: partsSchema, usage: usageSchema.optional(),
})
const headPage = z.object({ messages: z.array(headSchema) })
const eventEnvelope = z.object({ object: z.string() })
const eventId = z.object({ id: idSchema })
const eventDelta = eventId.extend({ delta: z.unknown() })
const eventUsage = eventId.extend({ usage: usageSchema })
const eventError = z.object({ message: z.string(), code: z.string().optional() })
export type Message = z.infer<typeof messageSchema>
type Event =
  | { object: 'chat'; id: string }
  | ({ object: 'message' } & Message)
  | ({ object: 'message.parts.chunk' } & z.infer<typeof eventDelta>)
  | ({ object: 'message.usage' } & z.infer<typeof eventUsage>)
  | ({ object: 'error' } & z.infer<typeof eventError>)

export type Prompt = {
  message: string
  attachments?: { url: string }[]
  systemPrompt?: string
  modelConfiguration: { modelId: string; imageGenerations: boolean }
}

const errorFields = z.object({ code: z.string().optional(), type: z.string().optional(), message: z.string().optional(), userMessage: z.string().optional() })
const errorSchema = errorFields.extend({ error: errorFields.optional() })
const usageSummarySchema = z.object({
  scope: z.object({ type: z.enum(['team', 'personal']), isTeamWide: z.boolean() }),
  credits: z.object({ total: z.number() }),
})

function parseUpstream<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value)
  if (result.success) return result.data
  throw new ApiError(502, 'Invalid v0 response', 'invalid_upstream_response')
}

async function parseJson<T>(schema: z.ZodType<T>, response: Response) {
  const value: unknown = await response.json().catch(() => undefined)
  return parseUpstream(schema, value)
}

export class V0Client {
  constructor(private readonly key: string, private readonly fetcher: Fetch) {}

  private async request(path: string, payload: object | undefined, signal: AbortSignal) {
    let response: Response
    try {
      response = await this.fetcher(`https://api.v0.dev/v2${path}`, {
        method: payload ? 'POST' : 'GET',
        headers: {
          Authorization: `Bearer ${this.key}`,
          ...(payload && { 'Content-Type': 'application/json' }),
        },
        body: payload ? JSON.stringify(payload) : undefined,
        redirect: 'error',
        signal,
      })
    } catch {
      signal.throwIfAborted()
      throw new ApiError(502, 'Could not connect to v0', 'upstream_unavailable')
    }
    if (!response.ok) {
      const parsed = errorSchema.safeParse(await response.json().catch(() => null))
      const error = parsed.success ? parsed.data.error ?? parsed.data : undefined
      throw new ApiError(
        response.status,
        error?.userMessage ?? error?.message ?? `v0 returned HTTP ${response.status}`,
        error?.code ?? null,
        null,
        error?.type,
        response.headers.get('retry-after') ?? undefined,
      )
    }
    return response
  }

  async open(chatId: string | undefined, prompt: Prompt, signal: AbortSignal) {
    const response = chatId
      ? await this.request(`${chatPath(chatId)}/messages/stream`, prompt, signal)
      : await this.request('/chats/stream', { ...prompt, privacy: 'private' }, signal)
    if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
      await response.body?.cancel()
      throw new ApiError(502, 'v0 did not return an event stream', 'invalid_upstream_response')
    }
    return response.body
  }

  async latest(chatId: string, signal: AbortSignal) {
    const response = await this.request(`${chatPath(chatId)}/messages?limit=1`, undefined, signal)
    const page = await parseJson(headPage, response)
    return page.messages[0]
  }

  async message(chatId: string, id: string, signal: AbortSignal): Promise<Message> {
    const response = await this.request(messagePath(chatId, id), undefined, signal)
    return await parseJson(messageSchema, response)
  }

  async usageSummary(signal: AbortSignal) {
    const response = await this.request('/usage/summary', undefined, signal)
    return await parseJson(usageSummarySchema, response)
  }

  async stop(chatId: string, id: string) {
    const response = await this.request(`${messagePath(chatId, id)}/stop`, {}, AbortSignal.timeout(5_000))
    await response.body?.cancel()
  }
}

function chatPath(id: string) { return `/chats/${encodeURIComponent(id)}` }
function messagePath(chatId: string, id: string) { return `${chatPath(chatId)}/messages/${encodeURIComponent(id)}` }

export async function* events(body: ReadableStream<Uint8Array>): AsyncGenerator<Event> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let data = ''
  let eof = false
  try {
    for (;;) {
      const { done, value } = await reader.read()
      eof = done
      if (done) return
      buffer += decoder.decode(value, { stream: true })
      let offset = 0
      let end: number
      while ((end = buffer.indexOf('\n', offset)) !== -1) {
        const line = buffer.slice(offset, end - (buffer[end - 1] === '\r' ? 1 : 0))
        offset = end + 1
        if (line.startsWith('data:')) {
          data += (data ? '\n' : '') + line.slice(line[5] === ' ' ? 6 : 5)
        } else if (!line && data) {
          const value: unknown = JSON.parse(data)
          data = ''
          const { object } = parseUpstream(eventEnvelope, value)
          switch (object) {
            case 'chat': yield { object, ...parseUpstream(eventId, value) }; break
            case 'message': yield { object, ...parseUpstream(messageSchema, value) }; break
            case 'message.parts.chunk': yield { object, ...parseUpstream(eventDelta, value) }; break
            case 'message.usage': yield { object, ...parseUpstream(eventUsage, value) }; break
            case 'error': yield { object, ...parseUpstream(eventError, value) }; break
          }
        }
      }
      buffer = buffer.slice(offset)
    }
  } catch (error) {
    if (error instanceof ApiError) throw error
    throw new ApiError(502, 'v0 event stream was interrupted or malformed', 'invalid_upstream_stream')
  } finally {
    if (!eof) await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export function applyParts(parts: Part[], delta: unknown): Part[] {
  if (delta == null) return parts
  // v0 reserves [[...arrayIndexes, suffix], 9, 9] for string appends.
  if (Array.isArray(delta) && delta[1] === 9 && delta[2] === 9) {
    const path: unknown = delta[0]
    if (Array.isArray(path) && typeof path.at(-1) === 'string') {
      let target: unknown = parts
      for (let i = 0; i < path.length - 1; i++) {
        const index: unknown = path[i]
        if (!Array.isArray(target) || typeof index !== 'number' || !Number.isInteger(index) || index < 0) break
        const value: unknown = target[index]
        if (typeof value === 'string' && i === path.length - 2) {
          target[index] = value + path.at(-1)
          return parts
        }
        target = value
      }
    }
    throw new ApiError(502, 'Invalid v0 string append delta', 'invalid_upstream_delta')
  }
  try {
    const result: unknown = patch(parts, delta as Delta)
    if (Array.isArray(result)) return result as Part[]
  } catch {
    // A partially applied patch is not a valid base for the next delta.
  }
  throw new ApiError(502, 'Invalid v0 parts delta', 'invalid_upstream_delta')
}
