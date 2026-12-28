# Public API (`/api/v1`)

The public API lets you drive your wacrm instance from your own
scripts and automations — send messages, manage contacts, launch
broadcasts — without going through the dashboard UI.

> **Status:** stable. Authentication, scopes, rate limiting, the
> messages / contacts / conversations / broadcasts endpoints, and
> outbound event [webhooks](#webhooks) all ship now.

## Authentication

Every request authenticates with an **API key**, sent as a bearer
token:

```
Authorization: Bearer wacrm_live_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

Keys are **account-scoped**: a key acts on exactly one account, the
one it was created in. There is no cross-account access.

### Creating a key

In the dashboard: **Settings → API keys → New API key**. Only
**admins and owners** can create keys.

1. Give the key a name (after the integration that will use it).
2. Grant the **scopes** it needs — nothing more (see below).
3. Copy the key. **The full key is shown exactly once.** wacrm
   stores only a SHA-256 hash, so it can never be shown again. If you
   lose it, revoke it and create a new one.

### Revoking a key

**Settings → API keys → Revoke.** Revocation is effective on the
key's next request. Revoked keys stay in the list as an audit trail.

## Scopes

A key can do only what its scopes allow — independent of who created
it. Grant the minimum.

| Scope                | Allows                                   |
| -------------------- | ---------------------------------------- |
| `messages:send`      | Send WhatsApp messages                   |
| `messages:read`      | Read messages and delivery status        |
| `contacts:read`      | List and read contacts                   |
| `contacts:write`     | Create and update contacts               |
| `conversations:read` | List and read conversations              |
| `broadcasts:send`    | Launch broadcast campaigns               |
| `webhooks:manage`    | Register and manage outbound webhooks    |

A key with **no scopes** still authenticates and can call
`GET /api/v1/me` — useful for verifying a key works.

## Response envelope

Every response uses one of two shapes:

```jsonc
// success
{ "data": { /* ... */ } }

// failure
{ "error": { "code": "forbidden", "message": "This API key is missing the 'messages:send' scope" } }
```

Branch on `error.code` (stable); `error.message` is for humans and
may be reworded.

| Status | `code`         | Meaning                                          |
| ------ | -------------- | ------------------------------------------------ |
| 401    | `unauthorized` | Missing / malformed / unknown / revoked / expired key |
| 403    | `forbidden`    | Valid key, but missing the required scope        |
| 429    | `rate_limited` | Per-key rate limit exceeded                      |
| 400    | `bad_request`  | Malformed input                                  |
| 404    | `not_found`    | No such resource                                 |
| 500    | `internal`     | Server error                                     |

## Rate limits

Requests are limited **per key**: **120 requests per minute**. On a
`429`, these headers tell you when to retry:

- `Retry-After` — seconds until the window resets
- `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`

> The limiter is in-memory and **per process**. A single-instance
> deploy (the common case for a self-hosted fork) is fine as-is. If
> you scale to multiple instances, swap the limiter for a shared
> store (Redis/Upstash) — see the note at the top of
> `src/lib/rate-limit.ts`. The limit is otherwise unenforced across
> instances.

## Endpoints

### `GET /api/v1/me`

Returns the account a key is bound to and the scopes it carries.
Requires only a valid key (no scope). Use it to verify a key works
and to discover its scopes.

```bash
curl https://your-crm.example.com/api/v1/me \
  -H "Authorization: Bearer wacrm_live_xxx"
```

```json
{
  "data": {
    "account": { "id": "…", "name": "Acme Inc" },
    "key": { "id": "…", "scopes": ["messages:send"] }
  }
}
```

### `POST /api/v1/messages`

Send a WhatsApp message to a phone number. Scope: `messages:send`. You
pass an **E.164 number**, not an internal id — the endpoint
finds-or-creates the contact + conversation, then sends.

```bash
curl -X POST https://your-crm.example.com/api/v1/messages \
  -H "Authorization: Bearer wacrm_live_xxx" \
  -H "Content-Type: application/json" \
  -d '{ "to": "+14155550123", "type": "text", "text": "Hi 👋" }'
```

`type` is `text` (default), `template`, or a media kind (`image` /
`video` / `document` / `audio`). Media needs `media_url` (and optional
`filename`); `text` doubles as the caption. `template` needs a
`template` object:

```jsonc
{
  "to": "+14155550123",
  "type": "template",
  "template": {
    "name": "order_update",
    "language": "en_US",
    "params": ["A123"]        // positional body vars, or a structured object
  },
  "reply_to_message_id": "<uuid>"   // optional; must be in the same conversation
}
```

`sent_by_person` (optional, `true` / `false`, default `false`): set it
to `true` when a person wrote the message, for example a sales rep
replying from your own app. The AI bot then treats the chat as taken
over by the team and stops answering it until someone clicks Resume AI.
Leave it out for automatic messages (booking confirmations, reminders).
Without it, a template leaves the bot answering as usual, and the bot reads the
template's text so it knows what the customer is replying to. Plain text keeps
the bot quiet on that chat for 24 hours, as the sending system's own exchange.

Response (201):

```json
{
  "data": {
    "message_id": "…",
    "whatsapp_message_id": "wamid.…",
    "conversation_id": "…",
    "contact_id": "…",
    "contact_created": true
  }
}
```

Domain error codes beyond the table above: `whatsapp_not_configured`
(400), `meta_error` (502 — the request reached Meta and it rejected the
send), `template_malformed` (500).

### `GET /api/v1/contacts`

List contacts, newest first. Scope: `contacts:read`. Paginated (see
[Pagination](#pagination)). Optional filters: `?search=` (matches name
or phone) and `?tag=<tagId>`.

```json
{
  "data": [
    {
      "id": "…", "phone": "+14155550123", "name": "Jane Doe",
      "email": null, "company": "Acme", "avatar_url": null,
      "tags": [{ "id": "…", "name": "vip", "color": "#3b82f6" }],
      "created_at": "…", "updated_at": "…"
    }
  ],
  "meta": { "next_cursor": "…" }
}
```

### `POST /api/v1/contacts`

Create a contact. Scope: `contacts:write`. `phone` (E.164) is required;
`name`, `email`, `company`, and `tags` (an array of tag names, created
if missing) are optional. **Find-or-create by phone:** an existing
match returns `200` with the existing contact; a new contact returns
`201`. The response body is the serialized contact (same shape as the
list rows above).

### `GET` / `PATCH /api/v1/contacts/{id}`

Read or update one contact. Scopes: `contacts:read` / `contacts:write`.
`PATCH` updates only the fields you send (`name`, `email`, `company`);
pass `tags` (an array of tag names) to replace the contact's tags. A
contact in another account returns `404`.

### `GET /api/v1/conversations`

List conversations, newest first. Scope: `conversations:read`.
Paginated. Optional filters: `?status=` (`open` / `pending` / `closed`)
and `?contact_id=`. Each conversation embeds its contact + tags.

### `GET /api/v1/conversations/{id}`

Read one conversation. Scope: `conversations:read`. `404` if it belongs
to another account.

### `POST /api/v1/conversations/{id}/ai-start`

A person starts the AI agent on one conversation. Scope:
`messages:send`. No body. The agent answers what the customer already
wrote, and keeps answering that customer for 24 hours, whatever the
test-number list and night hours say. It ends earlier when it hands the
chat over, when someone replies, or with `ai-stop`.

The response comes once the reply is out, so allow it up to a minute.
`200` → `{ "data": { "id", "outcome" } }`, where `outcome` is
`answered`, `handed_off` (the customer got a line and the chat is with
the team) or `already_started` (a second press about the same message;
only one answer goes out). Refusals are `409` and send nothing:
`bot_off`, `window_closed`, `already_answered`, `nothing_to_answer` (only
a location, a button tap or a contact), `stopped`, `no_answer`. `404` if
the conversation belongs to another account.

### `POST /api/v1/conversations/{id}/ai-stop`

Stop the AI agent on one conversation for 24 hours. Scope:
`messages:send`. No body. A reply it is still writing is not sent. Safe
to repeat. `200` → `{ "data": { "id", "stopped": true } }`.

### `GET /api/v1/conversations/{id}/messages`

List a conversation's messages, newest first. Scope: `messages:read`.
Paginated. Each message includes its `direction` (`inbound` /
`outbound`), `status` (delivery state), `whatsapp_message_id`, and
`content_*`. The conversation is verified to belong to your account
first (`404` otherwise).

An inbound photo, voice note, video or document has a `media_url` of
the form `/api/whatsapp/media/{mediaId}`. That path is the dashboard's
own (it needs a logged-in user); with a key, download the file from
the endpoint below.

### `GET /api/v1/media/{mediaId}`

Download one inbound media file. Scope: `messages:read`. The response
body is the file itself (not the JSON envelope), with its
`Content-Type`; a `Range` header is honoured, so audio and video can be
streamed. WhatsApp keeps inbound media for a limited time (about a
week when measured in December 2026), so the CRM keeps its own copy of
each file as the message arrives and serves that. A file from before
the copies existed is fetched from WhatsApp with your account's own
token while WhatsApp still has it, and returns `404` afterwards. An id
from another business returns `404`.
Failures use the normal error envelope (`404 not_found`,
`400 whatsapp_not_configured`, `502 media_unavailable`).

### `POST /api/v1/broadcasts`

Launch a template broadcast to a list of recipients. Scope:
`broadcasts:send`. The broadcast + its recipient rows are persisted
immediately and the sends fan out in the background, so the call
returns fast — poll `GET /api/v1/broadcasts/{id}` for progress.

```bash
curl -X POST https://your-crm.example.com/api/v1/broadcasts \
  -H "Authorization: Bearer wacrm_live_xxx" \
  -H "Content-Type: application/json" \
  -d '{
        "name": "July promo",
        "template_name": "promo_july",
        "template_language": "en_US",
        "recipients": [
          { "to": "+14155550123", "params": ["Jane"] },
          { "to": "+14155550124" }
        ]
      }'
