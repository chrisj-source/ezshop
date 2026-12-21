-- 055 — the shop fee. A percentage of the approved total the shop keeps off the
-- top, before commissions and overrides. The percentage is the shop's
-- (shop_settings.shop_fee_pct, none until it is set); each job can switch it off.

ALTER TABLE repair_orders ADD COLUMN IF NOT EXISTS shop_fee_on TINYINT(1) NOT NULL DEFAULT 1 COMMENT 'the shop fee comes off this job';
ALTER TABLE repair_orders ADD COLUMN IF NOT EXISTS shop_fee_pct DECIMAL(6,3) NULL COMMENT 'the percentage it closed at, NULL follows the shop';
ALTER TABLE commission_lines ADD COLUMN IF NOT EXISTS shop_fee_pct DECIMAL(6,3) NULL COMMENT 'commission and override: the shop fee it was worked out on';

-- Closed before there was a fee: left alone.
UPDATE repair_orders SET shop_fee_on = 0 WHERE close_date IS NOT NULL OR closed_at IS NOT NULL;
