import { beforeEach, describe, expect, it, vi } from 'vitest'

// The real start + the real bot rules over small in-memory tables; only
// the model, the sender and the outside world are fakes.
type Rec = Record<string, unknown>
const h = vi.hoisted(() => ({
  tables: {} as Record<string, Rec[]>,
  generateReply: vi.fn(),
  send: vi.fn(),
  transcribe: vi.fn(),
  autoReplyEnabled: true,
}))

function fakeDb() {
  const val = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v) ? Date.parse(v) : (v ?? null))
  const term = (r: Rec, t: string): boolean => {
    const [col, ...rest] = t.split('.')
    const op = rest.join('.')
    if (op === 'is.null') return (r[col] ?? null) === null
    if (op === 'not.is.null') return (r[col] ?? null) !== null
    if (op.startsWith('neq.')) return r[col] != null && r[col] !== op.slice(4)
    if (op.startsWith('lt.')) return r[col] != null && (val(r[col]) as number) < (val(op.slice(3).replace(/"/g, '')) as number)
    throw new Error(`unknown filter ${t}`)
  }
  const from = (table: string) => {
    const tests: ((r: Rec) => boolean)[] = []
    let patch: Rec | null = null
    let max = Infinity
    let desc = false
    const run = () => {
      let rows = (h.tables[table] ?? []).filter((r) => tests.every((t) => t(r)))
      if (patch) rows.forEach((r) => Object.assign(r, patch))
      if (desc) rows = [...rows].sort((a, b) => (val(b.created_at) as number) - (val(a.created_at) as number))
      return rows.slice(0, max).map((r) => ({ ...r }))
    }
    const q: Rec = {
      select: () => q,
      update: (p: Rec) => ((patch = p), q),
      eq: (c: string, v: unknown) => (tests.push((r) => (r[c] ?? null) === v), q),
      is: (c: string) => (tests.push((r) => (r[c] ?? null) === null), q),
      in: (c: string, v: unknown[]) => (tests.push((r) => v.includes(r[c])), q),
      gte: (c: string, v: unknown) => (tests.push((r) => (val(r[c]) as number) >= (val(v) as number)), q),
      not: (c: string) => (tests.push((r) => (r[c] ?? null) !== null), q),
      or: (e: string) => (tests.push((r) => e.split(',').some((t) => term(r, t))), q),
      order: () => ((desc = true), q),
      limit: (n: number) => ((max = n), q),
      maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
      then: (done: (v: unknown) => unknown) => Promise.resolve({ data: run(), error: null }).then(done),
    }
    return q
  }
  return {
    from,
    rpc: async () => {
      chat().ai_reply_count = Number(chat().ai_reply_count) + 1
      return { data: true, error: null }
    },
  }
}

vi.mock('./admin-client', () => ({ supabaseAdmin: () => fakeDb() }))
vi.mock('./config', () => ({
  loadAiConfig: async () => ({
    provider: 'openai', model: 'm', apiKey: 'k', systemPrompt: null, isActive: true, handoffAgentId: null,
    embeddingsApiKey: null, autoReplyEnabled: h.autoReplyEnabled, autoReplyMaxPerConversation: 10,
  }),
}))
vi.mock('./knowledge', () => ({ retrieveKnowledge: async () => [] }))
vi.mock('./generate', () => ({ generateReply: h.generateReply }))
vi.mock('./usage', () => ({ logAiUsage: async () => {} }))
vi.mock('./voice', () => ({ transcribeInboundVoiceNote: h.transcribe, sendVoiceReply: async () => {} }))
vi.mock('@/lib/flows/meta-send', () => ({ engineSendText: h.send, engineSendLinkButton: vi.fn() }))
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: async () => {} }))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (s: string) => s }))

import { startBotOnChat, stopBotOnChat } from './start-chat'
import { dispatchInboundToAiReply } from './auto-reply'
import { __resetRateLimitForTests } from '@/lib/rate-limit'
import type { SupabaseClient } from '@supabase/supabase-js'

const db = () => fakeDb() as unknown as SupabaseClient
const chat = () => h.tables.conversations[0]
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString()
let n = 0
const row = (sender_type: string, minutes: number, o: Rec = {}) => {
  const r = {
    id: `m${++n}`, conversation_id: 'c1', sender_type, sender_id: null, ai_generated: false, content_type: 'text',
    content_text: 'hello', message_id: `wamid.${n}`, media_url: null, created_at: ago(minutes), ...o,
  }
  h.tables.messages.push(r)
  return r
}
const start = () => startBotOnChat(db(), 'a1', 'c1')
const inbound = () =>
  dispatchInboundToAiReply({ accountId: 'a1', conversationId: 'c1', contactId: 'p1', configOwnerUserId: 'u1' })
