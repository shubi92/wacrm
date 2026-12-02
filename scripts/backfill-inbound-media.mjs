// One-off: keep our own copy of the customer files WhatsApp still has.
//
// The webhook copies every NEW inbound photo / voice note / video /
// document into the private `inbound-media` bucket (migration 043).
// Messages that arrived before that only live at Meta, which deletes
// them after about a week. Run this once, right after the bucket
// exists, to save the ones still inside that week.
//
//   node --env-file=.env.local scripts/backfill-inbound-media.mjs           # report only, changes nothing
//   node --env-file=.env.local scripts/backfill-inbound-media.mjs --write   # copy into the bucket
//   ... --days=8   how far back to look (default 8)
//
// Safe to run twice: a file already copied is written over with itself.

import crypto from 'node:crypto'
import { createClient } from '@supabase/supabase-js'

const GRAPH = 'https://graph.facebook.com/v21.0' // same version as src/lib/whatsapp/meta-api.ts
const BUCKET = 'inbound-media'
const write = process.argv.includes('--write')
const days = Number(process.argv.find((a) => a.startsWith('--days='))?.slice(7) ?? 8)

const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY)

// Same GCM format as src/lib/whatsapp/encryption.ts (iv:ciphertext:tag, hex).
function decrypt(text) {
  const [iv, ct, tag] = text.split(':')
  if (!tag) throw new Error('token is in the legacy format; open WhatsApp settings and save once to upgrade it')
  const d = crypto.createDecipheriv('aes-256-gcm', Buffer.from(process.env.ENCRYPTION_KEY, 'hex'), Buffer.from(iv, 'hex'))
  d.setAuthTag(Buffer.from(tag, 'hex'))
  return d.update(ct, 'hex', 'utf8') + d.final('utf8')
}

const since = new Date(Date.now() - days * 86_400_000).toISOString()
// ponytail: one page of 1,000 rows. A week of inbound media is far below
// that today; page through with .range() if an account ever outgrows it.
const { data: rows, error } = await db
  .from('messages')
  .select('media_url, created_at, conversations!inner(account_id)')
  .eq('sender_type', 'customer')
  .like('media_url', '/api/whatsapp/media/%')
  .gte('created_at', since)
  .order('created_at', { ascending: false })
  .limit(1000)
if (error) throw new Error(error.message)

const tokens = new Map()
async function tokenFor(accountId) {
  if (!tokens.has(accountId)) {
    const { data } = await db.from('whatsapp_config').select('access_token').eq('account_id', accountId).maybeSingle()
    tokens.set(accountId, data?.access_token ? decrypt(data.access_token) : null)
  }
  return tokens.get(accountId)
}

const count = { kept: 0, stillAtMeta: 0, goneFromMeta: 0, failed: 0, bytes: 0 }
for (const row of rows) {
  const mediaId = /^\/api\/whatsapp\/media\/(\d{1,64})$/.exec(row.media_url)?.[1]
  const accountId = row.conversations.account_id
  if (!mediaId) continue
  try {
    const token = await tokenFor(accountId)
    if (!token) throw new Error('no WhatsApp token for the account')
    const auth = { Authorization: `Bearer ${token}` }
    const info = await fetch(`${GRAPH}/${mediaId}`, { headers: auth })
    if (!info.ok) {
      count.goneFromMeta++
      continue
    }
    const { url, mime_type, file_size } = await info.json()
    count.bytes += Number(file_size) || 0
    if (!write) {
      count.stillAtMeta++
      continue
    }
    const file = await fetch(url, { headers: auth })
    if (!file.ok) throw new Error(`download ${file.status}`)
    const { error: upErr } = await db.storage
      .from(BUCKET)
      .upload(`account-${accountId}/${mediaId}`, Buffer.from(await file.arrayBuffer()), {
        contentType: file.headers.get('content-type') || mime_type || 'application/octet-stream',
        upsert: true,
      })
    if (upErr) throw new Error(upErr.message)
    count.kept++
  } catch (err) {
    count.failed++
    console.error(`${row.created_at} media ${mediaId}: ${err.message}`)
  }
}

console.log(
  `${rows.length} inbound media messages in the last ${days} days:`,
  write ? `${count.kept} copied,` : `${count.stillAtMeta} still at Meta (run with --write to copy),`,
  `${count.goneFromMeta} already gone from Meta, ${count.failed} failed,`,
  `${(count.bytes / 1_048_576).toFixed(1)} MB`
)
