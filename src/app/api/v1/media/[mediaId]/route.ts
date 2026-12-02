// ============================================================
// GET /api/v1/media/{mediaId} — download one inbound media file
// (scope: messages:read).
//
// An inbound message's `media_url` is `/api/whatsapp/media/{mediaId}`,
// a dashboard route that needs a logged-in user. This is the same
// download for an API key: the file is fetched from Meta with the
// key's own account's WhatsApp token, so a media id that belongs to
// another business is refused by Meta itself.
//
// The body is the file, streamed (not the JSON envelope); failures
// use the envelope. A `Range` header is passed on to Meta, so audio
// and video can be played and seeked.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { getMediaUrl } from '@/lib/whatsapp/meta-api';
import { decrypt } from '@/lib/whatsapp/encryption';

// Meta media ids are digits. Checked because the id goes into a Graph API URL.
const MEDIA_ID = /^\d{1,64}$/;
const PASS_ON = ['content-length', 'content-range', 'accept-ranges'];

export async function GET(
  request: Request,
  { params }: { params: Promise<{ mediaId: string }> }
) {
  try {
    const ctx = await requireApiKey(request, 'messages:read');
    const { mediaId } = await params;
    if (!MEDIA_ID.test(mediaId)) return fail('not_found', 'Media not found', 404);

    const { data: config } = await ctx.supabase
      .from('whatsapp_config')
      .select('access_token')
      .eq('account_id', ctx.accountId)
      .maybeSingle();
    if (!config?.access_token) {
      return fail('whatsapp_not_configured', 'WhatsApp is not configured for this account', 400);
    }
    const accessToken = decrypt(config.access_token as string);

    // Meta keeps inbound media for a limited time; an old or foreign id fails here.
    let info: { url: string; mimeType: string };
    try {
      info = await getMediaUrl({ mediaId, accessToken });
    } catch (err) {
      console.error('[api/v1/media] lookup failed:', err instanceof Error ? err.message : err);
      return fail('not_found', 'Media not found or no longer kept by WhatsApp', 404);
    }

    const range = request.headers.get('range');
    const upstream = await fetch(info.url, {
      headers: { Authorization: `Bearer ${accessToken}`, ...(range ? { Range: range } : {}) },
      cache: 'no-store',
    });
    if (!upstream.ok || !upstream.body) {
      console.error('[api/v1/media] download failed:', upstream.status);
      return fail('media_unavailable', 'Could not download the media from WhatsApp', 502);
    }

    const headers = new Headers({
      'Content-Type': upstream.headers.get('content-type') || info.mimeType,
      'Cache-Control': 'private, max-age=86400',
    });
    for (const h of PASS_ON) {
      const v = upstream.headers.get(h);
      if (v) headers.set(h, v);
    }
    return new Response(upstream.body, { status: upstream.status, headers });
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
