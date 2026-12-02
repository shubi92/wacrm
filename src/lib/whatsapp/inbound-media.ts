import type { SupabaseClient } from '@supabase/supabase-js'
import { downloadMedia, getMediaUrl } from './meta-api'

// Our own copy of what a customer sends. WhatsApp deletes an inbound
// photo, voice note, video or document about a week after it arrives
// (measured December 2026), so the webhook copies each one here when it
// lands and the media routes serve the copy before asking Meta.
//
// The bucket is PRIVATE (migration 043): these are customers' own files.
// Nothing reads it but the service role, and a browser only ever gets a
// link that stops working after an hour. A message's `media_url` stays
// `/api/whatsapp/media/<id>`; the object path is derived from the
// account and that id, so no column records it.

export const INBOUND_MEDIA_BUCKET = 'inbound-media'

/** Meta media ids are digits. Checked because the id goes into a Graph
 *  API URL and into a storage path. */
export const MEDIA_ID = /^\d{1,64}$/

const SIGNED_URL_SECONDS = 3600

const pathFor = (accountId: string, mediaId: string) =>
  `account-${accountId}/${mediaId}`

/**
 * Copy one inbound media file from Meta into our storage. Never throws:
 * a failed copy leaves the message exactly as it is today (served from
 * Meta while Meta still has the file).
 */
export async function keepInboundMedia(
  db: SupabaseClient,
  args: { accountId: string; mediaId: string; accessToken: string }
): Promise<boolean> {
  const { accountId, mediaId, accessToken } = args
  try {
    if (!MEDIA_ID.test(mediaId)) return false
    const info = await getMediaUrl({ mediaId, accessToken })
    // ponytail: the whole file is held in memory (WhatsApp's cap is 100 MB
    // for a document, 16 MB for the rest). Stream it if that ever hurts.
    const { buffer, contentType } = await downloadMedia({
      downloadUrl: info.url,
      accessToken,
    })
    const { error } = await db.storage
      .from(INBOUND_MEDIA_BUCKET)
      // upsert: Meta re-delivers a webhook it thinks we missed.
      .upload(pathFor(accountId, mediaId), buffer, {
        contentType: contentType || info.mimeType,
        upsert: true,
      })
    if (error) throw new Error(error.message)
    return true
  } catch (err) {
    console.error(
      `[inbound-media] could not keep media ${mediaId}:`,
      err instanceof Error ? err.message : err
    )
    return false
  }
}

/**
 * A link to our copy of an inbound media file, good for an hour, or null
 * when we hold no copy (a message from before this existed, or a copy
 * that failed). `accountId` must come from the caller's session or API
 * key, never from the request: it is what keeps accounts apart.
 */
export async function storedInboundMediaUrl(
  db: SupabaseClient,
  accountId: string,
  mediaId: string
): Promise<string | null> {
  if (!MEDIA_ID.test(mediaId)) return null
  try {
    const { data, error } = await db.storage
      .from(INBOUND_MEDIA_BUCKET)
      .createSignedUrl(pathFor(accountId, mediaId), SIGNED_URL_SECONDS)
    return error ? null : (data?.signedUrl ?? null)
  } catch {
    return null
  }
}
