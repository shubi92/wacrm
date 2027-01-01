import { getMediaUrl } from '@/lib/whatsapp/meta-api'
import type { InboundMedia } from '@/lib/ai/handoff'
import type { InboundVoiceNote } from '@/lib/ai/voice'

// Turns one inbound Meta message into what we store. Lives outside
// route.ts because a route file may only export route handlers and
// config; the webhook handler is its only production caller.

export interface WhatsAppMessage {
  id: string
  from: string
  timestamp: string
  type: string
  text?: { body: string }
  image?: { id: string; mime_type: string; caption?: string }
  video?: { id: string; mime_type: string; caption?: string }
  document?: { id: string; mime_type: string; filename?: string; caption?: string }
  audio?: { id: string; mime_type: string }
  sticker?: { id: string; mime_type: string }
  location?: { latitude: number; longitude: number; name?: string; address?: string }
  reaction?: { message_id: string; emoji: string }
  /**
   * Set when the customer taps a button or list row on an interactive
   * message we sent. `button_reply.id` / `list_reply.id` is whatever id
   * we put on the button/row when sending — the Flows engine uses this
   * to advance the per-contact run.
   */
  interactive?: {
    type: 'button_reply' | 'list_reply'
    button_reply?: { id: string; title: string }
    list_reply?: { id: string; title: string; description?: string }
  }
  /**
   * Set when the customer taps a QUICK_REPLY button on a *template* we sent.
   * Distinct from `interactive` above: template taps arrive as type 'button'
   * with this flat shape, not as `interactive.button_reply`. `text` is the
   * visible label, `payload` the value registered with the template.
   */
  button?: { text?: string; payload?: string }
  /**
   * Set when type is 'unsupported': Meta held the content back and names at most what it was
   * ('poll_creation', 'edit', …), beside an error code (131051 unknown type, 131060 unavailable).
   */
  unsupported?: { type?: string }
  errors?: { code?: number; title?: string }[]
  /** Present when the customer swipe-replies to one of our messages. */
  context?: { id: string }
}

/**
 * The voice note the AI auto-reply bot should listen to, when this
 * inbound is an audio message. Typed text never yields one.
 */
export function inboundVoiceNote(
  message: WhatsAppMessage,
  accessToken: string
): InboundVoiceNote | undefined {
  if (message.type !== 'audio' || !message.audio?.id) return undefined
  return {
    mediaId: message.audio.id,
    whatsappMessageId: message.id,
    accessToken,
  }
}

/**
 * The video, photo or document the AI auto-reply bot should acknowledge.
 * With or without a caption: the bot's context holds no media rows, so a
 * caption never reaches the model. A document's file name isn't one.
 */
export function inboundMedia(message: WhatsAppMessage): InboundMedia | undefined {
  const kind = message.type
  if (kind !== 'video' && kind !== 'image' && kind !== 'document') return undefined
  return { kind, caption: message[kind]?.caption?.trim() || undefined }
}

/**
 * The Meta media id of the file this inbound carries (photo, video,
 * document, voice note or sticker), for keeping our own copy of it.
 */
export function inboundMediaId(message: WhatsAppMessage): string | undefined {
  switch (message.type) {
    case 'image':
    case 'video':
    case 'document':
    case 'audio':
    case 'sticker':
      return message[message.type]?.id
    default:
      return undefined
  }
}

