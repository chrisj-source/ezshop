-- 070 — the address on the 24 hour reminder. Built 2 Jan 2027, a0.8.58.
--
-- Added to the end of the shop's own wording, unless it already gives an address.

UPDATE sms_templates SET body = CONCAT(TRIM(body), ' [ address ]')
 WHERE trigger_key = 'appt_confirm' AND body NOT REGEXP '(?i)[[] *(shop +)?address *[]]' AND CHAR_LENGTH(body) <= 460;
