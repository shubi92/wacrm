import { supabaseAdmin } from './admin-client'
import { loadAiConfig } from './config'
import { buildConversationContext } from './context'
import { retrieveKnowledge } from './knowledge'
import { generateReply } from './generate'
import { buildSystemPrompt } from './defaults'
import {
  buildHandoffSummary,
  handoffFallbackMessage,
  isBotHandoffSummary,
  isMediaSummary,
  isReplyCapSummary,
  isWaitingMessage,
  mediaMessage,
  mediaReceivedNote,
  mediaSummary,
  replyCapSummary,
  waitingMessage,
  type InboundMedia,
} from './handoff'
import { logAiUsage } from './usage'
import { latestUserMessage } from './query'
import { engineSendLinkButton, engineSendText } from '@/lib/flows/meta-send'
import {
  BOT_FORMS,
  formLang,
  mentionsForms,
  type FormSubmission,
} from '@/lib/whatsapp/forms'
import { createFormLink } from '@/lib/whatsapp/forms/links'
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit'
import { botAnswersContact, nightNow, parseNightHours, type Night, type NightHours } from './night-hours'
import {
  sendVoiceReply,
  transcribeInboundVoiceNote,
  type InboundVoiceNote,
} from './voice'
import { dispatchWebhookEvent } from '@/lib/webhooks/deliver'
import type { HandoffLead } from './lead'
import type { AiConfig } from './types'

/** Why the bot handed a thread to a person — `data.reason` of the
 *  `conversation.handed_off` webhook (public contract). */
type HandoffReason =
  | 'customer_ready'
  | 'bot_cannot_help'
  | 'reply_cap'
  | 'voice_note_failed'
  | 'other'

/** How long a human/system outbound keeps the bot quiet on a thread —
 *  matches WhatsApp's 24h customer-service window. */
const HUMAN_ACTIVE_WINDOW_MS = 24 * 60 * 60 * 1000

/** How long a chat must be quiet — nothing sent to the customer by the
 *  bot, a teammate, a Flow or the API — before the bot starts over on
 *  it (see `startOverIfQuiet`). */
const QUIET_RESET_MS = 24 * 60 * 60 * 1000

/** After a handoff, a customer who writes again hears that the chat is
 *  with the team at most once per this gap… */
const WAITING_GAP_MS = 30 * 60 * 1000
/** …and at most this many times per handoff (see `sendWaitingReply`). */
const WAITING_MAX = 3

/** A customer who sends videos, photos or files gets one line per this gap. */
const MEDIA_GAP_MS = 30 * 60 * 1000

/** How long a person's Start (or Stop) on one chat holds — see `botMayAnswer`. */
const STARTED_WINDOW_MS = 24 * 60 * 60 * 1000

export const CONV_COLUMNS =
  'assigned_agent_id, ai_autoreply_disabled, ai_reply_count, ai_resumed_at, ai_handoff_summary, ai_started_at'

interface DispatchArgs {
  /** Tenancy key — drives config, contact, and whatsapp_config lookups. */
  accountId: string
  conversationId: string
  contactId: string
  /** The account's WhatsApp config owner, used for the outbound send's
   *  audit columns (mirrors how the flow runner passes it through). */
  configOwnerUserId: string
  /** The sender's WhatsApp number as Meta gives it (digits, country code
   *  first) — reported on a handoff. `contacts.phone` is whatever a
   *  person typed or imported, so it is only the fallback. */
  fromPhone?: string
  /** Set when the inbound is a voice note (no typed text). The bot
   *  listens to it first, then answers the transcript like typed text. */
  voiceNote?: InboundVoiceNote
  /** Set when the inbound is a video, photo or document, captioned or
   *  not. The bot acknowledges it and flags the chat (`acknowledgeMedia`). */
  media?: InboundMedia
}

/**
 * AI auto-reply for a freshly-arrived inbound message.
 *
 * Invoked from the WhatsApp webhook's `after()` block, only when no
 * deterministic flow consumed the message (flows win). Mirrors the flow
 * runner's contract: it owns its try/catch and NEVER throws — a failing
 * or slow LLM call must not affect the webhook's 200 to Meta.
 *
 * Eligibility gates (any → silent no-op):
 *   - AI off / auto-reply disabled for the account
 *   - the account set test numbers and this contact isn't one of them
 *     (inside the account's night hours the bot answers everyone, and on
 *     a chat where a person started it, that customer: `startBotOnChat`)
 *   - a human agent is assigned (they own the thread)
 *   - auto-reply was disabled for this conversation by a person
 *   - the bot handed the chat off and a person has since taken it (see
 *     `botStillHolds`)
 *   - a non-AI outbound message went to this thread in the last 24h
 *     (checked before generation and again right before sending)
 *   - there's nothing to reply to
 *
 * A chat that has been quiet for a day starts over first: a fresh reply
 * budget, and a pause that only the reply cap caused is lifted (see
 * `startOverIfQuiet`).
 *
 * A chat the bot handed off that nobody has taken yet is still read by
 * the model, told what was handed over. A message about that matter gets
 * the fixed "your chat is with the sales team" line (`sendWaitingReply`);
 * a new request gets a real answer, and may end in a new handoff. At the
 * reply cap, or while someone else is active on the thread, it gets the
 * fixed line without a model call.
 *
 * At the per-conversation reply cap the bot sends no further answer,
 * but it still reads the message: a customer saying yes right then is
 * handed over with their details, and anything else is handed to a
 * person instead of being met with silence.
 *
 * Every handoff — cap, voice note, the model's own, or a customer who
 * said yes (with lead details) — fires `conversation.handed_off` once.
 *
 * The model can ask for a form to go out with its reply (when the
 * account's instructions say so): its line is sent with a button that
 * opens the form's page. The answers come back through
 * `dispatchFormSubmissionToAiReply`, not here.
 *
 * A voice note passes the same gates, then is turned into text (only
 * when the account switched that on — otherwise silence, as before). If
 * it can't be understood the thread is handed to a person, never left
 * unanswered.
 *
 * A video, photo or document passes the same gates, then gets a fixed
 * line instead of the model (see `acknowledgeMedia`).
 *
 * The 24h WhatsApp session window is inherently open here — we're
 * reacting to a customer message that just landed — so no separate
 * window check is needed.
 */
