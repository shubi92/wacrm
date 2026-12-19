// ============================================================
// The lead block: what the bot collected from the customer.
//
// Whenever the auto-reply bot hands a chat over and knows something
// about what the customer wants, it adds, OUTSIDE its <reply> tags:
//
//   <lead>{ "ready": true, "service": "...", "details": [...], ... }</lead>
//
// `ready` says whether the customer said yes; it decides the handoff's
// `reason` and is not part of the lead itself. `parseGeneration` reads
// the block; the lead rides on the `conversation.handed_off` webhook as
// `data.lead`. That shape is a public contract (see docs/public-api.md)
// — change it only together with its consumers.
// ============================================================

export const LEAD_SERVICES = [
  'ac_cleaning',
  'pest_control',
  'kitchen_bathroom_cleaning',
  'apartment_cleaning',
  'villa_cleaning',
  'steam_cleaning',
  'floor_polishing',
  'furniture_moving',
  'other',
] as const

export type LeadService = (typeof LEAD_SERVICES)[number]

export const LEAD_PLACES = ['apartment', 'floor', 'villa', 'other'] as const
export const LEAD_AC_TYPES = ['split', 'window', 'mixed', 'central'] as const

/** What a price and a visit length depend on. Only what the bot knows. */
export interface LeadOptions {
  /** pest_control only. */
  place?: (typeof LEAD_PLACES)[number]
  rodents?: boolean
  odorless?: boolean
  /** ac_cleaning only. 1 to 100. */
  units?: number
  ac_type?: (typeof LEAD_AC_TYPES)[number]
  /** For a company, school, government body or a contract. */
  company?: boolean
  /** Asked for anything beyond the plain service. */
  extras?: boolean
}

export interface HandoffLead {
  service: LeadService
  /** What the bot collected, in the customer's language. */
  details: { question: string; answer: string }[]
  /** Only when the bot actually quoted a price. */
  quoted_price_sar: number | null
  customer_name: string | null
  /** City / district as the customer said it. */
  area: string | null
  /** Free text as the customer said it. */
  preferred_date: string | null
  /** The district alone, as the customer said it. */
  district: string | null
  /** The exact visit day, `YYYY-MM-DD`. */
  date: string | null
  /** The exact start time, 24-hour `HH:MM`. */
  time: string | null
  options: LeadOptions | null
  /** The customer said yes to the bot's own read-back of the booking.
   *  The model's word is not enough: see `read`. */
  read_back: boolean
}

// Tags are matched loosely (case, spaces, stray attributes): a block the
// model wrote slightly wrong must still never reach the customer.
const OPEN = String.raw`<\s*lead(?:\s[^>]*)?>`
const CLOSE = String.raw`<\s*\/\s*lead\s*>`
const block = () => new RegExp(`${OPEN}([\\s\\S]*?)${CLOSE}`, 'gi')
/** `<lead></lead>`, `<lead>null</lead>`: a model's way of saying "no
 *  lead this turn" (as is an object with nothing in it, see `read`). */
const BLANK = /^\s*(?:null|none)?\s*$/i
const MAX_DETAILS = 30
const MAX_TEXT = 300

/** True when the text carries any lead tag, opening or closing. */
export function hasLeadTag(text: string): boolean {
  return new RegExp(`${OPEN}|${CLOSE}`, 'i').test(text)
}

/**
 * Swap every complete lead block for `mark` (empty ones for nothing), so
 * nothing inside a block — a `<reply>` or `[[HANDOFF]]` a customer typed
 * and the model copied into the details — can be mistaken for the bot's
 * own output, while the block's position stays known.
 */
export function maskLeadBlocks(text: string, mark: string): string {
  return text.replace(block(), (_m, inner: string) => (read(inner) === undefined ? '' : mark))
}

/**
 * Read the last complete lead block in the model's raw output: the lead,
 * and whether the customer said yes (`ready`). Returns null when there
 * is no block, it says nothing, or it is unusable (never closed — e.g.
 * cut off by the token limit — or not a JSON object). Individual fields
 * that don't fit the contract are dropped to null / "other" rather than
 * failing the whole block: a usable lead beats a perfect one.
 * `lastBotMessage` is what the customer was answering; without it
 * `read_back` is never true.
 */
export function parseLeadBlock(raw: string, lastBotMessage = ''): ParsedLead | null {
  const inner = [...raw.matchAll(block())].at(-1)?.[1]
  return (inner === undefined ? null : read(inner, lastBotMessage)) ?? null
}

export interface ParsedLead {
  lead: HandoffLead
  /** The customer clearly said yes. Anything but a plain `true` is no. */
  ready: boolean
}

/** One block's content → the lead, `null` when it can't be read, or
 *  `undefined` when it says nothing (not a lead, and not a handoff). */
