// ============================================================
// Night hours: the bot answers every customer while the office is
// closed, and only the test numbers the rest of the day.
// ============================================================

import { isTestNumberAllowed } from './test-numbers'

/** Whose clock the bot goes by.
 *  ponytail: one time zone for every account; move it to the account if a
 *  business in another time zone appears. */
export const BUSINESS_TIME_ZONE = 'Asia/Riyadh'

/** "HH:MM", 24-hour, business time. An end before the start runs past midnight. */
export interface NightHours {
  from: string
  to: string
}

/** The office is closed right now, and when it opens. */
export interface Night {
  /** "HH:MM" */
  opens: string
  /** It opens later on this calendar day (past midnight), not the next. */
  opensToday: boolean
}

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/

/** What is stored, or typed → the hours; both empty → null (none set);
 *  anything else → undefined (not valid). */
export function parseNightHours(from: unknown, to: unknown): NightHours | null | undefined {
  const f = typeof from === 'string' ? from.trim() : from
  const t = typeof to === 'string' ? to.trim() : to
  if (!f && !t) return null
  if (typeof f !== 'string' || typeof t !== 'string') return undefined
  return TIME.test(f) && TIME.test(t) && f !== t ? { from: f, to: t } : undefined
}

/** Is `now` inside the hours? Null = no. The end itself is outside. */
export function nightNow(hours: NightHours | null, now: Date = new Date()): Night | null {
  if (!hours) return null
  const { from, to } = hours
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone: BUSINESS_TIME_ZONE,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(now)
  const inside = from < to ? time >= from && time < to : time >= from || time < to
  return inside ? { opens: to, opensToday: time < to } : null
}

/**
 * Will the bot answer this contact at this moment? `null` test numbers
 * means the list couldn't be read: no (fail closed). With night hours
 * set, an empty list no longer means "everyone": outside the hours it
 * means nobody.
 */
export function botAnswersContact(
  phone: string | null | undefined,
  testNumbers: string[] | null,
  hours: NightHours | null,
  now?: Date,
): boolean {
  if (testNumbers === null) return false
  if (!hours) return isTestNumberAllowed(phone, testNumbers)
  if (nightNow(hours, now)) return true
  return testNumbers.length > 0 && isTestNumberAllowed(phone, testNumbers)
}
