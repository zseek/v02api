import { createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { ApiError, invalid } from './errors'
import type { Prompt } from './v0'

const part = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({ type: z.literal('image_url'), image_url: z.object({ url: z.string().min(1) }) }),
  z.object({ type: z.literal('file'), file: z.object({ file_data: z.string().min(1), filename: z.string().optional() }) }),
])
const schema = z.object({
  model: z.string().trim().min(1),
  messages: z.array(z.object({
    role: z.enum(['system', 'developer', 'user', 'assistant']),
    content: z.union([z.string(), z.array(part), z.null()]),
    tool_calls: z.array(z.unknown()).optional(),
    function_call: z.unknown().optional(),
  })).min(1),
  stream: z.boolean().optional(),
  stream_options: z.object({ include_usage: z.boolean().optional() }).nullish(),
  n: z.literal(1).nullish(),
  tools: z.array(z.unknown()).max(0).nullish(),
  functions: z.array(z.unknown()).max(0).nullish(),
})

const markerPattern = /(?:^|\n\n)\[\]\(v0:\/\/([\w-]+)\/([\w-]+)\/([\da-f]{32})\)\s*$/
export const forkNotice = '> 已新建 v0 对话，并带入客户端保留的历史。'

export interface Turn {
  model: string
  stream: boolean
  includeUsage: boolean
  entries: Entry[]
  previous: number
  prompt: Prompt
}

type Entry = {
  role: 'user' | 'assistant'
  text: string
  attachments: string[]
}

export async function readTurn(request: Request) {
  let value: unknown
  try { value = await request.json() } catch { throw invalid('Expected a JSON request body', 'body') }
  return prepareTurn(value)
}

function prepareTurn(value: unknown): Turn {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!
    const path = issue.path.join('.') || 'body'
    if (path === 'tools' || path === 'functions') throw invalid('v0 does not support client-side tools; disable tools/MCP in the client', path)
    if (path === 'n') throw invalid('Only n=1 is supported', path)
    throw invalid(issue.message, path)
  }
  const input = parsed.data
  if (input.messages.at(-1)?.role !== 'user') throw invalid('The final message must have role user', 'messages')
  const entries: Entry[] = []
  const system: string[] = []
  let previous = -1
  for (const { role, content, tool_calls, function_call } of input.messages) {
    if (tool_calls?.length || function_call != null) throw invalid('Tool call history is not supported', 'messages')
    const text: string[] = []
    const attachments: string[] = []
    if (typeof content === 'string') text.push(content)
    else for (const item of content ?? []) {
      if (item.type === 'text') text.push(item.text)
      else if (role !== 'user') throw invalid('Only user messages can contain attachments', 'messages')
      else if (item.type === 'image_url') attachments.push(attachmentUrl(item.image_url.url))
      else {
        const { file_data, filename } = item.file
        attachments.push(attachmentUrl(file_data.startsWith('data:') ? file_data : `data:${mimeType(filename)};base64,${file_data}`))
      }
    }
    const joined = text.join('\n')
    if (role === 'system' || role === 'developer') {
      if (joined) system.push(joined)
    } else {
      if (role === 'assistant') previous = entries.length
      entries.push({ role, text: joined, attachments })
    }
  }
  const text: string[] = []
  const attachments: { url: string }[] = []
  for (let i = previous + 1; i < entries.length; i++) {
    const entry = entries[i]!
    if (entry.text.trim()) text.push(entry.text)
    for (const url of entry.attachments) attachments.push({ url })
  }
  if (!text.length && !attachments.length) throw invalid('Provide a non-empty user message or an attachment', 'messages')
  return {
    model: input.model,
    stream: input.stream ?? false,
    includeUsage: input.stream_options?.include_usage ?? false,
    entries,
    previous,
    prompt: {
      message: text.join('\n\n') || '请查看附件。',
      attachments: attachments.length ? attachments : undefined,
      systemPrompt: system.length ? system.join('\n\n') : undefined,
      modelConfiguration: { modelId: input.model, imageGenerations: false },
    },
  }
}

function attachmentUrl(value: string) {
  if (/^data:[\w.+/-]+;base64,[A-Za-z0-9+/]+={0,2}$/i.test(value)) return value
  const url = URL.parse(value)
  if (url?.protocol === 'https:' && !url.username && !url.password) return value
  throw invalid('Attachments must use a public HTTPS URL or a base64 data URI', 'messages')
}

function mimeType(filename?: string) {
  switch (filename?.split('.').at(-1)?.toLowerCase()) {
    case 'pdf': return 'application/pdf'
    case 'png': return 'image/png'
    case 'jpg': case 'jpeg': return 'image/jpeg'
    case 'webp': return 'image/webp'
    case 'gif': return 'image/gif'
    case 'txt': case 'md': case 'csv': return 'text/plain'
    default: return 'application/octet-stream'
  }
}

function normalize(text: string) { return text.replace(/\r\n/g, '\n').trim() }

function signature(key: string, chatId: string, messageId: string, entries: Entry[], end: number, answer: string) {
  const mac = createHmac('sha256', key).update(`v02api/v1:${chatId}:${messageId}\n`)
  for (let i = 0; i < end; i++) {
    const entry = entries[i]!
    mac.update(JSON.stringify([entry.role, normalize(entry.text), entry.attachments])).update('\n')
  }
  return mac.update(normalize(answer)).digest().subarray(0, 16)
}

export function continuation(turn: Turn, key: string) {
  const reply = turn.entries[turn.previous]?.text.replace(/\r\n/g, '\n')
  const match = reply?.match(markerPattern)
  const [, chatId, messageId, tag] = match ?? []
  if (reply === undefined || !chatId || !messageId || !tag) return
  const expected = signature(key, chatId, messageId, turn.entries, turn.previous, reply.slice(0, match?.index))
  if (timingSafeEqual(expected, Buffer.from(tag, 'hex'))) return { chatId, messageId }
}

export function marker(turn: Turn, key: string, chatId: string, id: string, answer: string) {
  if (!/^[\w-]+$/.test(chatId) || !/^[\w-]+$/.test(id)) {
    throw new ApiError(502, 'Invalid v0 chat or message ID', 'invalid_upstream_response')
  }
  const tag = signature(key, chatId, id, turn.entries, turn.entries.length, answer).toString('hex')
  return `\n\n[](v0://${chatId}/${id}/${tag})`
}

export function forkPrompt(turn: Turn) {
  const history: string[] = []
  for (let i = 0; i <= turn.previous; i++) {
    const { role, text, attachments } = turn.entries[i]!
    const prose = role === 'assistant' ? text.replace(markerPattern, '').trim().replace(`${forkNotice}\n\n`, '') : text
    const omitted = attachments.length ? `\n[${attachments.length} historical attachment(s) omitted]` : ''
    if (prose || omitted) history.push(`${role}: ${prose}${omitted}`)
  }
  return `Earlier conversation, for context only:\n\n${history.join('\n\n')}\n\n---\n\nCurrent user message:\n${turn.prompt.message}`
}