function read(inner: string, lastBotMessage = ''): ParsedLead | null | undefined {
  if (BLANK.test(inner)) return undefined

  // Models like to wrap the JSON in a markdown fence or a few words.
  // (A list is not a lead, even a list of one.)
  const start = inner.indexOf('{')
  if (start === -1 || inner.slice(0, start).includes('[')) return null
  const json = inner.slice(start, inner.lastIndexOf('}') + 1)
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const o = parsed as Record<string, unknown>

  const ready = o.ready === true || o.ready === 'true'
  const service = oneOf(LEAD_SERVICES, o.service) ?? 'other'
  const quoted = price(o.quoted_price_sar)
  const lead: HandoffLead = {
    service,
    details: (Array.isArray(o.details) ? o.details : [])
      .map((d) => ({
        question: text((d as Record<string, unknown> | null)?.question),
        answer: text((d as Record<string, unknown> | null)?.answer),
      }))
      .filter((d): d is { question: string; answer: string } => !!d.question && !!d.answer)
      .slice(0, MAX_DETAILS),
    quoted_price_sar: quoted,
    customer_name: text(o.customer_name),
    area: text(o.area),
    preferred_date: text(o.preferred_date),
    district: typeof o.district === 'string' ? text(o.district) : null,
    date: day(o.date),
    time: typeof o.time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(o.time) ? o.time : null,
    options: options(o.options, service),
    // A model can claim a yes to a read-back it never sent. The price it
    // says was agreed must really be in the message the customer answered.
    read_back: ready && o.read_back === true && quoted !== null && hasNumber(lastBotMessage, quoted),
  }
  // An object that tells us nothing ("{}", all nulls) is not a lead. A
  // yes always is: `customer_ready` never travels without one.
  const says =
    ready ||
    lead.service !== 'other' ||
    lead.details.length > 0 ||
    lead.quoted_price_sar !== null ||
    lead.customer_name ||
    lead.area ||
    lead.preferred_date ||
    lead.district ||
    lead.date ||
    lead.time ||
    // All "no" is a model filling in the blanks, not something collected.
    Object.values(lead.options ?? {}).some(Boolean)
  return says ? { lead, ready } : undefined
}

/** A non-empty trimmed string (numbers and yes/no flags allowed), or null. */
function text(v: unknown): string | null {
  if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') return null
  // Cut by code point, so an emoji is never split into a broken half.
  const s = [...String(v).trim()].slice(0, MAX_TEXT).join('')
  return s || null
}

function oneOf<T>(allowed: readonly T[], v: unknown): T | undefined {
  return allowed.find((a) => a === v)
}

/** `YYYY-MM-DD` that exists in the calendar (no 30 February), or null. */
function day(v: unknown): string | null {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null
  const d = new Date(`${v}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v) ? v : null
}

/** The keys that belong to this service and have the right shape; null
 *  when none do. */
function options(v: unknown, service: LeadService): LeadOptions | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  const flag = (f: unknown) => (typeof f === 'boolean' ? f : undefined)
  const units = o.units
  const all: LeadOptions = {
    ...(service === 'pest_control' && {
      place: oneOf(LEAD_PLACES, o.place),
      rodents: flag(o.rodents),
      odorless: flag(o.odorless),
    }),
    ...(service === 'ac_cleaning' && {
      units: typeof units === 'number' && Number.isInteger(units) && units >= 1 && units <= 100 ? units : undefined,
      ac_type: oneOf(LEAD_AC_TYPES, o.ac_type),
    }),
    company: flag(o.company),
    extras: flag(o.extras),
  }
  const known = Object.entries(all).filter(([, value]) => value !== undefined)
  return known.length > 0 ? Object.fromEntries(known) : null
}

/** Arabic-Indic digits (both sets) and decimal mark → plain ones. */
function plainDigits(s: string): string {
  return s.replace(/[٠-٩۰-۹]/g, (d) => String(d.charCodeAt(0) & 0xf)).replace(/٫/g, '.')
}

/** True when `n` is written in the text as a number of its own: 300 is
 *  in "٣٠٠ ريال" and 1200 in "1,200", but 300 is not in "1300". */
function hasNumber(text: string, n: number): boolean {
  const numbers = plainDigits(text)
    .replace(/(\d)[,٬](?=\d{3}(?!\d))/g, '$1')
    .match(/\d+(?:\.\d+)?/g)
  return !!numbers?.some((m) => Number(m) === n)
}

/** A positive number. Also accepts it as a string, the way a model may
 *  echo the customer: "300", "1,200", "٣٠٠", "300 ريال". Anything with
 *  more than one number in it ("300-400") is not a quote. */
function price(v: unknown): number | null {
  if (typeof v === 'string') {
    const s = plainDigits(v).replace(/[,٬]/g, '')
    const m = /^[^\d-]*(\d+(?:\.\d+)?)\D*$/.exec(s)
    v = m ? Number(m[1]) : null
  }
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null
}
