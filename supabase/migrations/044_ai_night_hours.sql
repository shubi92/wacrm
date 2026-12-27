-- ============================================================
-- 044_ai_night_hours
--
-- Hours in which the auto-reply bot answers every customer, e.g. 00:00
-- to 07:30 while the office is closed. Outside them it answers only the
-- test numbers (none listed = nobody). Both NULL = no such hours: the
-- test-number list alone decides, as before.
--
-- "HH:MM", 24-hour, business time. An end before the start runs past
-- midnight ("23:00" to "07:30").
--
-- Idempotent — safe to run multiple times.
-- ============================================================
ALTER TABLE ai_configs
  ADD COLUMN IF NOT EXISTS night_reply_from text,
  ADD COLUMN IF NOT EXISTS night_reply_to text;

ALTER TABLE ai_configs DROP CONSTRAINT IF EXISTS ai_configs_night_reply_check;
ALTER TABLE ai_configs ADD CONSTRAINT ai_configs_night_reply_check CHECK (
  (night_reply_from IS NULL AND night_reply_to IS NULL)
  OR (night_reply_from IS NOT NULL AND night_reply_to IS NOT NULL
      AND night_reply_from ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
      AND night_reply_to ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
      AND night_reply_from <> night_reply_to)
);