```

Recipients are capped at **1000 per request** — split larger sends.
Invalid phone numbers are dropped and counted as `rejected`. Response
(202):

```json
{
  "data": {
    "broadcast_id": "…",
    "status": "sending",
    "total_recipients": 2,
    "accepted": 2,
    "rejected": 0
  }
}
```

### `GET /api/v1/broadcasts/{id}`

Broadcast status + counts. Scope: `broadcasts:send`. `status` moves
`sending` → `sent`; `delivered_count` / `read_count` keep climbing as
Meta delivery webhooks arrive. `404` for another account's broadcast.

## Pagination

Every list endpoint pages the same way. Request a page size with
`?limit=` (default 50, max 100) and read the next page with the opaque
`meta.next_cursor` from the previous response:

```
GET /api/v1/contacts?limit=50
→ { "data": [ … ], "meta": { "next_cursor": "eyJ…" } }

GET /api/v1/contacts?limit=50&cursor=eyJ…
→ { "data": [ … ], "meta": { "next_cursor": null } }   // last page
```

Cursors are keyset-based (stable under concurrent inserts). Pass the
cursor back verbatim — don't parse it. `next_cursor: null` means the
last page.

## Webhooks

Rather than polling, register an endpoint and wacrm will POST to it when
things happen in your account. **Migration required:** apply
`supabase/migrations/028_webhook_endpoints.sql`.

### Events

| Event                    | Fires when                                        |
| ------------------------ | ------------------------------------------------- |
| `message.received`       | An inbound message arrives from a contact         |
| `message.status_updated` | A message you sent changed delivery status        |
| `conversation.created`   | A new conversation is opened for a contact        |
| `conversation.handed_off` | The AI agent hands a conversation to a person    |

### Managing endpoints

All under scope `webhooks:manage`.

- `POST /api/v1/webhooks` — register `{ "url": "https://…", "events": ["message.received"] }`. `url` must be `https://`. **The response includes `secret` exactly once** — store it to verify signatures; wacrm keeps only an encrypted copy.
- `GET /api/v1/webhooks` — list your endpoints (never returns the secret).
- `GET /api/v1/webhooks/{id}` — read one.
- `PATCH /api/v1/webhooks/{id}` — update `url`, `events`, or `is_active` (re-enabling clears the failure counter).
- `DELETE /api/v1/webhooks/{id}` — remove one.

