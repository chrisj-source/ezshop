-- 053 — tech labor as a sales pay deduction, and paid jobs keep their terms.
--
-- A commission line now records the costs it was worked out on, and a paid one
-- keeps them. Before this, changing a plan refigured jobs already paid and
-- carried the difference, so ticking a new cost would have taken money back.
--
-- Lines already written get the plan as it stands today, which is what they have
-- been worked out on until now. Nothing moves when this runs.

ALTER TABLE commission_lines MODIFY COLUMN cost_keys VARCHAR(255) NULL COMMENT 'commission and override: costs taken out, as set when it was written';
ALTER TABLE commission_lines ADD COLUMN IF NOT EXISTS terms_rate_pct DECIMAL(6,3) NULL COMMENT 'later changes use this rate when it is not rate_pct';

UPDATE commission_lines c JOIN pay_plans p ON p.user_id = c.user_id
   SET c.terms_rate_pct = IF(p.rate_pct = c.rate_pct, NULL, p.rate_pct),
       c.cost_keys = IF(p.mode = 'flat', '', COALESCE((SELECT GROUP_CONCAT(d.deduct_key) FROM pay_plan_deductions d WHERE d.user_id = c.user_id), ''))
 WHERE c.kind = 'commission' AND c.cost_keys IS NULL;

-- A flat figure is kept in this column in cents, so 7,2 refused anything from
-- $1,000 up: the flag failed, and a close lost the row.
ALTER TABLE ro_labour MODIFY COLUMN hours DECIMAL(12,2) NOT NULL DEFAULT 0 COMMENT 'a flat figure is kept here in cents';
