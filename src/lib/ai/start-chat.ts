import type { SupabaseClient } from '@supabase/supabase-js'
import { loadAiConfig } from './config'
import { botStillHolds, CONV_COLUMNS, dispatchInboundToAiReply } from './auto-reply'
import { isReplyCapSummary, isWaitingMessage, type InboundMedia } from './handoff'
import { transcribeInboundVoiceNote, type InboundVoiceNote } from './voice'
import { decrypt } from '@/lib/whatsapp/encryption'

// ============================================================
// A person starts the bot on one chat (POST /api/v1/conversations/{id}/
// ai-start): it answers what the customer already wrote, and goes on
// answering that customer for 24 hours, until it hands off, someone
// replies, or it is stopped. The reply itself goes through
// `dispatchInboundToAiReply`, so every rule of the bot still holds.
// ============================================================

/** WhatsApp takes free text only this long after the customer's last message. */
const WINDOW_MS = 24 * 60 * 60 * 1000
/** A start whose process died may be pressed again after this. */
const STALE_START_MS = 3 * 60 * 1000
/** Rows read back to find what the customer is waiting on. */
const LOOK_BACK = 30

export type StartOutcome =
  /** The customer got a reply and the bot goes on. */
  | 'answered'
  /** The customer got a line and the chat is with the team. */
  | 'handed_off'
  /** Another press is answering this same message. */
  | 'already_started'

export type StartRefusal =
  | 'not_found'
  | 'bot_off'
  | 'window_closed'
  /** Someone (or the bot) spoke after the customer's last message. */
  | 'already_answered'
  /** Only things the bot can't read: a location, a button tap, a contact. */
  | 'nothing_to_answer'
  /** Stopped by a person while it was thinking. Nothing was sent. */
  | 'stopped'
  /** The bot sent nothing: a fault, or it has already said a person will answer. */
  | 'no_answer'

export type StartResult = { ok: true; outcome: StartOutcome } | { ok: false; reason: StartRefusal }

interface Row {
  id: string
  sender_type: string
  sender_id: string | null
  ai_generated: boolean | null
  content_type: string
  content_text: string | null
  message_id: string | null
  media_url: string | null
  created_at: string
}

const MEDIA_KINDS = ['image', 'video', 'document']
const mediaId = (r: Row) => /^\/api\/whatsapp\/media\/(\d+)$/.exec(r.media_url ?? '')?.[1]
const hasText = (r: Row) => !!r.content_text?.trim()

/** An automatic template (a location request, an arrival notice) answers
 *  nobody; anything else we sent does. */
const isAnswer = (r: Row) =>
  r.sender_type !== 'customer' && !(r.content_type === 'template' && !r.sender_id)

/** What the customer wrote since anyone last answered, newest first. */
export function waitingRows(newestFirst: Row[]): Row[] {
  const end = newestFirst.findIndex(isAnswer)
  return (end < 0 ? newestFirst : newestFirst.slice(0, end)).filter((r) => r.sender_type === 'customer')
}