export async function dispatchInboundToAiReply(
  args: DispatchArgs,
): Promise<void> {
  const { accountId, conversationId, contactId, configOwnerUserId } = args

  try {
    const db = supabaseAdmin()

    const config = await loadAiConfig(db, accountId)
    if (!config || !config.autoReplyEnabled) return

    if (!(await botMayAnswer(db, accountId, contactId, conversationId))) return

    // Deterministic, user-configured responders win over the LLM — the
    // caller already excludes messages a Flow consumed. Message-level
    // automations (`new_message_received` / `keyword_match`) are
    // dispatched independently for this same inbound and may send their
    // own reply, so if the account has any active one we stand down to
    // avoid double-texting the customer. (Relationship triggers like
    // `first_inbound_message` don't count — they're not per-message
    // auto-responders.)
    const { data: autoResponders } = await db
      .from('automations')
      .select('id')
      .eq('account_id', accountId)
      .eq('is_active', true)
      .in('trigger_type', ['new_message_received', 'keyword_match'])
      .limit(1)
    if (autoResponders && autoResponders.length > 0) return

    // The office is closed: the model and the fixed lines promise the
    // morning instead of "shortly". (Readable: `botMayAnswer` just read it.)
    const night = nightNow((await loadNightHours(db, accountId)) ?? null)

    const readConv = () =>
      db.from('conversations').select(CONV_COLUMNS).eq('id', conversationId).maybeSingle()
    let { data: conv, error: convErr } = await readConv()
    if (convErr || !conv) return
    // At night the bot's own handoff starts over too: nobody else is there.
    const nightReturn = !!night && handedOffByBot(conv, config)
    if (
      (!conv.assigned_agent_id || nightReturn) &&
      (await startOverIfQuiet(db, conversationId, conv, nightReturn))
    ) {
      // Re-read rather than assume: another inbound, or a person, may
      // have changed the thread in the same instant.
      ;({ data: conv, error: convErr } = await readConv())
      if (convErr || !conv) return
    }

    // The reply cap's own check is below; this read can only lag.
    const atCap = conv.ai_reply_count >= config.autoReplyMaxPerConversation

    // Paused or assigned: silent, unless the bot itself handed this chat
    // off and no person has taken it since. Then the model still reads
    // the message, told what was handed over (`afterHandoff`).
    const afterHandoff = conv.ai_autoreply_disabled || !!conv.assigned_agent_id
    if (afterHandoff && !(await botStillHolds(db, conversationId, conv, config))) return
    // The customer of a handed-off chat is never left in silence: where
    // the bot gives no answer of its own, the fixed line goes instead.
    const c = conv
    const waitOrQuiet = async () => {
      if (afterHandoff) await sendWaitingReply(db, { ...args, conv: c, config, night })
    }
    // Out of replies after a handoff (the cap's own handoff included):
    // nothing new to say, so no model call.
    if (afterHandoff && (atCap || isReplyCapSummary(conv.ai_handoff_summary))) {
      return await waitOrQuiet()
    }

    // Someone other than the bot is already talking to this customer (see
    // `othersActiveOnThread`). Checked again after generation, below.
    if (await othersActiveOnThread(db, conversationId, conv.ai_resumed_at)) return await waitOrQuiet()

    const handoffBase = {
      accountId,
      contactId,
      conversationId,
      config,
      conv,
      fromPhone: args.fromPhone,
    }

    // Out of replies (`atCap`). The bot may not answer again, but it
    // still reads this message — it is often the "yes" to a price in its
    // last reply — and then hands the thread to a person either way
    // (below). (The authoritative cap check for sending is the atomic
    // claim; that read can only lag a concurrent inbound, never run ahead.)

    if (args.media) {
      return await acknowledgeMedia(db, { ...args, ...handoffBase, media: args.media, afterHandoff, atCap, night })
    }

    // Voice note: listen first. Deliberately AFTER every gate above, so a
    // customer's audio only leaves the system for a thread the bot may
    // actually answer (test numbers included). The transcript is saved on
    // the message, so the context below picks it up like typed text.
    // ponytail: one Gemini call per eligible voice note, not covered by
    // the account rate limit below; add a limiter if cost ever matters.
    if (args.voiceNote) {
      const heard = await transcribeInboundVoiceNote(db, {
        accountId,
        conversationId,
        voiceNote: args.voiceNote,
      })
      if (heard.status === 'off') return await waitOrQuiet()
      // Already with the team: they listen to it; no second handoff.
      if (heard.status === 'failed' && afterHandoff) return await waitOrQuiet()
      if (heard.status === 'failed') {
        const { notified } = await handOff(db, {
          ...handoffBase,
          reason: 'voice_note_failed',
          summary: `🤖 AI agent handed off: ${heard.reason} Please listen to it and reply.`,
        })
        await notified
        return
      }
    }

    const messages = await buildConversationContext(db, conversationId)
    if (messages.length === 0) return

    // Account-wide throttle on the shared BYO key. The per-conversation
    // cap bounds one thread; this bounds a burst across many threads (a
    // marketing blast landing 200 replies at once) so we never run the
    // owner's key past the provider's rate limit. Over the limit → skip
    // the auto-reply; the inbound still sits in the inbox for a human.
    const acctLimit = checkRateLimit(
      `ai-autoreply:${accountId}`,
      RATE_LIMITS.aiAutoReplyAccount,
    )
    if (!acctLimit.success) {
      console.warn(
        `[ai auto-reply] account ${accountId} hit the per-account rate limit — skipping this inbound.`,
      )
      return await waitOrQuiet()
    }

    // Ground the reply in the account's knowledge base (best-effort).
    const knowledge = await retrieveKnowledge(
      db,
      accountId,
      config,
      latestUserMessage(messages),
    )

    const systemPrompt = buildSystemPrompt({
      userPrompt: config.systemPrompt,
      mode: 'auto_reply',
      knowledge,
      resumed: !!conv.ai_resumed_at,
      handedOff: afterHandoff ? (conv.ai_handoff_summary ?? undefined) : undefined,
      night,
    })

    const { text, handoff, lead, ready, waiting, form, leadUnreadable, usage, tagged, raw, retried } = await generateReply({
      config,
      systemPrompt,
      messages,
    })

    // A photo that landed while the model was writing flagged the chat.
    // That takes nothing from this answer (or this lead): carry on from
    // the flagged chat, so the checks below don't drop it.
    if (!conv.ai_autoreply_disabled) {
      const { data: now } = await readConv()
      if (
        now &&
        isMediaSummary(now.ai_handoff_summary) &&
        handedOffByBot(now, config) &&
        (now.ai_resumed_at ?? null) === (conv.ai_resumed_at ?? null)
      ) {
        conv = handoffBase.conv = now
      }
    }

    // Record token spend on the account's BYO key. Fire-and-forget so it
    // never adds latency to the customer-facing send: `logAiUsage`
    // swallows its own errors, so the floating promise can't reject.
    // Logged regardless of handoff — the provider call happened either
    // way.
    void logAiUsage(db, {
      accountId,
      conversationId,
      mode: 'auto_reply',
      provider: config.provider,
      model: config.model,
      usage,
    })

    // Only a complete <reply> block is safe to send: untagged output (or a
    // block cut off by the token limit) may carry the model's reasoning.
    // `generateReply` already asked the model a second time; what is still
    // unusable is treated like a handoff — a human answers instead — and
    // never sent.
    if (!handoff && (!tagged || !text)) {
      console.warn(
        `[ai auto-reply] unsendable model output on conversation ${conversationId}${retried ? ' (after a second try)' : ''} — handing off instead of sending it.`,
      )
    }

    // After a handoff: about the handed-off matter, or no answer that may
    // be sent → the fixed line (if the thread is still as we read it).
    // `[[WAITING]]` means nothing on any other chat.
    if (afterHandoff && (waiting || (!handoff && (!text || !tagged)))) {
      if (await stillOursToAnswer(db, conversationId, conv)) await waitOrQuiet()
      return
    }

    if (handoff || !text || !tagged || atCap) {
      // The model can't (or shouldn't, or may no longer) answer — hand
      // the thread to a human (see `handOff`). Only the winner sends the
      // goodbye below.
      // Whatever the bot collected (`lead`) goes along on every handoff;
      // `ready` — the customer said yes — only decides the reason. A lead
      // block we couldn't read degrades to a plain handoff, never a lost one.
      // `capOnly`: a perfectly good reply the bot has no slot left to send.
      const capOnly = atCap && !handoff && !!text && tagged
      const { won, notified } = await handOff(db, {
        ...handoffBase,
        reason: ready
          ? 'customer_ready'
          : capOnly
            ? 'reply_cap'
            : handoff && !leadUnreadable
              ? 'bot_cannot_help'
              : 'other',
        lead,
        summary: capOnly
          ? replyCapSummary(config.autoReplyMaxPerConversation)
          : buildHandoffSummary({
              messages,
              replyCount: conv.ai_reply_count ?? 0,
              lead,
              ready,
              leadUnreadable,
              unsendable: handoff ? undefined : { raw, retried },
            }),
      })

      // A handoff can carry a short message for the customer ("a colleague
      // will contact you shortly"). When the model wrote none we may send
      // — it handed off bare, its output was unusable, or the cap withheld
      // an ordinary reply — a standard line goes instead: the customer is
      // never left in silence. Sent after the handoff is recorded, and
      // skipped if a human replied while the model was generating —
      // they're already talking to the customer.
      const goodbye =
        text && tagged && handoff ? text : handoffFallbackMessage(latestUserMessage(messages), !!night)
      try {
        if (
          won &&
          !(await othersActiveOnThread(db, conversationId, conv.ai_resumed_at)) &&
          (await botMayAnswer(db, accountId, contactId, conversationId))
        ) {
          await engineSendText({
            accountId,
            userId: configOwnerUserId,
            conversationId,
            contactId,
            text: goodbye,
            aiGenerated: true,
          })
        }
      } finally {
        // The webhook went out alongside the goodbye, so a slow receiver
        // can't delay the customer; wait for it before `after()` ends.
        await notified
      }
      return
    }

    // Generation takes seconds — a teammate or the API may have replied
    // meanwhile. Re-check right before sending. (Narrows, doesn't close,
    // the window; strict serialization would need a conversation lock.)
    if (await othersActiveOnThread(db, conversationId, conv.ai_resumed_at)) return
    // Paused-then-resumed while we were generating? Our reply answers an
    // older state of the thread — drop it before it consumes a fresh slot.
    if (!(await stillOursToAnswer(db, conversationId, conv))) return

    // Atomically claim a reply slot: the cap check + increment happen in
    // one UPDATE, so concurrent inbounds can never overshoot the cap. If
    // another inbound just took the last slot, `claimed` is false and we
    // skip the send. (We consume a slot slightly before the send lands —
    // fail-safe: under-reply rather than over-reply.)
    const { data: claimed, error: claimErr } = await db.rpc(
      'claim_ai_reply_slot',
      {
        conversation_id: conversationId,
        max_replies: config.autoReplyMaxPerConversation,
      },
    )
    if (claimErr) {
      // A real error here (vs. losing the cap race) is almost always a
      // deploy issue — e.g. `claim_ai_reply_slot` not EXECUTE-able by the
      // service role, or the migration not applied. Log it loudly: a
      // silent return makes "auto-reply never fires" undiagnosable.
      console.error('[ai auto-reply] claim_ai_reply_slot failed:', claimErr)
      return
    }
    if (claimed !== true) return // lost the per-conversation cap race

    // A racing inbound may have handed this thread off (and sent its
    // goodbye), or a teammate may have taken it, after our eligibility
    // read. Re-check ownership — and the test-number list, in case the
    // contact's phone was edited — right before sending.
    // ponytail: narrows the window to milliseconds, doesn't close it;
    // a strict guarantee needs a per-conversation send lock/outbox.
    if (!(await stillOursToAnswer(db, conversationId, conv))) return
    if (!(await botMayAnswer(db, accountId, contactId, conversationId))) return

    // The model asked for a form: its reply is the line above the
    // form's button. Nothing is read aloud — the button is the point.
    // Only for an account whose own instructions name a form.
    if (form && mentionsForms(config.systemPrompt)) {
      await sendFormOrHandOff(db, { ...handoffBase, configOwnerUserId, form, text, night })
      return
    }

    await engineSendText({
      accountId,
      userId: configOwnerUserId,
      conversationId,
      contactId,
      text,
      aiGenerated: true,
    })

    // They spoke, so answer in voice too — after the text, which is the
    // part that must arrive. No-op unless voice replies are switched on;
    // owns its errors.
    if (args.voiceNote) {
      await sendVoiceReply(db, {
        accountId,
        userId: configOwnerUserId,
        conversationId,
        contactId,
        text,
      })
    }
  } catch (err) {
    console.error('[ai auto-reply] dispatch failed:', err)
  }
}

