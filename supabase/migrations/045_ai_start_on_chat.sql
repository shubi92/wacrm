-- ============================================================
-- 045_ai_start_on_chat
--
-- A person starts the auto-reply bot on ONE conversation (the public
-- API's POST /conversations/{id}/ai-start): it answers the message
-- already waiting and goes on for 24 hours, whoever the test numbers
-- and night hours leave out.
--
--   ai_started_at        when it was started; NULL = not started
--   ai_stopped_at        when a person stopped it (ai-stop): the bot is
--                        quiet on this chat for 24 hours
--   ai_start_message_id  the customer message that start answers. Two
--                        presses about the same message = one answer
--
-- Apply BEFORE deploying the code that reads these columns.
-- Idempotent — safe to run multiple times.
-- ============================================================
ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS ai_started_at timestamptz,
  ADD COLUMN IF NOT EXISTS ai_stopped_at timestamptz,
  ADD COLUMN IF NOT EXISTS ai_start_message_id uuid;
