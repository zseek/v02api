import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { ApiError, asApiError } from './errors'
import { chatCompletions } from './completions'
import { v0Models } from './models'
import type { Fetch } from './v0'

const models = Object.keys(v0Models).map(id => ({
  id, object: 'model', created: 0, owned_by: 'v0',
}))

export function createApp(fetcher: Fetch = fetch) {
  const app = new Hono<{ Bindings: Bun.Server<undefined> }>()
  const busy = new Set<string>()
  app.use('/v1/*', cors({ exposeHeaders: ['X-V0-Chat-Id', 'Retry-After'] }))
  app.get('/v1/models', c => c.json({ object: 'list', data: models }))
  app.post('/v1/chat/completions', c => chatCompletions(c.req.raw, fetcher, busy, c.env))
  app.notFound(() => new ApiError(404, 'Endpoint not found').response())
  app.onError(error => asApiError(error).response())
  return app
}