/**
 * A customer sent a form from its page (see `@/lib/whatsapp/forms`).
 * The answers are complete, so there is nothing for the model to do:
 * the bot thanks the customer and hands the chat to a person, with the
 * answers as the lead (`conversation.handed_off`, reason
 * `customer_ready`). No model call, no reply slot used.
 *
 * Same ownership gates as a typed message. If the bot is off, limited
 * to other test numbers, paused here by a person, or a person has the
 * chat, it does nothing: the answers are in the thread for whoever is
 * handling it. A chat the bot handed off earlier that nobody has taken
 * is still the bot's (the form may be for a new request), so it is
 * handed off again with these answers. Owns its try/catch and never
 * throws.
 */
export async function dispatchFormSubmissionToAiReply(
  args: DispatchArgs & { submission: FormSubmission },
): Promise<void> {
  const { accountId, conversationId, contactId, configOwnerUserId, submission } = args
  try {
    const db = supabaseAdmin()

    const config = await loadAiConfig(db, accountId)
    if (!config || !config.autoReplyEnabled) return
    if (!(await botMayAnswer(db, accountId, contactId, conversationId))) return

    const { data: conv, error } = await db
      .from('conversations')
      .select(CONV_COLUMNS)
      .eq('id', conversationId)
      .maybeSingle()
    if (error || !conv) return
    if (
      (conv.assigned_agent_id || conv.ai_autoreply_disabled) &&
      !(await botStillHolds(db, conversationId, conv, config))
    ) return
    if (await othersActiveOnThread(db, conversationId, conv.ai_resumed_at)) return

    const { won, notified } = await handOff(db, {
      accountId,
      contactId,
      conversationId,
      config,
      conv,
      fromPhone: args.fromPhone,
      reason: 'customer_ready',
      lead: submission.lead,
      summary: submission.note,
    })
    try {
      if (won) {
        await engineSendText({
          accountId,
          userId: configOwnerUserId,
          conversationId,
          contactId,
          // The form's thank-you says "shortly": at night, the morning.
          text: nightNow((await loadNightHours(db, accountId)) ?? null)
            ? submission.thankYou.replace('قريباً', 'الصبح').replace('shortly', 'in the morning')
            : submission.thankYou,
          aiGenerated: true,
        })
      }
    } finally {
      await notified
    }
  } catch (err) {
    console.error('[ai auto-reply] form submission failed:', err)
  }
}

