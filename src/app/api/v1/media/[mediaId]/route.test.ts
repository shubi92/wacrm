import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The file is fetched from Meta with the token of the KEY's account, never
// one the caller names, and only for a key that may read messages.
const h = vi.hoisted(() => ({
  auth: null as Error | null,
  scope: undefined as string | undefined,
  configFor: [] as string[],
  token: 'enc-token' as string | null,
  getMediaUrl: vi.fn(),
  stored: vi.fn(),
}))

vi.mock('@/lib/auth/api-context', () => ({
  requireApiKey: async (_req: Request, scope?: string) => {
    h.scope = scope
    if (h.auth) throw h.auth
    return {
      authType: 'api_key',
      accountId: 'acct-1',
      keyId: 'key-1',
      scopes: ['messages:read'],
      createdBy: null,
      supabase: {
        from: () => ({
          select: () => ({
            eq: (_col: string, account: string) => {
              h.configFor.push(account)
              return { maybeSingle: async () => ({ data: h.token ? { access_token: h.token } : null }) }
            },
          }),
        }),
      },
    }
  },
}))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (v: string) => `plain:${v}` }))
vi.mock('@/lib/whatsapp/meta-api', () => ({ getMediaUrl: h.getMediaUrl }))
vi.mock('@/lib/ai/admin-client', () => ({ supabaseAdmin: () => 'admin-db' }))
vi.mock('@/lib/whatsapp/inbound-media', async (orig) => ({
  ...(await orig<typeof import('@/lib/whatsapp/inbound-media')>()),
  storedInboundMediaUrl: h.stored,
}))

import { GET } from './route'
import { ApiError } from '@/lib/api/v1/respond'

const metaFetch = vi.fn()
const get = (mediaId: string, headers: Record<string, string> = {}) =>
  GET(new Request(`https://x/api/v1/media/${mediaId}`, { headers }), {
    params: Promise.resolve({ mediaId }),
  })

beforeEach(() => {
  h.auth = null
  h.configFor.length = 0
  h.token = 'enc-token'
  h.stored.mockReset()
  h.stored.mockResolvedValue(null)
  h.getMediaUrl.mockReset()
  h.getMediaUrl.mockResolvedValue({ url: 'https://lookaside.example/file', mimeType: 'audio/ogg' })
  metaFetch.mockReset()
  metaFetch.mockResolvedValue(
    new Response('OggS', { status: 200, headers: { 'content-type': 'audio/ogg', 'content-length': '4' } }),
  )
  vi.stubGlobal('fetch', metaFetch)
})
afterEach(() => vi.unstubAllGlobals())

describe('GET /api/v1/media/{mediaId}', () => {
  it('needs the messages:read scope; a refused key never reaches Meta', async () => {
    h.auth = new ApiError('forbidden', 'missing scope', 403)
    const res = await get('123')
    expect(h.scope).toBe('messages:read')
    expect(res.status).toBe(403)
    expect(h.getMediaUrl).not.toHaveBeenCalled()
    expect(metaFetch).not.toHaveBeenCalled()
  })

  it('downloads with the token of the key’s own account and returns the file', async () => {
    const res = await get('123')
    expect(h.configFor).toEqual(['acct-1'])
    expect(h.getMediaUrl).toHaveBeenCalledWith({ mediaId: '123', accessToken: 'plain:enc-token' })
    expect(metaFetch.mock.calls[0][1].headers.Authorization).toBe('Bearer plain:enc-token')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('audio/ogg')
    expect(res.headers.get('content-length')).toBe('4')
    expect(await res.text()).toBe('OggS')
  })

  it('serves our own copy, under the key’s account, without asking Meta or needing a token', async () => {
    h.stored.mockResolvedValue('https://storage.test/sign/account-acct-1/123?token=t')
    h.token = null
    const res = await get('123', { range: 'bytes=0-1' })
    expect(h.stored).toHaveBeenCalledWith('admin-db', 'acct-1', '123')
    expect(metaFetch.mock.calls[0][0]).toBe('https://storage.test/sign/account-acct-1/123?token=t')
    // The link carries its own token: the WhatsApp token never goes to storage.
    expect(metaFetch.mock.calls[0][1].headers).toEqual({ Range: 'bytes=0-1' })
    expect(h.getMediaUrl).not.toHaveBeenCalled()
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('OggS')
  })

  it('asks Meta when storage will not hand our copy over', async () => {
    h.stored.mockResolvedValue('https://storage.test/sign/account-acct-1/123?token=t')
    metaFetch.mockResolvedValueOnce(new Response('gone', { status: 400 }))
    const res = await get('123')
    expect(h.getMediaUrl).toHaveBeenCalledWith({ mediaId: '123', accessToken: 'plain:enc-token' })
    expect(metaFetch.mock.calls[1][0]).toBe('https://lookaside.example/file')
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('OggS')
  })

  it('passes a Range request on, and the partial answer back', async () => {
    metaFetch.mockResolvedValue(
      new Response('Og', { status: 206, headers: { 'content-type': 'audio/ogg', 'content-range': 'bytes 0-1/4' } }),
    )
    const res = await get('123', { range: 'bytes=0-1' })
    expect(metaFetch.mock.calls[0][1].headers.Range).toBe('bytes=0-1')
    expect(res.status).toBe(206)
    expect(res.headers.get('content-range')).toBe('bytes 0-1/4')
  })

  it.each(['abc', '12/34', '..', '1?x=1'])('an id that is not digits (%s) is 404 before any lookup', async (id) => {
    const res = await get(id)
    expect(res.status).toBe(404)
    expect(h.configFor).toEqual([])
    expect(h.getMediaUrl).not.toHaveBeenCalled()
  })

  it('an id Meta does not know (old, or another business’s) is 404', async () => {
    h.getMediaUrl.mockRejectedValue(new Error('Unsupported get request'))
    const res = await get('123')
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('not_found')
    expect(metaFetch).not.toHaveBeenCalled()
  })

  it('an account with no WhatsApp number is 400', async () => {
    h.token = null
    const res = await get('123')
    expect(res.status).toBe(400)
    expect(h.getMediaUrl).not.toHaveBeenCalled()
  })

  it('a failed download from Meta is 502, without Meta’s body', async () => {
    metaFetch.mockResolvedValue(new Response('secret detail', { status: 403 }))
    const res = await get('123')
    expect(res.status).toBe(502)
    expect(JSON.stringify(await res.json())).not.toContain('secret detail')
  })
})
