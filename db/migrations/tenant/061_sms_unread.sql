-- 061 — the Texts button counts replies nobody has read, on every page, every 45
-- seconds. This keeps that count off a full read of the messages.

ALTER TABLE sms_messages ADD KEY IF NOT EXISTS ix_sms_unread (direction, read_at, created_at);
