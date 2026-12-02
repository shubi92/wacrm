-- ============================================================
-- 043_inbound_media.sql
--
-- Adds the `inbound-media` Supabase Storage bucket: our own copy of
-- every photo, voice note, video and document a CUSTOMER sends.
--
-- WhatsApp deletes an inbound file about a week after it arrives
-- (measured December 2026), and until now the inbox fetched the file
-- from Meta every time it was opened, so every customer file went
-- dead after a week. The webhook now copies each file here as the
-- message arrives (src/lib/whatsapp/inbound-media.ts) and the media
-- routes serve the copy first.
--
-- PRIVATE, unlike `chat-media` (migration 023). That bucket is public
-- because Meta has to fetch what an agent sends; nobody outside needs
-- to fetch what a customer sent, and these are customers' own photos,
-- documents and voices. So there are deliberately NO storage policies:
-- only the service role reads or writes, and a browser gets a signed
-- link that stops working after an hour, from a route that has already
-- checked the caller's login (or API key) and account.
--
-- Path: inbound-media/account-<account_id>/<Meta media id>
--
-- No MIME allow-list (a customer can send anything WhatsApp accepts).
-- Size limit 100 MB, WhatsApp's largest inbound file (a document); the
-- project's global upload limit still applies if it is lower, and a
-- file that does not fit is simply served from Meta as before.
--
-- Until this is applied the app behaves exactly as before: the copy
-- fails, is logged, and the file is served from Meta.
--
-- Idempotent — safe to re-run.
-- ============================================================

INSERT INTO storage.buckets (id, name, public, file_size_limit)
VALUES ('inbound-media', 'inbound-media', FALSE, 104857600)
ON CONFLICT (id) DO UPDATE
SET
  public = EXCLUDED.public,
  file_size_limit = EXCLUDED.file_size_limit;
