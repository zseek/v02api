import { describe, expect, test } from 'bun:test'
import { createApp } from '../src/app'
import type { Fetch } from '../src/v0'

const key = 'test-v0-key'
const model = 'v0-mini'
const usage = {
  tokens: { input: 10, output: 5, cacheRead: 3, cacheWrite: 2, total: 20 },
  creditsCost: { input: 0.01, output: 0.02, cacheRead: 0.003, cacheWrite: 0.004, total: 0.037 },
}
const request = (messages: unknown[], extra = {}, token = key, headers = {}) => new Request('http://gateway/v1/chat/completions', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...headers },
  body: JSON.stringify({ model, messages, ...extra }),
})
const user = (content: string) => ({ role: 'user', content })
const chat = (id: string) => ({ object: 'chat', id })
const message = (chatId: string, id: string, text: string, finishReason: string | null = 'stop') => ({
  object: 'message', chatId, id, role: 'assistant', finishReason,
  parts: text ? [{ type: 'text', text }] : [], usage,
})

function sse(...events: object[]) {
  const text = new TextEncoder().encode(`: upstream\r\n\r\n${events.map(event => `data: ${JSON.stringify(event)}\r\n\r\n`).join('')}`)
  let index = 0
  return new Response(new ReadableStream({
    pull(controller) {
      if (index === text.length) return controller.close()
      const end = Math.min(text.length, index + 7)
      controller.enqueue(text.subarray(index, end))
      index = end
    },
  }), { headers: { 'Content-Type': 'text/event-stream' } })
}

function fixture() {
  const calls: { path: string; body: { message?: string; attachments?: { url: string }[]; systemPrompt?: string; privacy?: string; modelConfiguration?: object }; key: string | null }[] = []
  const heads = new Map<string, { id: string }>()
  let created = 0
  let sent = 0
  const fetcher: Fetch = async (url, init) => {
    const { pathname, search } = new URL(url)
    calls.push({ path: pathname + search, body: init.body ? JSON.parse(String(init.body)) : {}, key: new Headers(init.headers).get('Authorization') })
    if (pathname === '/v2/chats/stream') {
      const chatId = `chat_${++created}`
      const m = message(chatId, `msg_${++sent}`, '相同的回复')
      heads.set(chatId, m)
      return sse(chat(chatId), { object: 'message.usage', id: m.id, usage }, chat(chatId))
    }
    const [, , , chatId, , tail] = pathname.split('/')
    const head = heads.get(chatId!)
    if (!head) return Response.json({ message: 'No such chat' }, { status: 404 })
    if (tail === 'stream') {
      const m = message(chatId!, `msg_${++sent}`, '相同的回复')
      heads.set(chatId!, m)
      return sse(message(chatId!, m.id, '', null), m)
    }
    if (search === '?limit=1') return Response.json({ messages: [head] })
    if (tail === head.id) return Response.json(head)
    return Response.json({ message: 'Unknown message' }, { status: 404 })
  }
  const app = createApp(fetcher)
  async function send(messages: unknown[], token = key, headers = {}) {
    const response = await app.fetch(request(messages, {}, token, headers))
    expect(response.status).toBe(200)
    const { choices } = await response.json()
    return { chatId: response.headers.get('X-V0-Chat-Id')!, answer: choices[0].message }
  }
  return { calls, send }
}

describe('conversation routing', () => {
  test('identical first turns stay separate; a follow-up only forwards new messages', async () => {
    const { send, calls } = fixture()
    const first = await send([user('你好')])
    const other = await send([user('你好')])
    expect(other.chatId).not.toBe(first.chatId)
    const second = await send([user('你好'), first.answer, user('继续')])
    expect(second.chatId).toBe(first.chatId)
    expect(calls.at(-1)).toEqual({ path: `/v2/chats/${first.chatId}/messages/stream`, body: {
      message: '继续', modelConfiguration: { modelId: model, imageGenerations: false },
    }, key: `Bearer ${key}` })
  })

  test('regenerating a reply forks instead of appending to a newer v0 head', async () => {
    const { send, calls } = fixture()
    const first = await send([user('起点')])
    const prefix = [user('起点'), first.answer, user('第二轮')]
    await send(prefix)
    const retry = await send(prefix)
    expect(retry.chatId).not.toBe(first.chatId)
    expect(retry.answer.content).toContain('已新建 v0 对话')
    const prompt = calls.findLast(call => call.path === '/v2/chats/stream')?.body
    expect(prompt?.privacy).toBe('private')
    expect(prompt?.message).toContain('user: 起点\n\nassistant: 相同的回复')
    expect(prompt?.message).toEndWith('Current user message:\n第二轮')
    expect(prompt?.message).not.toContain('v0://')
    expect((await send([...prefix, retry.answer, user('下一轮')])).chatId).toBe(retry.chatId)
  })

  test('editing history or switching keys cannot reuse a marker', async () => {
    const { send, calls } = fixture()
    const first = await send([user('原文')])
    const edited = await send([user('改过的原文'), first.answer, user('继续')])
    const other = await send([user('原文'), first.answer, user('继续')], 'another-v0-key')
    expect(edited.chatId).not.toBe(first.chatId)
    expect(other.chatId).not.toBe(first.chatId)
    expect(calls.filter(call => call.path.includes('?limit=1'))).toEqual([])
    expect(calls.findLast(call => call.path === '/v2/chats/stream')?.key).toBe('Bearer another-v0-key')
  })

  test('explicit chat ID bypasses history inference and sends only current text and attachments', async () => {
    const { send, calls } = fixture()
    const first = await send([user('初始')])
    await send([{ role: 'developer', content: '用中文' }, { role: 'assistant', content: '旧回复' }, {
      role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: 'https://example.com/image.png' } }],
    }], key, { 'X-V0-Chat-Id': first.chatId })
    expect(calls.at(-1)?.body).toMatchObject({ message: '看图', systemPrompt: '用中文', attachments: [{ url: 'https://example.com/image.png' }] })
    expect(calls.filter(call => call.path.includes('?limit=1'))).toEqual([])
  })
})

