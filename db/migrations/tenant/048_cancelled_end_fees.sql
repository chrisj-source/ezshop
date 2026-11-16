-- 048 — Canceled, and the fee bill on a total loss or a cancellation.
--
-- Canceled is a flag like total loss, not a status: it sends the car to lane 00
-- and keeps whatever slot it was in. Either flag may carry a fee bill (teardown,
-- storage, admin, estimate, tow). While one does, the fee total IS the file's
-- amount_cents, so payments, paid and close-out work unchanged; the repair
-- bill is parked in end_prior_amount_cents and put back when the flag is lifted.
-- One ADD COLUMN per statement (CLAUDE.md, schema drift).

ALTER TABLE repair_orders ADD COLUMN IF NOT EXISTS cancelled_at DATETIME NULL COMMENT 'own flag, like total loss. lane 00';
ALTER TABLE repair_orders ADD COLUMN IF NOT EXISTS cancelled_by BIGINT UNSIGNED NULL;
ALTER TABLE repair_orders ADD COLUMN IF NOT EXISTS cancelled_note VARCHAR(255) NULL;
ALTER TABLE repair_orders ADD COLUMN IF NOT EXISTS end_prior_amount_cents BIGINT NULL COMMENT 'the repair bill, parked while a fee bill stands';
ALTER TABLE repair_orders ADD INDEX IF NOT EXISTS ix_ro_cancelled (cancelled_at);

CREATE TABLE IF NOT EXISTS ro_end_fees (
  ro_id         BIGINT UNSIGNED NOT NULL,
  fee_key       ENUM('teardown','storage','admin','eval','tow') NOT NULL,
  amount_cents  BIGINT        NOT NULL DEFAULT 0 COMMENT 'storage: rate x days, worked out on save',
  rate_cents    BIGINT        NULL COMMENT 'storage only, per day',
  days          INT           NULL COMMENT 'storage only, typed in',
  updated_by    VARCHAR(120)  NULL,
  updated_at    DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (ro_id, fee_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