/**
 * The customer sent a video, photo or document, which the bot can't open:
 * tell them a colleague will look and ask which service they need, and
 * flag the chat by handing it off. No model call, no reply slot. The bot
 * keeps answering: a handed-off chat nobody has taken is still read by
 * the model, and the note says only the looking was handed off.
 *
 * Already handed off and not taken: the line only, no second handoff.
 * At the reply cap the bot can't promise to help, so that is the cap's
 * own handoff, with the media added to its note.
 *
 * One line per chat per `MEDIA_GAP_MS`, so an album gets one. "Resume AI"
 * starts that afresh: a flag a person cleared can be raised again.
 * ponytail: in-memory claim, like the waiting line's — a restart can let
 * one extra line out.
 */
async function acknowledgeMedia(
  db: ReturnType<typeof supabaseAdmin>,
  args: DispatchArgs & {
    media: InboundMedia
    conv: ConvRow
    config: AiConfig
    afterHandoff: boolean
    atCap: boolean
    night: Night | null
  },
): Promise<void> {
  const { accountId, conversationId, contactId, conv, config, media, atCap } = args
  const claim = checkRateLimit(`ai-media:${conversationId}:${conv.ai_resumed_at ?? ''}`, {
    limit: 1,
    windowMs: MEDIA_GAP_MS,
  })
  if (!claim.success) return

  // The line first, the flag after, unlike the other handoffs: a question
  // typed in between is answered normally, where a chat flagged with no
  // bot message on it yet would count as taken (`botStillHolds`).
  try {
    const messages = await buildConversationContext(db, conversationId)
    const lastText =
      media.caption ?? messages.filter((m) => m.role === 'user').at(-1)?.content ?? ''
    await engineSendText({
      accountId,
      userId: args.configOwnerUserId,
      conversationId,
      contactId,
      text: atCap ? handoffFallbackMessage(lastText, !!args.night) : mediaMessage(media.kind, lastText),
      aiGenerated: true,
    })
  } finally {
    if (!args.afterHandoff) {
      const { notified } = await handOff(db, {
        accountId,
        contactId,
        conversationId,
        config,
        conv,
        fromPhone: args.fromPhone,
        reason: atCap ? 'reply_cap' : 'other',
        summary: atCap
          ? `${replyCapSummary(config.autoReplyMaxPerConversation)} ${mediaReceivedNote(media.kind)}`
          : mediaSummary(media.kind),
      })
      await notified
    }
  }
}

