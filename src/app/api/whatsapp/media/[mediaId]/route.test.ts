import { beforeEach, describe, expect, it, vi } from 'vitest'

// The dashboard's own media address. Our copy is served first (a link
// to the private bucket, under the CALLER's account); Meta is asked
// only for a file we hold no copy of.
const h = vi.hoisted(() => ({
  user: { id: 'user-1' } as { id: string } | null,
  accountId: 'acct-1' as string | null,
  stored: vi.fn(),
  getMediaUrl: vi.fn(),
  downloadMedia: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: h.user }, error: null }) },
    from: (table: string) => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: h.accountId ? { account_id: h.accountId } : null }),
          single: async () => ({ data: table === 'whatsapp_config' ? { access_token: 'enc' } : null, error: null }),
        }),
      }),
    }),
  }),
}))
vi.mock('@/lib/ai/admin-client', () => ({ supabaseAdmin: () => 'admin-db' }))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (v: string) => `plain:${v}` }))
vi.mock('@/lib/whatsapp/meta-api', () => ({ getMediaUrl: h.getMediaUrl, downloadMedia: h.downloadMedia }))
vi.mock('@/lib/whatsapp/inbound-media', async (orig) => ({
  ...(await orig<typeof import('@/lib/whatsapp/inbound-media')>()),
  storedInboundMediaUrl: h.stored,
}))

import { GET } from './route'

const get = (mediaId: string) =>
  GET(new Request(`https://x/api/whatsapp/media/${mediaId}`), { params: Promise.resolve({ mediaId }) })

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  h.user = { id: 'user-1' }
  h.accountId = 'acct-1'
  h.stored.mockResolvedValue(null)
  h.getMediaUrl.mockResolvedValue({ url: 'https://meta.test/file', mimeType: 'image/jpeg' })
  h.downloadMedia.mockResolvedValue({ buffer: Buffer.from('JPEG'), contentType: 'image/jpeg' })
})

describe('GET /api/whatsapp/media/{mediaId}', () => {
  it('sends the browser to our copy, looked up under the caller’s own account', async () => {
    h.stored.mockResolvedValue('https://storage.test/sign/account-acct-1/111?token=t')
    const res = await get('111')
    expect(h.stored).toHaveBeenCalledWith('admin-db', 'acct-1', '111')
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('https://storage.test/sign/account-acct-1/111?token=t')
    // Cached for less than the link's hour, and never by a shared cache.
    expect(res.headers.get('cache-control')).toBe('private, max-age=3000')
    expect(h.getMediaUrl).not.toHaveBeenCalled()
  })

  it('falls back to Meta for a file we hold no copy of (an older message)', async () => {
    const res = await get('111')
    expect(h.getMediaUrl).toHaveBeenCalledWith({ mediaId: '111', accessToken: 'plain:enc' })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/jpeg')
    expect(await res.text()).toBe('JPEG')
  })

  it.each(['abc', '12x', '..', '1?x=1'])('an id that is not digits (%s) is 400 before any lookup', async (id) => {
    const res = await get(id)
    expect(res.status).toBe(400)
    expect(h.stored).not.toHaveBeenCalled()
    expect(h.getMediaUrl).not.toHaveBeenCalled()
  })

  it('a caller who is not logged in gets 401 and no link', async () => {
    h.user = null
    const res = await get('111')
    expect(res.status).toBe(401)
    expect(h.stored).not.toHaveBeenCalled()
  })

  it('a user with no account gets 403 and no link', async () => {
    h.accountId = null
    const res = await get('111')
    expect(res.status).toBe(403)
    expect(h.stored).not.toHaveBeenCalled()
  })
})
