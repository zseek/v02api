import { createApp } from './app'

const app = createApp()
const server = Bun.serve({
  hostname: process.env.HOST ?? '127.0.0.1',
  port: Number(process.env.PORT ?? 17602),
  fetch(request, server) {
    return app.fetch(request, server)
  },
})
console.log(`v0 gateway listening on ${server.url}`)
