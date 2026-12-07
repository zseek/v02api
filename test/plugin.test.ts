import { expect, test } from 'bun:test'
import { _internal } from '../src/plugin'
import type { Fetch } from '../src/v0'

const testAccount = (key: string) => async () => ({ type: 'api', key })
const contents = (content: string) => ({ role: 'user', content })

function chatRequest(messages: unknown[], stream = false, model = 'v0-mini') {
  return {
    method: 'POST',
    headers: { Authorization: 'Bearer caller-key', 'Content-Type': 'application/json', 'X-V0-Chat-Id': 'caller_selected_chat' },
    body: JSON.stringify({ model, messages, stream }),
  }
}

function v0Stream(...events: object[]) {
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

test('magpie uses the selected account, streams a first turn and resumes only under the same key', async () => {
  const model = 'google/gemini-4-hydrogen'
  const draft = '答案是 41。\n\n  *'
  const final = '答案是 41。\n\n- 加一得到 42。'
  const usage = { tokens: { input: 10, output: 4, cacheRead: 2, cacheWrite: 3, total: 19 }, creditsCost: { total: 0 } }
  const calls: { path: string; auth: string | null }[] = []
  const fetcher: Fetch = async (url, init) => {
    const path = new URL(url).pathname
    const auth = new Headers(init.headers).get('Authorization')
    calls.push({ path, auth })
    if (path.endsWith('/stream') && auth === 'Bearer key-a') {
      expect(JSON.parse(String(init.body)).modelConfiguration.modelId).toBe(model)
    }
    const chatId = auth === 'Bearer key-a' ? 'chat_a' : 'chat_b'
    const first = { object: 'message', id: 'msg_1', chatId, role: 'assistant', finishReason: 'stop', content: final, parts: [{ type: 'text', text: final }] }
    if (path === '/v2/chats/stream') return v0Stream(
      { object: 'chat', id: chatId },
      { object: 'message.parts.chunk', id: first.id, delta: { _t: 'a', 0: [{ type: 'text', text: draft }] } },
      ...(auth === 'Bearer key-a' ? [{ object: 'message.usage', id: first.id, usage }] : []),
      { object: 'chat', id: chatId },
    )
    if (path.endsWith('/messages/msg_1')) return Response.json(first)
    if (path.endsWith('/messages')) return Response.json({ messages: [first] })
    if (path === '/v2/chats/chat_a/messages/stream') {
      const second = { ...first, id: 'msg_2', parts: [{ type: 'text', text: '42' }] }
      return v0Stream({ ...second, finishReason: null, parts: [] }, second)
    }
    return Response.json({ message: 'Unexpected upstream request' }, { status: 404 })
  }
  const { auth } = _internal.hooks(fetcher)
  const a = await auth.loader(testAccount('key-a'))
  const b = await auth.loader(testAccount('key-b'))
  const url = `${a.baseURL}/chat/completions`
  const u1 = contents('Give me 41')
  const r1 = await a.fetch!(url, chatRequest([u1], true, model))
  expect(r1.headers.get('X-V0-Chat-Id')).toBe('chat_a')
  const frames = (await r1.text()).trim().split('\n\n')
  expect(frames.pop()).toBe('data: [DONE]')
  const chunks = frames.map(frame => JSON.parse(frame.slice(6)))
  expect(chunks.at(-1)).toMatchObject({ choices: [], usage: {
    prompt_tokens: 15, completion_tokens: 4, total_tokens: 19,
    prompt_tokens_details: { cached_tokens: 2, cache_write_tokens: 3 }, credit: 0,
  } })
  const content = chunks.map(chunk => chunk.choices[0]?.delta.content ?? '').join('')
  expect(content.split('\n\n[](')[0]).toBe(final)
  const history = [u1, { role: 'assistant', content }, contents('Add one')]
  const r2 = await a.fetch!(new Request(url, chatRequest(history, false, model)))
  expect(r2.headers.get('X-V0-Chat-Id')).toBe('chat_a')
  expect((await r2.json()).choices[0].message.content).toStartWith('42')
  const r3 = await b.fetch!(url, chatRequest(history))
  expect(r3.headers.get('X-V0-Chat-Id')).toBe('chat_b')
  expect((await r3.json()).choices[0].message.content).toContain('已新建 v0 对话')
  expect(calls.filter(call => call.path.endsWith('/stream'))).toEqual([
    { path: '/v2/chats/stream', auth: 'Bearer key-a' },
    { path: '/v2/chats/chat_a/messages/stream', auth: 'Bearer key-a' },
    { path: '/v2/chats/stream', auth: 'Bearer key-b' },
  ])
})

test('magpie receives native HTTP status for invalid credentials and refusals, without a repost', async () => {
  let calls = 0
  const { auth } = _internal.hooks(async (_url, init) => {
    calls++
    return new Headers(init.headers).get('Authorization') === 'Bearer expired'
      ? Response.json({ message: 'Invalid API key' }, { status: 401 })
      : Response.json({ code: 'content_policy_violation', message: 'Model declined' }, { status: 422 })
  })
  const expired = await auth.loader(testAccount('expired'))
  const valid = await auth.loader(testAccount('valid'))
  const init = chatRequest([contents('Run')], true)
  const bad = await expired.fetch!(`${expired.baseURL}/chat/completions`, init)
  expect(bad.status).toBe(401)
  const declined = await valid.fetch!(`${valid.baseURL}/chat/completions`, init)
  expect(declined.status).toBe(422)
  expect(await declined.json()).toMatchObject({ error: { code: 'content_policy_violation' } })
  expect(calls).toBe(2)
})

test('magpie quota shows consumed credits without inventing a limit or balance', async () => {
  const { auth } = _internal.hooks(async (url, init) => {
    if (new URL(url).pathname !== '/v2/usage/summary') return new Response(null, { status: 404 })
    if (new Headers(init.headers).get('Authorization') !== 'Bearer workspace-key') return new Response(null, { status: 401 })
    return Response.json({ credits: { total: 4.25 }, scope: { type: 'team', isTeamWide: true } })
  })
  expect(await auth.usage(testAccount('workspace-key'))).toEqual({
    windows: [{ name: 'Team usage · last 7 days', display: '4.25 credits used', aside: true }],
  })
  expect(await auth.usage(testAccount('wrong-key'))).toMatchObject({ windows: [], signIn: 'expired' })
})
