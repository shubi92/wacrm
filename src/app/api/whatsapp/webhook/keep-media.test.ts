import { beforeEach, describe, expect, it, vi } from 'vitest'

// The whole webhook, with a customer's photo coming in: the message row
// is saved with its usual /api/whatsapp/media/<id> address, our own copy
// of the file is stored, and a copy that fails loses nothing.
const h = vi.hoisted(() => ({
  work: Promise.resolve() as Promise<unknown>,
  inserts: [] as { table: string; payload: Record<string, unknown> }[],
  uploads: [] as { bucket: string; path: string; bytes: Buffer; opts: unknown }[],
  getMediaUrl: vi.fn(),
  downloadMedia: vi.fn(),
  aiReply: vi.fn(),
}))

// Any query resolves to "nothing found", except the two rows the webhook
// cannot go on without. Inserts are recorded.
const ROWS: Record<string, unknown> = {
  whatsapp_config: [{ account_id: 'acct-1', user_id: 'user-1', access_token: 'wa-token' }],
  conversations: [{ id: 'conv-1', unread_count: 0 }],
}
const table = (name: string) => {
  const chain: unknown = new Proxy(() => {}, {
    get: (_t, prop) => {
      if (prop === 'then') {
        return (resolve: (v: unknown) => void) => resolve({ data: ROWS[name] ?? null, error: null, count: 0 })
      }
      if (prop === 'insert') {
        return (payload: Record<string, unknown>) => {
          h.inserts.push({ table: name, payload })
          return chain
        }
      }
      return () => chain
    },
  })
  return chain
}

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: table,
    storage: {
      from: (bucket: string) => ({
        upload: async (path: string, bytes: Buffer, opts: unknown) => {
          h.uploads.push({ bucket, path, bytes, opts })
          return { error: null }
        },
      }),
    },
  }),
}))
// Run the after-the-response work where the test can wait for it.
vi.mock('next/server', async (orig) => ({
  ...(await orig<typeof import('next/server')>()),
  after: (fn: () => Promise<unknown>) => {
    h.work = fn()
  },
}))
vi.mock('@/lib/whatsapp/webhook-signature', () => ({ verifyMetaWebhookSignature: () => true }))
vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => v,
  encrypt: (v: string) => v,
  isLegacyFormat: () => false,
}))
vi.mock('@/lib/whatsapp/meta-api', () => ({ getMediaUrl: h.getMediaUrl, downloadMedia: h.downloadMedia }))
vi.mock('@/lib/contacts/dedupe', () => ({
  findExistingContact: async () => ({ id: 'contact-1', name: 'Customer' }),
  isUniqueViolation: () => false,
}))
vi.mock('@/lib/automations/engine', () => ({ runAutomationsForTrigger: async () => {} }))
vi.mock('@/lib/flows/engine', () => ({ dispatchInboundToFlows: async () => ({ consumed: false }) }))
vi.mock('@/lib/ai/auto-reply', () => ({ dispatchInboundToAiReply: h.aiReply }))
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: async () => {} }))
vi.mock('@/lib/whatsapp/template-webhook', () => ({
  handleTemplateWebhookChange: async () => {},
  isTemplateWebhookField: () => false,
}))

import { POST } from './route'

const deliver = async (message: Record<string, unknown>) => {
  const res = await POST(
    new Request('https://x/api/whatsapp/webhook', {
      method: 'POST',
      body: JSON.stringify({
        entry: [
          {
            id: 'waba-1',
            changes: [
              {
                field: 'messages',
                value: {
                  messaging_product: 'whatsapp',
                  metadata: { display_phone_number: '966500000000', phone_number_id: 'pn-1' },
                  contacts: [{ profile: { name: 'Customer' }, wa_id: '966511111111' }],
                  messages: [{ id: 'wamid.1', from: '966511111111', timestamp: '1764600000', ...message }],
                },
              },
            ],
          },
        ],
      }),
    }),
  )
  await h.work
  return res
}
const PHOTO = { type: 'image', image: { id: '111', mime_type: 'image/jpeg' } }
const savedMessage = () => h.inserts.find((i) => i.table === 'messages')?.payload

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  h.inserts.length = 0
  h.uploads.length = 0
  h.getMediaUrl.mockResolvedValue({ url: 'https://meta.test/file', mimeType: 'image/jpeg' })
  h.downloadMedia.mockResolvedValue({ buffer: Buffer.from('JPEG'), contentType: 'image/jpeg' })
})

describe('webhook: keeping a copy of a customer’s file', () => {
  it('saves the message with its usual address and stores the file under the account', async () => {
    const res = await deliver(PHOTO)
    expect(res.status).toBe(200)
    expect(savedMessage()).toMatchObject({
      content_type: 'image',
      media_url: '/api/whatsapp/media/111',
      message_id: 'wamid.1',
    })
    expect(h.downloadMedia).toHaveBeenCalledWith({ downloadUrl: 'https://meta.test/file', accessToken: 'wa-token' })
    expect(h.uploads).toEqual([
      {
        bucket: 'inbound-media',
        path: 'account-acct-1/111',
        bytes: Buffer.from('JPEG'),
        opts: { contentType: 'image/jpeg', upsert: true },
      },
    ])
  })

  it('still saves the message, and still runs the bot, when the copy fails', async () => {
    h.downloadMedia.mockRejectedValue(new Error('Media download failed: 500'))
    const res = await deliver(PHOTO)
    expect(res.status).toBe(200)
    expect(savedMessage()).toMatchObject({ content_type: 'image', media_url: '/api/whatsapp/media/111' })
    expect(h.uploads).toEqual([])
    expect(h.aiReply).toHaveBeenCalledTimes(1)
  })

  it('keeps a voice note and a document too', async () => {
    await deliver({ type: 'audio', audio: { id: '222', mime_type: 'audio/ogg; codecs=opus' } })
    await deliver({ type: 'document', document: { id: '333', mime_type: 'application/pdf', filename: 'a.pdf' } })
    expect(h.uploads.map((u) => u.path)).toEqual(['account-acct-1/222', 'account-acct-1/333'])
  })

  it('a text message downloads and stores nothing', async () => {
    await deliver({ type: 'text', text: { body: 'hello' } })
    expect(savedMessage()).toMatchObject({ content_type: 'text', media_url: null })
    expect(h.getMediaUrl).not.toHaveBeenCalled()
    expect(h.uploads).toEqual([])
  })
})