type ConvRow = {
  assigned_agent_id: string | null
  ai_autoreply_disabled: boolean
  ai_resumed_at?: string | null
  ai_handoff_summary?: string | null
  ai_started_at?: string | null
}

/**
 * True when the bot itself handed this chat off and no person has taken
 * it since — the bot may still read new messages there. A person's
 * action always wins:
 *   - paused by a person: their pause carries no bot handoff note
 *     (Resume AI clears it; a connected system's pause writes its own)
 *   - assigned to anyone but the account's handoff agent, who the bot
 *     assigns itself
 *   - a rep replied since the handoff: from the inbox, or through the
 *     API with `sent_by_person` (both store a sender; see `readHandoff`)
 * A read error, or no bot message to count from, counts as taken
 * (silence rather than over-reply).
 * ponytail: a person assigning the chat to the handoff agent themself
 * looks like the bot's own assignment; that agent's first reply counts.
 */
export async function botStillHolds(
  db: ReturnType<typeof supabaseAdmin>,
  conversationId: string,
  conv: ConvRow,
  config: AiConfig,
): Promise<boolean> {
  if (!handedOffByBot(conv, config)) return false
  const read = await readHandoff(db, conversationId)
  // No bot message found to stop at: a rep reply may lie further back,
  // so the chat counts as taken.
  return !!read && !read.repReplied && !!read.handoffAt
}

/** The pause and assignment are the bot's own handoff's (see `botStillHolds`). */
function handedOffByBot(conv: ConvRow, config: AiConfig): boolean {
  if (!conv.ai_autoreply_disabled || !isBotHandoffSummary(conv.ai_handoff_summary)) return false
  return !conv.assigned_agent_id || conv.assigned_agent_id === config.handoffAgentId
}

/**
 * The chat's outbound messages, newest first, back to the bot's last
 * message that is not the waiting line (its handoff goodbye, its last
 * answer after the handoff, or its line about a photo): did a rep reply in that stretch (a sender is
 * set — inbox, or the API with `sent_by_person`), and how many waiting
 * lines went out, the newest when. A Flow, automation or other API send
 * has no sender and does not count. Null on a read error.
 * Once a rep replies the bot answers nothing more, so this stretch always
 * reaches back past any rep reply since the handoff.
 */
async function readHandoff(
  db: ReturnType<typeof supabaseAdmin>,
  conversationId: string,
): Promise<{ repReplied: boolean; handoffAt?: string; sent: number; lastSentAt?: string } | null> {
  const { data, error } = await db
    .from('messages')
    .select('sender_type, sender_id, ai_generated, content_text, created_at')
    .eq('conversation_id', conversationId)
    .in('sender_type', ['agent', 'bot'])
    .order('created_at', { ascending: false })
    // ponytail: enough to reach the goodbye past a few Flow/API sends;
    // more automated sends than this in one handoff → the bot's message
    // is out of reach, so the chat counts as taken: no model call, no
    // waiting line (see `botStillHolds`).
    .limit(20)
  if (error || !data) return null
  let sent = 0
  let lastSentAt: string | undefined
  for (const m of data) {
    if (m.sender_id) return { repReplied: true, sent }
    if (m.ai_generated !== true) continue // a Flow, automation or API send
    if (!isWaitingMessage(m.content_text)) {
      return { repReplied: false, handoffAt: m.created_at, sent, lastSentAt }
    }
    sent += 1
    lastSentAt ??= m.created_at
  }
  return { repReplied: false, sent, lastSentAt }
}

