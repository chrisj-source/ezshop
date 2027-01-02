-- 069 — where an appointment happens. Built 2 Jan 2027, a0.8.57.
--
-- The appointment messages always gave the shop's address. Each booking now says
-- whether the customer comes to the shop or the shop goes to the customer.
-- at_address is only filled when it differs from the address on the lead or file.

ALTER TABLE appointments ADD COLUMN at_customer TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1 = the shop goes to the customer';
ALTER TABLE appointments ADD COLUMN at_address VARCHAR(255) NULL COMMENT 'only when it is not the address on the lead or file';

-- The fill-in now gives whichever address the appointment is at.
UPDATE sms_templates SET body = REGEXP_REPLACE(body, '(?i)[[] *shop address *[]]', '[ address ]') WHERE trigger_key LIKE 'appt%';