export async function parseMessageContent(
  message: WhatsAppMessage,
  accessToken: string
): Promise<{
  contentText: string | null
  mediaUrl: string | null
  mediaType: string | null
  /**
   * For interactive button / list replies: the stable id of the tapped
   * option (whatever we put on the button when sending). Used by the
   * Flows engine to advance the per-contact run; persisted to
   * `messages.interactive_reply_id` so the inbox bubble can render the
   * tap with the right affordance. Null for everything else.
   */
  interactiveReplyId: string | null
}> {
  // getMediaUrl signature is (mediaId, accessToken) — earlier code had
  // the args swapped, so every verification hit an invalid Meta URL and
  // fell through to the catch block, leaving mediaUrl as null. That's
  // why images showed up as empty bubbles in the inbox.
  const verifyAndBuildUrl = async (
    mediaId: string
  ): Promise<string | null> => {
    try {
      await getMediaUrl({ mediaId, accessToken })
      return `/api/whatsapp/media/${mediaId}`
    } catch (error) {
      console.error(
        `Failed to verify media ${mediaId} with Meta:`,
        error instanceof Error ? error.message : error
      )
      return null
    }
  }

  // Default shape — each case overrides only the fields it cares about.
  // Keeps the new `interactiveReplyId` field DRY across every return site.
  const empty = {
    contentText: null,
    mediaUrl: null,
    mediaType: null,
    interactiveReplyId: null,
  }

  switch (message.type) {
    case 'text':
      return { ...empty, contentText: message.text?.body || null }

    case 'image':
      if (message.image?.id) {
        return {
          ...empty,
          contentText: message.image.caption || null,
          mediaUrl: await verifyAndBuildUrl(message.image.id),
          mediaType: message.image.mime_type,
        }
      }
      return empty

    case 'video':
      if (message.video?.id) {
        return {
          ...empty,
          contentText: message.video.caption || null,
          mediaUrl: await verifyAndBuildUrl(message.video.id),
          mediaType: message.video.mime_type,
        }
      }
      return empty

    case 'document':
      if (message.document?.id) {
        return {
          ...empty,
          contentText:
            message.document.caption || message.document.filename || null,
          mediaUrl: await verifyAndBuildUrl(message.document.id),
          mediaType: message.document.mime_type,
        }
      }
      return empty

    case 'audio':
      if (message.audio?.id) {
        return {
          ...empty,
          mediaUrl: await verifyAndBuildUrl(message.audio.id),
          mediaType: message.audio.mime_type,
        }
      }
      return empty

    case 'sticker':
      // Stickers are images under the hood. Treat them as such so the
      // MessageBubble renders the <img>. The caller maps the DB
      // content_type to 'image' for the CHECK constraint.
      if (message.sticker?.id) {
        return {
          ...empty,
          mediaUrl: await verifyAndBuildUrl(message.sticker.id),
          mediaType: message.sticker.mime_type,
        }
      }
      return empty

    case 'location':
      if (message.location) {
        const loc = message.location
        const locationText = [loc.name, loc.address, `${loc.latitude},${loc.longitude}`]
          .filter(Boolean)
          .join(' - ')
        return { ...empty, contentText: locationText }
      }
      return empty

    case 'reaction':
      return { ...empty, contentText: message.reaction?.emoji || null }

    case 'interactive': {
      // The customer tapped a reply button or a list row on a message
      // we previously sent. Meta delivers `interactive.button_reply` for
      // 3-button messages and `interactive.list_reply` for list messages.
      // Use the human-readable title as contentText so the inbox bubble
      // renders the tap legibly ("Existing customer"), and stash the
      // stable id separately so the Flows engine can route on it.
      const reply =
        message.interactive?.button_reply ?? message.interactive?.list_reply
      if (reply?.id) {
        return {
          ...empty,
          contentText: reply.title || reply.id,
          interactiveReplyId: reply.id,
        }
      }
      return { ...empty, contentText: '[Interactive reply]' }
    }

    case 'button': {
      // A QUICK_REPLY tap on a *template* — a different payload shape from
      // 'interactive' above, and the one every template-driven survey uses.
      // Without this case the tap fell through to `default:` and the label
      // was replaced by "[Unsupported message type: button]", destroying the
      // only signal a consumer has to score the reply.
      const label = message.button?.text ?? message.button?.payload
      if (label) {
        return {
          ...empty,
          contentText: label,
          // Prefer the payload as the stable id — labels are editable, and a
          // template's payload is what was registered with Meta. Fall back to
          // the label so the field is never empty for a genuine tap.
          interactiveReplyId: message.button?.payload ?? label,
        }
      }
      return { ...empty, contentText: '[Button reply]' }
    }

    default:
      return {
        ...empty,
        // "[Unsupported message type: " is what the CRM recognises: keep the wording.
        contentText: `[Unsupported message type: ${message.unsupported?.type || message.errors?.[0]?.code || message.type}]`,
      }
  }
}
