import { describe, expect, it } from 'vitest'
import { botAnswersContact, nightNow, parseNightHours } from './night-hours'
import { buildSystemPrompt } from './defaults'
import { handoffFallbackMessage, isWaitingMessage, waitingMessage } from './handoff'

// Riyadh is UTC+3 all year.
const riyadh = (time: string, day = '2026-12-28') => new Date(`${day}T${time}:00+03:00`)
const NIGHT = { from: '00:00', to: '07:30' }
const LATE = { from: '23:00', to: '07:30' }

describe('parseNightHours', () => {
  it('reads two times, or none', () => {
    expect(parseNightHours('00:00', '07:30')).toEqual(NIGHT)
    expect(parseNightHours('', '')).toBeNull()
    expect(parseNightHours(null, undefined)).toBeNull()
  })
  it('refuses half a window, the same time twice, and anything else', () => {
    for (const [a, b] of [['00:00', ''], ['', '07:30'], ['07:30', '07:30'], ['24:00', '07:30'], ['7:30', '09:00'], [0, 7]]) {
      expect(parseNightHours(a, b)).toBeUndefined()
    }
  })
})

describe('nightNow', () => {
  it('starts at the first time and ends at the second, Riyadh time', () => {
    expect(nightNow(NIGHT, riyadh('23:59', '2026-12-27'))).toBeNull()
    expect(nightNow(NIGHT, riyadh('00:00'))).toEqual({ opens: '07:30', opensToday: true })
    expect(nightNow(NIGHT, riyadh('07:29'))).toEqual({ opens: '07:30', opensToday: true })
    expect(nightNow(NIGHT, riyadh('07:30'))).toBeNull()
  })
  it('runs past midnight when the end comes before the start', () => {
    expect(nightNow(LATE, riyadh('22:59'))).toBeNull()
    expect(nightNow(LATE, riyadh('23:00'))).toEqual({ opens: '07:30', opensToday: false })
    expect(nightNow(LATE, riyadh('01:00'))).toEqual({ opens: '07:30', opensToday: true })
    expect(nightNow(LATE, riyadh('07:30'))).toBeNull()
  })
  it('is never night without hours', () => expect(nightNow(null, riyadh('02:00'))).toBeNull())
})

describe('botAnswersContact', () => {
  const c = '966532080832'
  it('without night hours: the test list alone, empty = everyone', () => {
    expect(botAnswersContact(c, [], null)).toBe(true)
    expect(botAnswersContact(c, ['966500244586'], null)).toBe(false)
    expect(botAnswersContact('966500244586', ['0500244586'], null)).toBe(true)
  })
  it('at night: everyone', () => {
    expect(botAnswersContact(c, ['966500244586'], NIGHT, riyadh('01:00'))).toBe(true)
    expect(botAnswersContact(c, [], NIGHT, riyadh('01:00'))).toBe(true)
  })
  it('by day: only the test numbers, and an empty list is nobody', () => {
    expect(botAnswersContact(c, ['966500244586'], NIGHT, riyadh('12:00'))).toBe(false)
    expect(botAnswersContact('966500244586', ['966500244586'], NIGHT, riyadh('12:00'))).toBe(true)
    expect(botAnswersContact(c, [], NIGHT, riyadh('12:00'))).toBe(false)
  })
  it('fails closed when the list is unreadable, at night too', () => {
    expect(botAnswersContact(c, null, null)).toBe(false)
    expect(botAnswersContact(c, null, NIGHT, riyadh('01:00'))).toBe(false)
  })
})

describe('what the bot says at night', () => {
  const prompt = (time: string, hours: typeof NIGHT | null) =>
    buildSystemPrompt({ userPrompt: 'Al-Waha', mode: 'auto_reply', now: riyadh(time), night: nightNow(hours, riyadh(time)) })

  it('past midnight: the call is this morning, and it asks which day by name', () => {
    const p = prompt('01:20', NIGHT)
    expect(p).toContain('opens at 7:30, this morning (Monday 2026-12-28)')
    expect(p).toContain('names both days, Monday or Tuesday')
    expect(p).toContain('Monday is 2026-12-28 and Tuesday is 2026-12-29')
    expect(p).toContain('اليوم الصبح بعد الساعة 7:30')
    expect(p.indexOf('Night. The sales office')).toBeGreaterThan(p.indexOf('Al-Waha'))
  })
  it('before midnight: tomorrow morning, and "tomorrow" is not questioned', () => {
    const p = prompt('23:30', LATE)
    expect(p).toContain('tomorrow morning (Tuesday 2026-12-29)')
    expect(p).not.toContain('Which day.')
  })
  it('by day nothing changes', () => {
    expect(prompt('12:00', NIGHT)).toBe(prompt('12:00', null))
  })
  it('the fixed lines promise the morning, and still count as waiting lines', () => {
    expect(handoffFallbackMessage('مرحبا', true)).toContain('الصبح')
    expect(handoffFallbackMessage('hello', true)).toContain('in the morning')
    for (const text of ['مرحبا', 'hello']) {
      expect(isWaitingMessage(waitingMessage(text, true))).toBe(true)
      expect(isWaitingMessage(waitingMessage(text))).toBe(true)
    }
    expect(isWaitingMessage(null)).toBe(false)
  })
})