/**
 * A customer of a chat the bot handed to the team wrote again, and the
 * bot gives no answer of its own: send one fixed line saying the chat is
 * with the sales team, so they are not left in silence. No reply slot, no
 * webhook event. Sent like the bot's goodbye, so the inbox and the
 * outbound webhook show it as a bot message. A voice note gets this
 * text, not a spoken reply.
 *
 * Only while `botStillHolds`. Counted from the bot's last other message
 * (`readHandoff`):
 *   - already sent `WAITING_MAX` times → done
 *   - sent less than `WAITING_GAP_MS` ago → not yet
 * A new handoff, or a real answer or media line after one, starts the
 * count afresh. No
 * bot message to count from → nothing sent.
 */
async function sendWaitingReply(
  db: ReturnType<typeof supabaseAdmin>,
  args: DispatchArgs & { conv: ConvRow; config: AiConfig; night: Night | null },
): Promise<void> {
  const { conv, config, accountId, conversationId, contactId } = args
  if (!handedOffByBot(conv, config)) return
  const read = await readHandoff(db, conversationId)
  if (!read || read.repReplied || !read.handoffAt || read.sent >= WAITING_MAX) return
  if (read.lastSentAt && Date.now() - Date.parse(read.lastSentAt) < WAITING_GAP_MS) return

  const messages = await buildConversationContext(db, conversationId)
  // Two messages landing together both pass the reads above; only the
  // first claims this handoff's slot (synchronous, so no race in-process).
  // ponytail: in-memory like the rest of `checkRateLimit` — one server
  // process. Several would need a claim column on `conversations`.
  const claim = checkRateLimit(`ai-waiting:${conversationId}:${read.handoffAt}`, {
    limit: 1,
    windowMs: WAITING_GAP_MS,
  })
  if (!claim.success) return
  await engineSendText({
    accountId,
    userId: args.configOwnerUserId,
    conversationId,
    contactId,
    text: waitingMessage(latestUserMessage(messages), !!args.night),
    aiGenerated: true,
  })
}

/**
 * Send the bot's line with the button that opens the form. If it can't
 * go out the customer must not be met with silence: the chat goes to a
 * person, as a moving request did before forms existed.
 */
async function sendFormOrHandOff(
  db: ReturnType<typeof supabaseAdmin>,
  args: Omit<Parameters<typeof handOff>[1], 'reason' | 'summary'> & {
    configOwnerUserId: string
    form: string
    text: string
    night: Night | null
  },
): Promise<void> {
  const { accountId, conversationId, contactId, configOwnerUserId: userId, form } = args
  try {
    const lang = formLang(args.text)
    const url = await createFormLink(db, { accountId, conversationId, contactId, form, lang })
    await engineSendLinkButton({
      accountId,
      userId,
      conversationId,
      contactId,
      bodyText: args.text,
      buttonLabel: BOT_FORMS[form].button[lang],
      url,
      aiGenerated: true,
    })
    return
  } catch (err) {
    console.error(`[ai auto-reply] could not send the form ${form}:`, err)
    const why = err instanceof Error ? err.message : String(err)
    // The form reached the customer; only our own record of it failed.
    // Handing off now would shut the chat before their answers arrive.
    if (why.startsWith('sent to Meta')) return
    const { won, notified } = await handOff(db, {
      ...args,
      reason: 'other',
      summary: `🤖 AI agent handed off: it could not send the form “${form}” (${why.slice(0, 200)}). Please take over.`,
    })
    try {
      if (won) {
        await engineSendText({
          accountId,
          userId,
          conversationId,
          contactId,
          text: handoffFallbackMessage(args.text, !!args.night),
          aiGenerated: true,
        })
      }
    } finally {
      await notified
    }
  }
}

/**
 * Stop auto-replying on this thread and hand it to a human: pause the
 * bot here (sticky until re-enabled), route the conversation to the
 * configured handoff agent — null leaves it in the shared queue — and
 * leave a short internal note so whoever picks it up has context.
 * Assigning fires the `on_conversation_assigned` trigger, which notifies
 * the agent.
 *
 * `won` is true only when this call won the handoff. The update is
 * guarded so a stale generation can't win: the thread must still be
 * exactly as it was when we read it — not newly paused (a racing
 * handoff), not newly assigned (someone took it over meanwhile), and not
 * resumed, started or stopped since (a newer "Resume AI"). A chat the bot already handed off
 * (see `botStillHolds`) must also still carry the same note; the new
 * note replaces it.
 *
 * The winner — and only the winner, so once per handoff — also fires
 * the `conversation.handed_off` webhook. `notified` settles when that
 * delivery is done and never rejects; await it before returning.
 */
async function handOff(
  db: ReturnType<typeof supabaseAdmin>,
  args: {
    accountId: string
    contactId: string
    config: AiConfig
    conv: ConvRow
    conversationId: string
    reason: HandoffReason
    summary: string
    lead?: HandoffLead | null
    fromPhone?: string
  },
): Promise<{ won: boolean; notified: Promise<void> }> {
  const { config, conv, conversationId, summary } = args
  const update: Record<string, unknown> = {
    ai_autoreply_disabled: true,
    ai_handoff_summary: summary,
  }
  // Only set the assignee when a target is configured AND the thread
  // isn't already owned — never stomp an existing human assignment.
  if (config.handoffAgentId && !conv.assigned_agent_id) {
    update.assigned_agent_id = config.handoffAgentId
  }
  let guarded = db
    .from('conversations')
    .update(update)
    .eq('id', conversationId)
    .eq('ai_autoreply_disabled', conv.ai_autoreply_disabled)
  guarded = conv.assigned_agent_id
    ? guarded.eq('assigned_agent_id', conv.assigned_agent_id)
    : guarded.is('assigned_agent_id', null)
  if (conv.ai_autoreply_disabled) guarded = guarded.eq('ai_handoff_summary', conv.ai_handoff_summary ?? '')
  guarded = conv.ai_resumed_at
    ? guarded.eq('ai_resumed_at', conv.ai_resumed_at)
    : guarded.is('ai_resumed_at', null)
  guarded = conv.ai_started_at
    ? guarded.eq('ai_started_at', conv.ai_started_at)
    : guarded.is('ai_started_at', null)
  const { data: rows, error } = await guarded.select('id')
  // Without this a database failure would look exactly like losing the
  // race: no pause, no event, and nothing to find it by.
  if (error) console.error('[ai auto-reply] handoff update failed:', error)
  const won = (rows?.length ?? 0) > 0
  return { won, notified: won ? notifyHandoff(db, args) : Promise.resolve() }
}