describe('OpenAI translation', () => {
  test('streams UTF-8 reasoning and returns final prose, file paths and usage without opting in', async () => {
    const app = createApp(async () => sse(
      message('chat_1', 'msg_1', '', null),
      { object: 'message.parts.chunk', id: 'msg_1', delta: { _t: 'a', 0: [{ type: 'thinking', text: '思' }] } },
      { object: 'message.parts.chunk', id: 'msg_1', delta: { _t: 'a', 0: { text: ['思', '思考'] }, 1: [{ type: 'text', text: '你' }] } },
      { object: 'message.parts.chunk', id: 'msg_1', delta: { _t: 'a', 1: { text: ['你', '你好'] } } },
      { object: 'message.usage', id: 'msg_1', usage },
      { ...message('chat_1', 'msg_1', '', 'length'), parts: [
        { type: 'thinking', text: '思考' }, { type: 'text', text: '你好' }, { type: 'file-edit', operation: 'update', path: 'app/page.tsx' },
      ] },
    ))
    const response = await app.fetch(request([user('完成')], { stream: true, stream_options: { include_usage: false } }, key, { 'X-V0-Chat-Id': 'chat_1' }))
    const frames = (await response.text()).trim().split('\n\n').map(frame => frame.slice(6))
    expect(frames.pop()).toBe('[DONE]')
    const chunks = frames.map(frame => JSON.parse(frame))
    expect(chunks.flatMap(chunk => chunk.choices.map((choice: { delta: object }) => choice.delta))).toEqual([
      { role: 'assistant' }, { reasoning_content: '思' }, { reasoning_content: '考' },
      { content: '你好\n\n- 📝 修改 `app/page.tsx`' }, { content: expect.stringMatching(/^\n\n\[\]\(v0:\/\/chat_1\/msg_1\//) }, {},
    ])
    expect(chunks.at(-2).choices[0].finish_reason).toBe('length')
    expect(chunks.map(chunk => chunk.usage).filter(value => value != null)).toEqual([{
      prompt_tokens: 15, completion_tokens: 5, total_tokens: 20,
      prompt_tokens_details: { cached_tokens: 3, cache_write_tokens: 2 }, credit: 0.037,
    }])
    expect(chunks.at(-1).choices).toEqual([])
  })

  test('uses a real terminal reason for new chats and displays pending questions', async () => {
    const app = createApp(async url => new URL(url).pathname === '/v2/chats/stream'
      ? sse(chat('chat_1'), { object: 'message.usage', id: 'msg_1', usage: { tokens: usage.tokens } }, chat('chat_1'))
      : Response.json({ ...message('chat_1', 'msg_1', '', 'tool-calls'), parts: [{
        type: 'agent-action', name: 'ask_user_questions', summary: '等待你的选择',
        data: { questions: [{ question: '哪种配色？', options: [{ label: '蓝' }, { label: '绿' }] }] },
      }] }))
    const response = await app.fetch(request([user('改个配色')]))
    const data = await response.json()
    expect(data.choices[0].finish_reason).toBe('stop')
    expect(data.choices[0].message.content).toContain('哪种配色？：蓝 / 绿')
    expect(data.choices[0].message.content).toContain('请到 v0.app 处理')
    expect(data.usage).toEqual({
      prompt_tokens: 15, completion_tokens: 5, total_tokens: 20,
      prompt_tokens_details: { cached_tokens: 3, cache_write_tokens: 2 }, credit: 0.037,
    })
  })

  test('propagates upstream refusals as HTTP errors and never reposts', async () => {
    let calls = 0
    const app = createApp(async () => {
      calls++
      return Response.json({ code: 'content_policy_violation', message: 'Model declined' }, { status: 422 })
    })
    const response = await app.fetch(request([user('内容')], { stream: true }))
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ error: { code: 'content_policy_violation', message: 'Model declined' } })
    expect(calls).toBe(1)
  })

  test('keeps the closing prose when a completed message has only non-text parts', async () => {
    const app = createApp(async () => sse(
      message('chat_1', 'msg_1', '', null),
      {
        ...message('chat_1', 'msg_1', ''), content: '修改完成。',
        usage: { tokens: usage.tokens },
        parts: [{ type: 'file-edit', operation: 'update', path: 'app/page.tsx' }],
      },
    ))
    const response = await app.fetch(request([user('改首页')], {}, key, { 'X-V0-Chat-Id': 'chat_1' }))
    const data = await response.json()
    expect(data.choices[0].message.content.split('\n\n[](')[0]).toBe('- 📝 修改 `app/page.tsx`\n\n修改完成。')
    expect(data.usage.completion_tokens).toBe(5)
    expect(data.usage).not.toHaveProperty('credit')
  })

  test('does not report successful completion after a truncated upstream stream', async () => {
    const app = createApp(async () => sse(chat('chat_1'), { object: 'message.usage', id: 'msg_1', usage }))
    const streamed = await app.fetch(request([user('内容')], { stream: true }))
    const text = await streamed.text()
    expect(text).toContain('incomplete_upstream_stream')
    expect(text).not.toContain('[DONE]')
    const buffered = await app.fetch(request([user('内容')]))
    expect(buffered.status).toBe(502)
  })
})