```bash
curl -X POST https://your-crm.example.com/api/v1/webhooks \
  -H "Authorization: Bearer wacrm_live_xxx" \
  -H "Content-Type: application/json" \
  -d '{ "url": "https://example.com/hooks/wacrm", "events": ["message.received"] }'
# → 201 { "data": { "id": "…", "url": "…", "events": [...], "secret": "whsec_…" } }
```

### Delivery payload

Every delivery is a POST with this envelope; `id` is a unique per-
delivery uuid you can dedupe on, `occurred_at` is when it happened (for
`message.received`, when the message reached us, even if the bot answered
first), and `data` varies by `event`:

```json
{
  "id": "8f3c…",
  "event": "message.received",
  "occurred_at": "2026-07-01T12:00:00.000Z",
  "account_id": "…",
  "data": { /* per-event, see below */ }
}
```

`data` by event:

```jsonc
// message.received
{ "conversation_id": "…", "contact_id": "…", "whatsapp_message_id": "wamid.…", "content_type": "text", "text": "Hi 👋" }
// conversation.created
{ "conversation_id": "…", "contact_id": "…" }
// message.status_updated
{ "whatsapp_message_id": "wamid.…", "conversation_id": "…", "status": "delivered" }
```

#### `conversation.handed_off`

Fires once each time the AI auto-reply agent hands a conversation to a
person — never for a human pausing the bot by hand. Until a person takes
the chat, the agent may still answer new requests on it.

