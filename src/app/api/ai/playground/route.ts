import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { loadAiConfig } from '@/lib/ai/config'
import { retrieveKnowledge } from '@/lib/ai/knowledge'
import { generateReply } from '@/lib/ai/generate'
import { nightNow, parseNightHours } from '@/lib/ai/night-hours'
import { buildSystemPrompt } from '@/lib/ai/defaults'
import { handoffFallbackMessage } from '@/lib/ai/handoff'
import { latestUserMessage } from '@/lib/ai/query'
import { AiError, type ChatMessage } from '@/lib/ai/types'

// Keep the tested transcript bounded, mirroring the live context window.
const MAX_TURNS = 20

/**
 * POST /api/ai/playground  (agent+)
 *
 * Test-chat with the account's agent WITHOUT touching WhatsApp. Runs the
 * exact same path the auto-reply bot uses — knowledge-base retrieval +
 * `auto_reply` system prompt + the configured provider — so what you see
 * here is what a real customer would get. Reads the config even when the
 * master switch is off (requireActive:false) so you can try it before
 * going live. Stateless: the client sends the running transcript each turn.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent')

    const limit = checkRateLimit(`ai-playground:${userId}`, RATE_LIMITS.aiDraft)
    if (!limit.success) return rateLimitResponse(limit)

    const body = await request.json().catch(() => null)
    const rawMessages = Array.isArray(body?.messages) ? body.messages : null
    if (!rawMessages) {
      return NextResponse.json({ error: 'messages is required' }, { status: 400 })
    }

    const messages: ChatMessage[] = rawMessages
      .filter(
        (m: unknown): m is ChatMessage =>
          !!m &&
          typeof m === 'object' &&
          ((m as ChatMessage).role === 'user' ||
            (m as ChatMessage).role === 'assistant') &&
          typeof (m as ChatMessage).content === 'string' &&
          (m as ChatMessage).content.trim().length > 0,
      )
      .slice(-MAX_TURNS)

    if (messages.length === 0) {
      return NextResponse.json(
        { error: 'Send a message to test the agent.' },
        { status: 400 },
      )
    }

    const config = await loadAiConfig(supabase, accountId, {
      requireActive: false,
    }).catch((err) => {
      console.error('[ai/playground] loadAiConfig error:', err)
      throw new AiError('Stored API key could not be decrypted.', {
        code: 'key_decrypt_failed',
        status: 400,
      })
    })
    if (!config) {
      return NextResponse.json(
        {
          error: 'No agent configured yet. Add your provider key in Setup.',
          code: 'ai_not_configured',
        },
        { status: 400 },
      )
    }

    const knowledge = await retrieveKnowledge(
      supabase,
      accountId,
      config,
      latestUserMessage(messages),
    )
    // `night: true` in the body shows the night answers at any hour
    // (midnight to 07:30 when the account set no hours).
    const { data: nh } = await supabase
      .from('ai_configs')
      .select('night_reply_from, night_reply_to')
      .eq('account_id', accountId)
      .maybeSingle()
    const hours = parseNightHours(nh?.night_reply_from, nh?.night_reply_to) ?? null
    const night =
      body?.night === true ? { opens: hours?.to ?? '07:30', opensToday: true } : nightNow(hours)
    const systemPrompt = buildSystemPrompt({
      userPrompt: config.systemPrompt,
      mode: 'auto_reply',
      knowledge,
      night,
    })

    const { text, handoff, lead, ready, form, tagged, raw, retried } = await generateReply({ config, systemPrompt, messages })
    // Same disposition as the live bot (auto-reply.ts): only a complete
    // <reply> block is ever sent, and empty/untagged output hands off —
    // with the standard hand-off line in place of the unusable text, which
    // never enters the Playground's conversation history either.
    const handsOff = handoff || !text || !tagged
    const wouldSend =
      tagged && text ? text : handoffFallbackMessage(latestUserMessage(messages), !!night)
    return NextResponse.json({
      reply: wouldSend,
      handoff: handsOff,
      // No complete <reply> block. Also true for a bare [[HANDOFF]] —
      // `chose_handoff` tells a decision from a formatting fault.
      untagged: !tagged,
      chose_handoff: handoff,
      retried,
      // What the model actually wrote, whenever that is not simply the
      // reply above — so a handoff can be explained without guessing.
      raw: handsOff ? raw : null,
      // What the live bot would pass on with this handoff, and whether
      // it counts the customer as having said yes.
      lead: handsOff ? lead : null,
      ready,
      // The form the live bot would attach to this reply.
      form: handsOff ? null : form,
    })
  } catch (err) {
    if (err instanceof AiError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.status },
      )
    }
    return toErrorResponse(err)
  }
}
