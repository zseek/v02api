import { chatCompletions } from './completions'
import { ApiError, asApiError } from './errors'
import { v0Models } from './models'
import { V0Client, type Fetch } from './v0'

const providerId = 'v0'
// magpie routes this virtual base URL to the loader's fetch, not the network.
const baseURL = 'https://v02api.invalid/v1'

type GetAuth = () => Promise<unknown>
type ModelConfig = {
  name: string
  reasoning: boolean
  tool_call: boolean
  attachment: boolean
  modalities: { input: string[]; output: string[] }
}
type ProviderConfig = { name: string; npm: string; api: string; models: Record<string, ModelConfig> }
type Config = { provider?: Record<string, ProviderConfig> }

function apiKey(auth: unknown) {
  if (auth === null || typeof auth !== 'object' || !('type' in auth) || auth.type !== 'api' ||
      !('key' in auth) || typeof auth.key !== 'string' || !auth.key) return undefined
  return auth.key
}

function hooks(fetcher: Fetch) {
  return {
    async config(config: Config) {
      config.provider ??= {}
      config.provider[providerId] ??= {
        name: 'v0 by Vercel',
        npm: '@ai-sdk/openai-compatible',
        api: baseURL,
        models: Object.fromEntries(Object.entries(v0Models).map(([id, name]) => [id, {
          name, reasoning: true, tool_call: false, attachment: true,
          modalities: { input: ['text', 'image'], output: ['text'] },
        }])),
      }
    },
    auth: {
      provider: providerId,
      methods: [{ type: 'api', label: 'v0 API key' }],
      async loader(getAuth: GetAuth) {
        const key = apiKey(await getAuth())
        if (!key) return {}
        const busy = new Set<string>()
        return {
          baseURL,
          async fetch(input: RequestInfo | URL, init?: RequestInit) {
            try {
              const request = new Request(input, init)
              if (request.method !== 'POST' || request.url !== `${baseURL}/chat/completions`) {
                return new ApiError(404, 'v0 plugin only supports POST /v1/chat/completions').response()
              }
              request.headers.set('Authorization', `Bearer ${key}`)
              // A magpie caller does not own the selected upstream credential.
              request.headers.delete('X-V0-Chat-Id')
              return await chatCompletions(request, fetcher, busy)
            } catch (error) {
              return asApiError(error).response()
            }
          },
        }
      },
      async usage(getAuth: GetAuth) {
        const key = apiKey(await getAuth())
        if (!key) return { windows: [] }
        try {
          const { credits, scope } = await new V0Client(key, fetcher).usageSummary(AbortSignal.timeout(8_000))
          return {
            windows: [{
              name: scope.type === 'team' && scope.isTeamWide ? 'Team usage · last 7 days' : 'Usage · last 7 days',
              display: `${credits.total} credits used`,
              aside: true,
            }],
          }
        } catch (error) {
          const result = asApiError(error)
          return { windows: [], error: result.message, signIn: result.status === 401 ? 'expired' : 'kept' }
        }
      },
    },
  }
}

export const _internal = { hooks }
export default { id: 'v02api', async server() { return hooks(fetch) } }