Contract **v1.2**: adds `district`, `date`, `time`, `options` and
`read_back` to `lead`. Nothing else changed; ignore keys you don't know.

```jsonc
{
  "conversation_id": "…",
  "contact": { "id": "…", "phone": "9665XXXXXXXX", "name": "Sara" }, // phone: digits, country code first; name may be null
  "reason": "customer_ready",
  "summary": "🤖 AI agent handed off after 4 replies. Customer is ready: …", // the internal handoff note
  "handed_off_at": "2026-11-11T19:54:00.000Z",
  "lead": {                       // or null — see below
    "service": "ac_cleaning",
    "details": [{ "question": "كم عدد المكيفات؟", "answer": "3" }], // what the bot collected, in the customer's language
    "quoted_price_sar": 300,       // null unless the bot actually quoted a price
    "customer_name": "سارة",        // null when not given
    "area": "الرياض، حي الملقا",     // city / district as the customer said it, or null
    "preferred_date": "يوم الخميس", // free text as the customer said it, or null
    "district": "الملقا",            // the district alone, as the customer said it, or null
    "date": "2026-11-12",           // the exact day (YYYY-MM-DD, a real calendar date), or null
    "time": "16:00",                // the exact start (24-hour HH:MM), or null
    "options": { "units": 3, "ac_type": "split", "company": false, "extras": false }, // or null — see below
    "read_back": true               // always true or false — see below
  }
}
```

| `reason`            | Meaning                                                        |
| ------------------- | -------------------------------------------------------------- |
| `customer_ready`    | The customer said yes (accepted a quoted price, or asked to book / be contacted) |
| `bot_cannot_help`   | The bot decided a person should answer                         |
| `reply_cap`         | The bot used up its replies for this conversation              |
| `voice_note_failed` | A voice note could not be turned into text                     |
| `other`             | Anything else — e.g. the bot's output could not be sent, or its lead details could not be read, or the customer sent a video, photo or file that a person should look at (the `summary` says which) |

`reason` alone says whether the customer said yes. `lead` is what the bot
had collected at the handoff, for **any** reason: it is an object
whenever the bot knew the service or had at least one answer, and `null`
when it had collected nothing (or the details could not be read).
`customer_ready` always comes with a `lead`.

