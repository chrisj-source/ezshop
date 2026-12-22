-- 057 — moving a file, lead or client to another location. Built 22 Dec 2026, a0.8.26.
--
-- A moved file stays here as a locked record, voided so it is off the board, the
-- reports and payroll. This column is what says it was moved and not voided.

ALTER TABLE repair_orders ADD COLUMN moved_to_company_id BIGINT UNSIGNED NULL COMMENT 'the location this file was moved to; the record here is locked';
ALTER TABLE leads ADD COLUMN moved_to_company_id BIGINT UNSIGNED NULL COMMENT 'the location this lead was moved to';
ALTER TABLE ro_flag_entries ADD COLUMN paid_elsewhere TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'paid by another location before the file came here; payroll here never pays it';
