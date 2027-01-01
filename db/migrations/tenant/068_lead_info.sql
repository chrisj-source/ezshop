-- 068 — a lead's information edited after it is created. Built 1 Jan 2027, a0.8.56.
--
-- Claim, insurance and VIN stay in work_order_drafts, which the work order and the
-- rental agreement already start from. `started` tells the two uses apart.

ALTER TABLE leads ADD COLUMN drop_tbd TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'staff said the drop-off date is not set yet';
ALTER TABLE work_order_drafts ADD COLUMN started TINYINT(1) NOT NULL DEFAULT 1 COMMENT '0 = only edited on the lead, nobody has filled in the work order';