A handoff also happens when a customer sends in a form the agent sent
them (see [whatsapp-forms](whatsapp-forms/README.md)): `reason` is
`customer_ready`, `quoted_price_sar` is `null`, and `details` holds the
form's answers, one pair per line the sales rep sees. Unlike a typed
conversation, those `question` labels are in English whatever the form's
language; free text stays as the customer typed it.

`lead.service` is one of `ac_cleaning`, `pest_control`,
`kitchen_bathroom_cleaning`, `apartment_cleaning`, `villa_cleaning`,
`steam_cleaning`, `floor_polishing`, `furniture_moving`, `other`.
`lead` is written by a language model from the conversation: treat every
field as untrusted, customer-influenced text.

`lead.options` holds only the keys the agent knows (never a `null`
inside), and is `null` when it knows none:

| Key        | Service        | Value                                               |
| ---------- | -------------- | --------------------------------------------------- |
| `place`    | `pest_control` | `apartment`, `floor`, `villa` or `other`            |
| `rodents`  | `pest_control` | boolean                                             |
| `odorless` | `pest_control` | boolean                                             |
| `units`    | `ac_cleaning`  | whole number, 1 to 100                              |
| `ac_type`  | `ac_cleaning`  | `split`, `window`, `mixed` or `central`             |
| `company`  | any            | boolean: for a company, school, government body or a contract |
| `extras`   | any            | boolean: asked for anything beyond the plain service (a discount, extra warranty months, a second service, a special request) |

`lead.read_back` is `true` only when the customer said yes to the agent's
own message that listed the service, price, day, time and district. The
model judges that, and wacrm also checks that `quoted_price_sar` is
written as a number in the agent's last message before the yes; if either
fails it is `false`. It is only ever `true` with `reason`
`customer_ready`. The check covers the price alone, so still validate
`date`, `time`, `district` and the price itself before acting on them
(`date` can be in the past). For a form it is `false`, and the other four
new keys are `null`.

Headers: `X-Wacrm-Event`, `X-Wacrm-Webhook-Id`, and `X-Wacrm-Signature`.

### Verifying the signature

`X-Wacrm-Signature: t=<unix_seconds>,v1=<hex>` where `v1 =
HMAC-SHA256(secret, "${t}.${rawBody}")`. Recompute it over the **raw
request body** and compare in constant time; reject if `t` is more than
a few minutes old (replay protection).

```js
const [, t, v1] = header.match(/t=(\d+),v1=([0-9a-f]+)/);
const expected = crypto.createHmac('sha256', secret)
  .update(`${t}.${rawBody}`).digest('hex');
const ok = crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(v1));
```

### Delivery semantics

Delivery is **best-effort**: a single attempt per event with a 5-second
timeout, and **redirects are not followed**. The exception is
`conversation.handed_off`, tried up to 3 times in total (pauses of about
1 and 3 seconds) with the same body and the same `id`. An endpoint that
handled the event but answered late gets it again, possibly while the
first is still running, so **dedupe on `id`**. `message.status_updated`
covers messages wacrm stores (inbox + API sends), not broadcast-only
sends, and — because providers re-send and re-order status callbacks —
the same status may arrive more than once or out of order; **dedupe on
`id` and don't assume ordering**. Each consecutive failed event (not
each attempt) increments `failure_count`; after enough consecutive
failures the endpoint is auto-disabled (`is_active: false`) — re-enable
it with `PATCH` (which resets the counter). Durable retry-with-backoff (a delivery queue) is a
future enhancement; today, treat missed deliveries as possible and
reconcile with the read endpoints when it matters.

**Target restrictions (SSRF).** The `url` must be `https://` and must
resolve to a public address — requests to `localhost`, private/RFC1918
ranges, link-local (incl. cloud metadata `169.254.169.254`), and similar
internal targets are refused at delivery time.

## Roadmap

The public API now covers messaging, contacts, conversations,
broadcasts, and outbound webhooks — the full scope of
[#245](https://github.com/ArnasDon/wacrm/issues/245). Future ideas
(deals/pipelines, templates, flows, a delivery queue for webhooks) are
not yet scheduled.
