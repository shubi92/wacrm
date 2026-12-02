import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

const h = vi.hoisted(() => ({ getMediaUrl: vi.fn(), downloadMedia: vi.fn() }))
vi.mock('./meta-api', () => ({ getMediaUrl: h.getMediaUrl, downloadMedia: h.downloadMedia }))

import { keepInboundMedia, storedInboundMediaUrl } from './inbound-media'

const store = {
  uploads: [] as { bucket: string; path: string; bytes: Buffer; opts: unknown }[],
  uploadError: null as { message: string } | null,
  signed: [] as { bucket: string; path: string; seconds: number }[],
  signError: null as { message: string } | null,
  throws: false,
}
const db = {
  storage: {
    from: (bucket: string) => ({
      upload: async (path: string, bytes: Buffer, opts: unknown) => {
        if (store.throws) throw new Error('network down')
        store.uploads.push({ bucket, path, bytes, opts })
        return { error: store.uploadError }
      },
      createSignedUrl: async (path: string, seconds: number) => {
        if (store.throws) throw new Error('network down')
        store.signed.push({ bucket, path, seconds })
        return store.signError
          ? { data: null, error: store.signError }
          : { data: { signedUrl: `https://storage.test/sign/${path}?token=t` }, error: null }
      },
    }),
  },
} as unknown as SupabaseClient

const ARGS = { accountId: 'acct-1', mediaId: '111', accessToken: 'wa-token' }

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  Object.assign(store, { uploads: [], uploadError: null, signed: [], signError: null, throws: false })
  h.getMediaUrl.mockResolvedValue({ url: 'https://meta.test/file', mimeType: 'audio/ogg' })
  h.downloadMedia.mockResolvedValue({ buffer: Buffer.from('OggS'), contentType: 'audio/ogg; codecs=opus' })
})

describe('keepInboundMedia', () => {
  it('copies the file from Meta into the private bucket, under the account', async () => {
    expect(await keepInboundMedia(db, ARGS)).toBe(true)
    expect(h.getMediaUrl).toHaveBeenCalledWith({ mediaId: '111', accessToken: 'wa-token' })
    expect(h.downloadMedia).toHaveBeenCalledWith({ downloadUrl: 'https://meta.test/file', accessToken: 'wa-token' })
    expect(store.uploads).toEqual([
      {
        bucket: 'inbound-media',
        path: 'account-acct-1/111',
        bytes: Buffer.from('OggS'),
        // upsert: Meta re-delivers webhooks, the second copy must not fail.
        opts: { contentType: 'audio/ogg; codecs=opus', upsert: true },
      },
    ])
  })

  it('resolves false, never rejects, when Meta no longer has the file', async () => {
    h.getMediaUrl.mockRejectedValue(new Error('Object with ID 111 does not exist'))
    await expect(keepInboundMedia(db, ARGS)).resolves.toBe(false)
    expect(store.uploads).toEqual([])
  })

  it('resolves false when the download fails', async () => {
    h.downloadMedia.mockRejectedValue(new Error('Media download failed: 500'))
    await expect(keepInboundMedia(db, ARGS)).resolves.toBe(false)
    expect(store.uploads).toEqual([])
  })

  it('resolves false when storage refuses the file (no bucket yet, too large)', async () => {
    store.uploadError = { message: 'Bucket not found' }
    await expect(keepInboundMedia(db, ARGS)).resolves.toBe(false)
    store.uploadError = null
    store.throws = true
    await expect(keepInboundMedia(db, ARGS)).resolves.toBe(false)
  })

  it.each(['abc', '../acct-2/111', '1/2', ''])('refuses an id that is not digits (%s) before any call', async (mediaId) => {
    expect(await keepInboundMedia(db, { ...ARGS, mediaId })).toBe(false)
    expect(h.getMediaUrl).not.toHaveBeenCalled()
    expect(store.uploads).toEqual([])
  })
})

describe('storedInboundMediaUrl', () => {
  it('signs the copy under the given account for one hour', async () => {
    expect(await storedInboundMediaUrl(db, 'acct-1', '111')).toBe(
      'https://storage.test/sign/account-acct-1/111?token=t',
    )
    expect(store.signed).toEqual([{ bucket: 'inbound-media', path: 'account-acct-1/111', seconds: 3600 }])
  })

  it('is null when we hold no copy, or storage is down', async () => {
    store.signError = { message: 'Object not found' }
    expect(await storedInboundMediaUrl(db, 'acct-1', '111')).toBeNull()
    store.signError = null
    store.throws = true
    expect(await storedInboundMediaUrl(db, 'acct-1', '111')).toBeNull()
  })

  it('is null for an id that is not digits, without asking storage', async () => {
    expect(await storedInboundMediaUrl(db, 'acct-1', '../acct-2/111')).toBeNull()
    expect(store.signed).toEqual([])
  })
})
