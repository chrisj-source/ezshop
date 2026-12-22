-- 059 — room for a longer note on an appointment. Built 22 Dec 2026, a0.8.30.
-- At 255 characters a long note failed the whole booking.

ALTER TABLE appointments MODIFY COLUMN note VARCHAR(2000) NULL;
ALTER TABLE leads MODIFY COLUMN damage_note VARCHAR(2000) NULL;