/** Tell subscribed systems (e.g. the business's CRM) about a handoff.
 *  Best-effort; never rejects. */
async function notifyHandoff(
  db: ReturnType<typeof supabaseAdmin>,
  args: {
    accountId: string
    contactId: string
    conversationId: string
    reason: HandoffReason
    summary: string
    lead?: HandoffLead | null
    fromPhone?: string
  },
): Promise<void> {
  try {
    const handedOffAt = new Date().toISOString()
    const { data: contact } = await db
      .from('contacts')
      .select('phone, name')
      .eq('id', args.contactId)
      .maybeSingle()
    await dispatchWebhookEvent(db, args.accountId, 'conversation.handed_off', {
      conversation_id: args.conversationId,
      contact: {
        id: args.contactId,
        // Digits only, country code first — Meta's own form of the
        // number when we have it.
        phone: String(args.fromPhone || contact?.phone || '').replace(/\D/g, ''),
        name: (contact?.name as string | null | undefined)?.trim() || null,
      },
      reason: args.reason,
      summary: args.summary,
      handed_off_at: handedOffAt,
      // Whatever the bot collected, for any reason; `reason` alone says
      // whether the customer said yes.
      lead: args.lead ?? null,
    })
  } catch (err) {
    console.error('[ai auto-reply] handoff webhook failed:', err)
  }
}

/**
 * A chat that has been quiet for a day starts over. The customer who
 * comes back gets a fresh reply budget, and a pause that only the reply
 * cap caused is lifted — otherwise the cap would be for life, since a
 * contact keeps one conversation forever.
 *
 * "Quiet" = nothing was sent to the customer on this chat in the last
 * 24h: not by the bot (its goodbye included), a teammate, a Flow or the
 * API. The customer's own messages don't count, so writing again while
 * waiting never keeps the bot locked out.
 *
 * Left alone: a thread a human is assigned to (the caller returns
 * before this), and a thread paused for any other reason — by a person,
 * or by a handoff the cap didn't cause. Those stay with the team. Except
 * at night (`nightReturn`): every night chat ends in a handoff, so a
 * customer who comes back another night would otherwise meet silence for
 * good. A pause a person made carries no bot note and is never lifted.
 *
 * Returns true when a start-over was attempted; the caller re-reads the
 * thread. The update is compare-and-swap on `ai_resumed_at`, which it
 * also sets: of several inbounds arriving together only one starts the
 * chat over, and nothing can do so again for 24h. So, with the atomic
 * slot claim, a chat gets at most one fresh budget per quiet day.
 */
async function startOverIfQuiet(
  db: ReturnType<typeof supabaseAdmin>,
  conversationId: string,
  conv: {
    ai_autoreply_disabled: boolean
    ai_reply_count: number
    assigned_agent_id: string | null
    ai_resumed_at?: string | null
    ai_handoff_summary?: string | null
  },
  nightReturn: boolean,
): Promise<boolean> {
  const nothingToReset = conv.ai_autoreply_disabled
    ? !nightReturn && !isReplyCapSummary(conv.ai_handoff_summary)
    : !conv.ai_reply_count
  if (nothingToReset) return false

  // Taken BEFORE the quiet check and written as the new `ai_resumed_at`,
  // so a teammate's reply landing after the check still counts as
  // "someone else is talking" for the reply being generated.
  const now = Date.now()
  const quietSince = now - QUIET_RESET_MS
  if (conv.ai_resumed_at && Date.parse(conv.ai_resumed_at) > quietSince) return false

  const { data: recent, error } = await db
    .from('messages')
    .select('id')
    .eq('conversation_id', conversationId)
    .in('sender_type', ['agent', 'bot'])
    .gte('created_at', new Date(quietSince).toISOString())
    .limit(1)
  if (error || (recent?.length ?? 0) > 0) return false

  let guarded = db
    .from('conversations')
    .update({
      ai_autoreply_disabled: false,
      ai_reply_count: 0,
      ai_handoff_summary: null,
      ai_resumed_at: new Date(now).toISOString(),
      ...(conv.assigned_agent_id ? { assigned_agent_id: null } : {}), // the bot's own handoff agent
    })
    .eq('id', conversationId)
    .eq('ai_autoreply_disabled', conv.ai_autoreply_disabled)
  guarded = conv.assigned_agent_id
    ? guarded.eq('assigned_agent_id', conv.assigned_agent_id)
    : guarded.is('assigned_agent_id', null)
  guarded = conv.ai_resumed_at
    ? guarded.eq('ai_resumed_at', conv.ai_resumed_at)
    : guarded.is('ai_resumed_at', null)
  const { error: resetErr } = await guarded.select('id')
  if (resetErr) console.error('[ai auto-reply] quiet-day reset failed:', resetErr)
  return true
}