const answer = { text: 'Hi, how can we help?', handoff: false, tagged: true }

beforeEach(() => {
  __resetRateLimitForTests()
  h.autoReplyEnabled = true
  h.tables = {
    conversations: [{
      id: 'c1', account_id: 'a1', contact_id: 'p1', assigned_agent_id: null, ai_autoreply_disabled: false, ai_reply_count: 0,
      ai_resumed_at: null, ai_handoff_summary: null, ai_started_at: null, ai_stopped_at: null, ai_start_message_id: null,
    }],
    contacts: [{ id: 'p1', account_id: 'a1', phone: '966500000000', name: 'Sara' }],
    // A trial: the bot answers one other number only.
    ai_configs: [{ account_id: 'a1', auto_reply_test_numbers: ['966599999999'], night_reply_from: null, night_reply_to: null }],
    whatsapp_config: [{ account_id: 'a1', user_id: 'u1', access_token: 't' }],
    automations: [],
    messages: [],
  }
  h.generateReply.mockReset().mockResolvedValue(answer)
  h.transcribe.mockReset().mockImplementation(async (_db, { voiceNote }) => {
    h.tables.messages.find((m) => m.message_id === voiceNote.whatsappMessageId)!.content_text = 'spoken words'
    return { status: 'ok', text: 'spoken words' }
  })
  h.send.mockReset().mockImplementation(async ({ text }) => {
    row('bot', 0, { content_text: text, ai_generated: true })
    return { whatsapp_message_id: 'x' }
  })
})

