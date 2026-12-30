-- 066 — appointment confirmations. Built 30 Dec 2026, a0.8.46.
--
-- The customer is told when an appointment is booked, moved or cancelled, and
-- asked to confirm 24 hours before. told_for and asked_for hold the time that
-- was said, so a moved appointment is one that no longer matches.
-- remind_1d, there since the start and never read, now switches one
-- appointment off.

ALTER TABLE appointments ADD COLUMN email VARCHAR(190) NULL AFTER phone;
ALTER TABLE appointments ADD COLUMN told_for DATETIME NULL COMMENT 'the starts_at the customer was last told';
ALTER TABLE appointments ADD COLUMN told_how VARCHAR(8) NULL COMMENT 'sms, email, web, off, old; NULL = could not be reached';
ALTER TABLE appointments ADD COLUMN asked_for DATETIME NULL COMMENT 'the starts_at they were asked to confirm';
ALTER TABLE appointments ADD COLUMN asked_how VARCHAR(8) NULL COMMENT 'sms or email; NULL = could not be asked';
ALTER TABLE appointments ADD COLUMN asked_at DATETIME NULL;
ALTER TABLE appointments ADD COLUMN confirm_state VARCHAR(12) NULL COMMENT 'confirmed or reschedule';
ALTER TABLE appointments ADD COLUMN confirm_at DATETIME NULL;
ALTER TABLE appointments ADD COLUMN confirm_by VARCHAR(120) NULL;
ALTER TABLE appointments ADD COLUMN flagged_for DATETIME NULL COMMENT 'the starts_at the staff were messaged about, 8 hours before';
ALTER TABLE appointments ADD COLUMN cancel_told TINYINT(1) NOT NULL DEFAULT 0;

-- What is booked already gets no "is booked" text. It is still asked 24 hours before.
UPDATE appointments SET told_for = starts_at, told_how = 'old' WHERE told_for IS NULL;
UPDATE appointments SET cancel_told = 1 WHERE cancelled_at IS NOT NULL;

INSERT IGNORE INTO sms_templates (trigger_key, label, note, body, enabled, sort_order) VALUES
('appt_booked', 'Appointment booked', 'Sent when it is booked', 'Hi [ first name ], your [ appointment ] with [ shop name ] is set for [ date ] at [ time ]. [ shop address ]', 1, 200),
('appt_confirm', 'Confirm the appointment', 'Sent 24 hours before', 'Hi [ first name ], your [ appointment ] with [ shop name ] is [ date ] at [ time ].', 1, 210),
('appt_moved', 'Appointment moved', 'Sent when the day or time is changed', 'Hi [ first name ], your [ appointment ] with [ shop name ] has moved to [ date ] at [ time ].', 1, 220),
('appt_cancelled', 'Appointment cancelled', 'Sent when it is cancelled', 'Hi [ first name ], your [ appointment ] with [ shop name ] on [ date ] at [ time ] is cancelled. Call [ shop phone ] to set a new time.', 1, 230);