/**
 * True while the thread is still exactly as this generation found it:
 * not newly paused or assigned (a racing handoff, a person taking over),
 * not resumed since (`ai_resumed_at`), not started or stopped by a person
 * since (`ai_started_at`), and — on a chat the bot already handed off —
 * with the same note. A read error counts as "not ours".
 */
async function stillOursToAnswer(
  db: ReturnType<typeof supabaseAdmin>,
  conversationId: string,
  read: ConvRow,
): Promise<boolean> {
  const { data, error } = await db
    .from('conversations')
    .select('assigned_agent_id, ai_autoreply_disabled, ai_resumed_at, ai_handoff_summary, ai_started_at')
    .eq('id', conversationId)
    .maybeSingle()
  if (error || !data) return false
  const same = (a: unknown, b: unknown) => (a ?? null) === (b ?? null)
  return (
    !!data.ai_autoreply_disabled === !!read.ai_autoreply_disabled &&
    same(data.assigned_agent_id, read.assigned_agent_id) &&
    same(data.ai_resumed_at, read.ai_resumed_at) &&
    same(data.ai_started_at, read.ai_started_at) &&
    (!read.ai_autoreply_disabled || same(data.ai_handoff_summary, read.ai_handoff_summary))
  )
}

/**
 * True when someone other than the bot messaged this customer within the
 * session window — a teammate in the inbox, a Flow/Automation, or an
 * external system sending through the public API (e.g. a CRM's booking
 * messages, stored as sender_type='agent'). None of those assign an
 * agent, so the `assigned_agent_id` gate can't see them. A read error
 * also counts as active (under-reply rather than over-reply).
 *
 * A template nobody typed (no sender) does not count: a location request
 * or an arrival notice is not a conversation, and it used to silence the
 * bot for a day with every booked customer. The bot reads it instead
 * (see `buildConversationContext`). Automatic plain text still counts: it
 * is the other system's own exchange, e.g. the CRM asking what went
 * wrong after a low rating, and the answer belongs to that system.
 *
 * Broadcasts don't write `messages` rows, so a reply to a recent
 * broadcast stays eligible — deliberately: that's a fresh inquiry.
 *
 * The window starts no earlier than the last "Resume AI" click, so a
 * teammate who replied and then handed the thread back isn't counted.
 */
async function othersActiveOnThread(
  db: ReturnType<typeof supabaseAdmin>,
  conversationId: string,
  resumedAt: string | null | undefined,
): Promise<boolean> {
  const windowStart = Date.now() - HUMAN_ACTIVE_WINDOW_MS
  const resumed = resumedAt ? Date.parse(resumedAt) : NaN
  const since = new Date(
    resumed > windowStart ? resumed : windowStart,
  ).toISOString()
  const { data, error } = await db
    .from('messages')
    .select('id')
    .eq('conversation_id', conversationId)
    .in('sender_type', ['agent', 'bot'])
    .eq('ai_generated', false)
    .or('content_type.neq.template,sender_id.not.is.null')
    .gte('created_at', since)
    .limit(1)
  return !!error || (data?.length ?? 0) > 0
}

/**
 * May the bot answer this contact at this moment? A person's word about
 * this one chat comes first, for 24 hours: stopped = no, even at night
 * or for a test number; started = yes. Otherwise everyone inside the
 * account's night hours; otherwise only the test numbers
 * (`ai_configs.auto_reply_test_numbers`: empty/NULL means everyone, or,
 * on an account with night hours, nobody). Read separately from
 * `loadAiConfig` so the rest of AI keeps working on a database that
 * hasn't run migration 038 yet — but a failed read fails CLOSED (no
 * reply): an admin who set test numbers must never see the bot answer
 * real customers because a lookup errored.
 */
async function botMayAnswer(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
  contactId: string,
  conversationId: string,
): Promise<boolean> {
  const { data: chat, error: chatErr } = await db
    .from('conversations')
    .select('ai_started_at, ai_stopped_at')
    .eq('id', conversationId)
    .maybeSingle()
  if (chatErr || !chat) {
    console.error('[ai auto-reply] started/stopped lookup failed (migration 045 applied?):', chatErr)
    return false
  }
  const recent = (at: string | null | undefined) =>
    !!at && Date.now() - Date.parse(at) < STARTED_WINDOW_MS
  if (recent(chat.ai_stopped_at)) return false
  if (recent(chat.ai_started_at)) return true

  const { data: cfg, error } = await db
    .from('ai_configs')
    .select('auto_reply_test_numbers')
    .eq('account_id', accountId)
    .maybeSingle()
  if (error) {
    console.error('[ai auto-reply] test-numbers lookup failed (migration 038 applied?):', error)
    return false
  }
  const hours = await loadNightHours(db, accountId)
  if (hours === undefined) return false

  const { data: contact } = await db
    .from('contacts')
    .select('phone')
    .eq('id', contactId)
    .maybeSingle()
  return botAnswersContact(
    contact?.phone as string | undefined,
    (cfg?.auto_reply_test_numbers as string[] | null) ?? [],
    hours,
  )
}

/** The account's night hours. Null = none set, or a database without
 *  migration 044; undefined = could not be read, so don't answer. */
async function loadNightHours(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
): Promise<NightHours | null | undefined> {
  const { data, error } = await db
    .from('ai_configs')
    .select('night_reply_from, night_reply_to')
    .eq('account_id', accountId)
    .maybeSingle()
  if (error?.code === '42703') return null
  if (error) {
    console.error('[ai auto-reply] night-hours lookup failed:', error)
    return undefined
  }
  return parseNightHours(data?.night_reply_from, data?.night_reply_to)
}
