-- 049 — consent confirmed on a lead, before there is a file.
--
-- The sales app writes it while the car is still only a lead. Tied to the lead
-- it covers that car and nothing else, and the file takes it over when the
-- lead converts or is linked. Without the column the row would cover every
-- file the number is ever on.

ALTER TABLE consents ADD COLUMN IF NOT EXISTS lead_id BIGINT UNSIGNED NULL COMMENT 'transactional scope while the car is still a lead' AFTER ro_id;

ALTER TABLE consents ADD INDEX IF NOT EXISTS ix_consent_lead (lead_id);