export async function startBotOnChat(
  db: SupabaseClient,
  accountId: string,
  conversationId: string,
): Promise<StartResult> {
  const refuse = (reason: StartRefusal): StartResult => ({ ok: false, reason })

  const { data: conv, error } = await db
    .from('conversations')
    .select(`contact_id, ${CONV_COLUMNS}`)
    .eq('id', conversationId)
    .eq('account_id', accountId)
    .maybeSingle()
  if (error) throw error
  if (!conv) return refuse('not_found')

  const config = await loadAiConfig(db, accountId)
  if (!config || !config.autoReplyEnabled) return refuse('bot_off')
  const { data: wa } = await db
    .from('whatsapp_config')
    .select('user_id, access_token')
    .eq('account_id', accountId)
    .maybeSingle()
  if (!wa) return refuse('bot_off')

  const waiting = waitingRows(await readRows(db, conversationId))
  const newest = waiting[0]
  if (!newest) return refuse('already_answered')
  if (Date.now() - Date.parse(newest.created_at) >= WINDOW_MS) return refuse('window_closed')
  const typed = waiting.some((r) => r.content_type === 'text' && hasText(r))
  const voice = waiting.filter((r) => r.content_type === 'audio' && !hasText(r) && r.message_id && mediaId(r))
  const heard = waiting.some((r) => r.content_type === 'audio' && hasText(r))
  const file = waiting.find((r) => MEDIA_KINDS.includes(r.content_type))
  if (!typed && !heard && !voice.length && !file) return refuse('nothing_to_answer')

  // A chat the bot handed off and nobody took stays handed off: the bot
  // reads its own note and answers only what is new. Any other pause or
  // assignment is lifted, as "Resume AI" does.
  const holds =
    (await botStillHolds(db, conversationId, conv, config)) && !isReplyCapSummary(conv.ai_handoff_summary)
  const startedAt = new Date().toISOString()
  const stale = new Date(Date.now() - STALE_START_MS).toISOString()
  // The claim and the resume are one UPDATE: of two presses about the
  // same message, only one gets the row.
  const { data: claimed, error: claimErr } = await db
    .from('conversations')
    .update({
      ai_started_at: startedAt,
      ai_stopped_at: null,
      ai_start_message_id: newest.id,
      ai_reply_count: 0,
      // From the waiting message, not from now: what a person said before
      // it no longer keeps the bot quiet, but a reply landing this very
      // second does (`othersActiveOnThread`).
      ai_resumed_at: newest.created_at,
      ...(holds ? {} : { ai_autoreply_disabled: false, assigned_agent_id: null, ai_handoff_summary: null }),
    })
    .eq('id', conversationId)
    .eq('account_id', accountId)
    .or(`ai_start_message_id.is.null,ai_start_message_id.neq.${newest.id},ai_started_at.lt."${stale}"`)
    .select('ai_started_at')
  if (claimErr) throw claimErr
  if (!claimed?.length) return { ok: true, outcome: 'already_started' }
  const token = claimed[0].ai_started_at as string
  // Nothing went out: the chat goes back to how it is without a start.
  const undo = () =>
    db
      .from('conversations')
      .update({ ai_started_at: null, ai_start_message_id: null })
      .eq('id', conversationId)
      .eq('ai_started_at', token)
  const answersSince = async () =>
    (await readRows(db, conversationId)).filter(
      (r) => isAnswer(r) && Date.parse(r.created_at) >= Date.parse(newest.created_at),
    )
  // An answer that landed while we were claiming (the bot's own included,
  // which the checks before sending don't look for).
  if ((await answersSince()).length) {
    await undo()
    return refuse('already_answered')
  }

  const accessToken = decrypt(wa.access_token as string)
  const note = (r: Row): InboundVoiceNote => ({
    mediaId: mediaId(r)!,
    whatsappMessageId: r.message_id!,
    accessToken,
  })
  // Earlier voice notes are written down first, so the answer covers them
  // all. One that can't be is left; the newest decides (`voiceNote`).
  await Promise.all(
    voice.slice(1, 4).map((r) => transcribeInboundVoiceNote(db, { accountId, conversationId, voiceNote: note(r) })),
  )
  await dispatchInboundToAiReply({
    accountId,
    conversationId,
    contactId: conv.contact_id as string,
    configOwnerUserId: wa.user_id as string,
    voiceNote: voice[0] ? note(voice[0]) : undefined,
    media:
      !voice.length && !typed && !heard && file
        ? { kind: file.content_type as InboundMedia['kind'], caption: file.content_text?.trim() || undefined }
        : undefined,
  })

  // `dispatchInboundToAiReply` keeps its reasons to itself; what is in the
  // chat now is what the customer got.
  const [{ data: now }, since] = await Promise.all([
    db.from('conversations').select(CONV_COLUMNS).eq('id', conversationId).maybeSingle(),
    answersSince(),
  ])
  const ours = since.filter((r) => r.ai_generated)
  if (ours.length) {
    const newNote = !!now?.ai_handoff_summary && now.ai_handoff_summary !== (holds ? conv.ai_handoff_summary : null)
    const withTeam = newNote || ours.every((r) => isWaitingMessage(r.content_text))
    return { ok: true, outcome: withTeam ? 'handed_off' : 'answered' }
  }
  if (now?.ai_started_at !== token) return refuse('stopped')
  await undo()
  return refuse(since.length ? 'already_answered' : 'no_answer')
}

/** Quiet on this chat for 24 hours, a reply being written included. */
export async function stopBotOnChat(
  db: SupabaseClient,
  accountId: string,
  conversationId: string,
): Promise<boolean> {
  const { data, error } = await db
    .from('conversations')
    .update({ ai_started_at: null, ai_start_message_id: null, ai_stopped_at: new Date().toISOString() })
    .eq('id', conversationId)
    .eq('account_id', accountId)
    .select('id')
  if (error) throw error
  return (data?.length ?? 0) > 0
}

async function readRows(db: SupabaseClient, conversationId: string): Promise<Row[]> {
  const { data, error } = await db
    .from('messages')
    .select('id, sender_type, sender_id, ai_generated, content_type, content_text, message_id, media_url, created_at')
    .eq('conversation_id', conversationId)
    .order('created_at', { ascending: false })
    .limit(LOOK_BACK)
  if (error) throw error
  return (data ?? []) as Row[]
}