describe('starting the bot on one chat', () => {
  it('answers the messages already waiting, then the next ones, for a number not on the list', async () => {
    row('customer', 14)
    row('customer', 12, { content_text: 'anyone there?' })
    await inbound()
    expect(h.send).not.toHaveBeenCalled() // the list still rules without a start

    expect(await start()).toEqual({ ok: true, outcome: 'answered' })
    expect(h.generateReply.mock.calls[0][0].messages.map((m: { content: string }) => m.content)).toEqual(['hello', 'anyone there?'])
    row('customer', 0)
    await inbound()
    expect(h.send).toHaveBeenCalledTimes(2)
    expect(h.tables.ai_configs[0].auto_reply_test_numbers).toEqual(['966599999999'])
  })

  it('ends by itself after 24 hours', async () => {
    chat().ai_started_at = ago(25 * 60)
    row('customer', 0)
    await inbound()
    expect(h.send).not.toHaveBeenCalled()
  })

  it('a double press sends one answer', async () => {
    row('customer', 12)
    const results = await Promise.all([start(), start()])
    expect(h.send).toHaveBeenCalledTimes(1)
    expect(results.map((r) => r.ok && r.outcome).sort()).toEqual(['already_started', 'answered'])
    expect(await start()).toEqual({ ok: false, reason: 'already_answered' })
  })

  it('a person who replied before the customer wrote again does not keep it quiet', async () => {
    row('agent', 60, { sender_id: 'rep' })
    row('customer', 12)
    expect(await start()).toEqual({ ok: true, outcome: 'answered' })
  })

  it.each([['a rep', { sender_id: 'rep' }], ['another system', {}]])('%s replies while it is thinking: nothing is sent', async (_who, o) => {
    row('customer', 12)
    h.generateReply.mockImplementation(async () => (row('agent', 0, o), answer))
    expect(await start()).toEqual({ ok: false, reason: 'already_answered' })
    expect(h.send).not.toHaveBeenCalled()
    expect(chat().ai_started_at).toBeNull()
  })

  it('a rep who replies later stops it', async () => {
    row('customer', 12)
    await start()
    row('agent', 0, { sender_id: 'rep' })
    row('customer', 0)
    await inbound()
    expect(h.send).toHaveBeenCalledTimes(1)
  })

  it('Stop while it is thinking: nothing is sent, no hand-over either', async () => {
    row('customer', 12)
    h.generateReply.mockImplementation(async () => (await stopBotOnChat(db(), 'a1', 'c1'), { ...answer, handoff: true }))
    expect(await start()).toEqual({ ok: false, reason: 'stopped' })
    expect(h.send).not.toHaveBeenCalled()
    expect(chat().ai_handoff_summary).toBeNull()
  })

  it('Stop, then Start again while the first is still thinking: one answer', async () => {
    row('customer', 12)
    let second: Promise<unknown> | undefined
    h.generateReply.mockImplementationOnce(async () => {
      await stopBotOnChat(db(), 'a1', 'c1')
      await new Promise((r) => setTimeout(r, 5))
      second = start()
      await second
      return answer
    })
    await start()
    expect(await second).toEqual({ ok: true, outcome: 'answered' })
    expect(h.send).toHaveBeenCalledTimes(1)
  })

  it('Stop holds for 24 hours, for a test number and at night too', async () => {
    h.tables.ai_configs[0].auto_reply_test_numbers = []
    await stopBotOnChat(db(), 'a1', 'c1')
    row('customer', 0)
    await inbound()
    expect(h.send).not.toHaveBeenCalled()
    chat().ai_stopped_at = ago(25 * 60)
    await inbound()
    expect(h.send).toHaveBeenCalledTimes(1)
  })

  it('it needs a person: handed off, with a line to the customer', async () => {
    row('customer', 12)
    h.generateReply.mockResolvedValue({ text: 'A colleague will help you.', handoff: true, tagged: true })
    expect(await start()).toEqual({ ok: true, outcome: 'handed_off' })
    expect(chat().ai_autoreply_disabled).toBe(true)
  })

  it('a chat it handed off that nobody took keeps its note', async () => {
    const note = '🤖 AI agent handed off after 2 replies. The bot chose to hand off.'
    Object.assign(chat(), { ai_autoreply_disabled: true, ai_handoff_summary: note })
    row('bot', 50, { ai_generated: true })
    row('customer', 12)
    expect(await start()).toEqual({ ok: true, outcome: 'answered' })
    expect(chat().ai_handoff_summary).toBe(note)
    expect(h.generateReply.mock.calls[0][0].systemPrompt).toContain('handed off after 2 replies')
  })

  it("a person's pause is lifted", async () => {
    Object.assign(chat(), { ai_autoreply_disabled: true, assigned_agent_id: 'rep' })
    row('customer', 12)
    expect(await start()).toEqual({ ok: true, outcome: 'answered' })
    expect(chat()).toMatchObject({ ai_autoreply_disabled: false, assigned_agent_id: null })
  })

  it('voice notes: all are heard before it answers', async () => {
    const audio = { content_type: 'audio', content_text: null }
    row('customer', 14, { ...audio, media_url: '/api/whatsapp/media/11' })
    row('customer', 12, { ...audio, media_url: '/api/whatsapp/media/12' })
    expect(await start()).toEqual({ ok: true, outcome: 'answered' })
    expect(h.transcribe).toHaveBeenCalledTimes(2)
    expect(h.generateReply.mock.calls[0][0].messages).toHaveLength(2)
  })

  it('a photo alone gets the photo line and flags the chat', async () => {
    row('customer', 12, { content_type: 'image', content_text: null, media_url: '/api/whatsapp/media/13' })
    expect(await start()).toEqual({ ok: true, outcome: 'handed_off' })
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.send).toHaveBeenCalledTimes(1)
  })

  it('the model fails: says so, and can be pressed again at once', async () => {
    row('customer', 12)
    h.generateReply.mockRejectedValueOnce(new Error('down'))
    expect(await start()).toEqual({ ok: false, reason: 'no_answer' })
    expect(chat().ai_started_at).toBeNull()
    expect(await start()).toEqual({ ok: true, outcome: 'answered' })
  })

  it.each([
    ['window_closed', () => row('customer', 24 * 60 + 1)],
    ['already_answered', () => (row('customer', 12), row('bot', 5))],
    ['already_answered', () => {}],
    ['nothing_to_answer', () => row('customer', 12, { content_type: 'location', content_text: '24.7,46.6' })],
    ['nothing_to_answer', () => row('customer', 12, { content_type: 'interactive' })],
    ['bot_off', () => (row('customer', 12), (h.autoReplyEnabled = false))],
    ['bot_off', () => (row('customer', 12), (h.tables.whatsapp_config = []))],
    ['not_found', () => (row('customer', 12), (chat().account_id = 'someone-else'))],
  ])('refuses: %s', async (reason, arrange) => {
    arrange()
    expect(await start()).toEqual({ ok: false, reason })
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.send).not.toHaveBeenCalled()
  })

  it('an automatic template after the question is not an answer', async () => {
    row('customer', 12)
    row('agent', 5, { content_type: 'template' })
    expect(await start()).toEqual({ ok: true, outcome: 'answered' })
  })
})
