import { readFileSync } from 'node:fs'
import { describe, it, expect } from 'vitest'
import {
  buildSystemPrompt,
  MAX_AUTO_REPLIES_CEILING,
  clampMaxAutoReplies,
} from './defaults'
import { LEAD_SERVICES } from './lead'

const USER_PROMPT = 'We are Al-Waha home services in Riyadh.'

describe('buildSystemPrompt — ready customers', () => {
  it('teaches the <lead> block and lists every service in auto-reply mode', () => {
    const prompt = buildSystemPrompt({ userPrompt: null, mode: 'auto_reply' })
    expect(prompt).toContain('<lead>')
    for (const service of LEAD_SERVICES) expect(prompt).toContain(service)
  })

  it('does not mention the <lead> block in draft mode', () => {
    const prompt = buildSystemPrompt({ userPrompt: USER_PROMPT, mode: 'draft' })
    expect(prompt).not.toContain('<lead>')
    expect(prompt).not.toContain('Passing on what you collected')
  })

  it("puts the account's own instructions after the lead paragraph", () => {
    const prompt = buildSystemPrompt({ userPrompt: USER_PROMPT, mode: 'auto_reply' })
    const ready = prompt.indexOf('Passing on what you collected')
    expect(ready).toBeGreaterThan(-1)
    expect(prompt.lastIndexOf('<lead>')).toBeGreaterThan(ready)
    expect(prompt.indexOf(USER_PROMPT)).toBeGreaterThan(prompt.lastIndexOf('<lead>'))
  })

  it('carries only the mechanism, no per-service question script', () => {
    const prompt = buildSystemPrompt({ userPrompt: null, mode: 'auto_reply' })
    // Only as a value of "ac_type", never as a question to ask.
    expect(prompt.match(/split/gi)).toEqual(['split'])
    expect(prompt).not.toMatch(/btu/i)
  })
})

describe('buildSystemPrompt — exact dates', () => {
  const dates = (iso: string, mode: 'auto_reply' | 'draft' = 'auto_reply') =>
    buildSystemPrompt({ userPrompt: null, mode, now: new Date(iso) }).match(/Dates\..*/)?.[0]

  it('gives today and the next 14 days, weekday and date', () => {
    expect(dates('2026-12-16T09:00:00Z')).toBe(
      'Dates. Today is Wednesday 2026-12-16. The next 14 days: Thursday 2026-12-17, Friday 2026-12-18, Saturday 2026-12-19, Sunday 2026-12-20, Monday 2026-12-21, Tuesday 2026-12-22, Wednesday 2026-12-23, Thursday 2026-12-24, Friday 2026-12-25, Saturday 2026-12-26, Sunday 2026-12-27, Monday 2026-12-28, Tuesday 2026-12-29, Wednesday 2026-12-30. Take the exact date of "tomorrow" or "Friday" from this list.',
    )
  })

  it('turns the day at midnight in Riyadh (21:00 UTC), not in UTC', () => {
    expect(dates('2026-12-31T20:59:59Z')).toContain('Today is Thursday 2026-12-31. The next 14 days: Friday 2027-01-01,')
    expect(dates('2026-12-31T21:00:00Z')).toContain('Today is Friday 2027-01-01. The next 14 days: Saturday 2027-01-02,')
  })

  it('is not in a draft', () => {
    expect(dates('2026-12-16T09:00:00Z', 'draft')).toBeUndefined()
  })
})

describe('buildSystemPrompt — after Resume AI', () => {
  it('puts the "switched back on" rule after the account\'s own instructions, in auto-reply only', () => {
    const prompt = buildSystemPrompt({ userPrompt: 'ACCOUNT RULES', mode: 'auto_reply', resumed: true })
    expect(prompt.indexOf('switched you back on')).toBeGreaterThan(prompt.indexOf('ACCOUNT RULES'))
    expect(buildSystemPrompt({ userPrompt: null, mode: 'auto_reply' })).not.toContain('switched you back on')
    expect(buildSystemPrompt({ userPrompt: null, mode: 'draft', resumed: true })).not.toContain('switched you back on')
  })
})

describe('buildSystemPrompt — after its own handoff, nobody has taken the chat', () => {
  it('carries the note and the [[WAITING]] rule after the account\'s own instructions, in auto-reply only', () => {
    const note = '🤖 AI agent handed off after 2 replies. The bot chose to hand off.'
    const prompt = buildSystemPrompt({ userPrompt: 'ACCOUNT RULES', mode: 'auto_reply', handedOff: note })
    expect(prompt).toContain(note)
    expect(prompt.indexOf('[[WAITING]]')).toBeGreaterThan(prompt.indexOf('ACCOUNT RULES'))
    expect(buildSystemPrompt({ userPrompt: null, mode: 'auto_reply' })).not.toContain('[[WAITING]]')
    expect(buildSystemPrompt({ userPrompt: null, mode: 'draft', handedOff: note })).not.toContain('[[WAITING]]')
  })
})

describe('buildSystemPrompt — lead block on any handoff', () => {
  it('asks for the block whenever it hands off with something collected, with a separate "ready" flag', () => {
    const prompt = buildSystemPrompt({ userPrompt: null, mode: 'auto_reply' })
    expect(prompt).toContain('Whenever you hand off')
    expect(prompt).toContain('"ready" (true or false')
    expect(prompt).toContain('in every other handoff "ready" is false')
  })
})

describe('buildSystemPrompt — a handoff always carries a message', () => {
  it('no longer offers a wordless handoff (a bare marker outside the tags reads as a silent pause)', () => {
    const prompt = buildSystemPrompt({ userPrompt: null, mode: 'auto_reply' })
    expect(prompt).not.toContain('Reply with only')
    expect(prompt).not.toContain('without messaging the customer')
    expect(prompt).toContain('write one short, polite message')
  })
})

describe('max auto-replies per conversation', () => {
  it('30 saves, 31 is trimmed to 30, 0 becomes 1', () => {
    expect(clampMaxAutoReplies(30)).toBe(30)
    expect(clampMaxAutoReplies(31)).toBe(30)
    expect(clampMaxAutoReplies(0)).toBe(1)
  })

  it('keeps the old handling of odd input', () => {
    expect(clampMaxAutoReplies('8')).toBe(8)
    expect(clampMaxAutoReplies(7.9)).toBe(7)
    expect(clampMaxAutoReplies(-5)).toBe(1)
    expect(clampMaxAutoReplies(undefined)).toBe(3)
    expect(clampMaxAutoReplies('many')).toBe(3)
  })

  it('the database accepts exactly the same ceiling (migration 040)', () => {
    const sql = readFileSync('supabase/migrations/040_ai_reply_cap_30.sql', 'utf8')
    expect(sql).toContain(`BETWEEN 1 AND ${MAX_AUTO_REPLIES_CEILING})`)
  })
})
