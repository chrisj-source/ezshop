-- 063 — bills from vendors, and entering bills and payments in bulk. Built 28 Dec 2026, a0.8.38.
--
-- A bill is one row; what it is for is its lines, one per car, or one with no car
-- for a shop expense. Its total is the sum of its lines and is never stored.
-- A part or a sublet named on a bill line (bill_line_id) is priced by the bill
-- and by nothing else, so a file never counts the same part twice.

CREATE TABLE IF NOT EXISTS vendor_bills (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  vendor_id       BIGINT UNSIGNED NOT NULL,
  bill_no         VARCHAR(48)   NOT NULL,
  bill_date       DATE          NOT NULL,
  due_date        DATE          NULL,
  paid_on         DATE          NULL COMMENT 'NULL = not paid',
  paid_method     VARCHAR(16)   NULL COMMENT 'check, card, cash, eft',
  paid_reference  VARCHAR(64)   NULL,
  paid_by         BIGINT UNSIGNED NULL,
  created_by      BIGINT UNSIGNED NULL,
  created_by_name VARCHAR(120)  NULL,
  created_at      DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  voided_at       DATETIME      NULL,
  voided_by       BIGINT UNSIGNED NULL,
  void_reason     VARCHAR(190)  NULL,
  live_key VARCHAR(80)
    AS (IF(voided_at IS NULL, CONCAT(vendor_id, ':', UPPER(bill_no)), NULL)) STORED,
  UNIQUE KEY uq_bill_live (live_key),
  KEY ix_bill_date (bill_date),
  KEY ix_bill_paid (paid_on, due_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS vendor_bill_lines (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  bill_id         BIGINT UNSIGNED NOT NULL,
  ro_id           BIGINT UNSIGNED NULL COMMENT 'NULL = not for a car',
  kind            VARCHAR(8)    NOT NULL COMMENT 'parts, sublet, other; other never changes a file''s cost',
  amount_cents    BIGINT        NOT NULL COMMENT 'negative for a credit',
  note            VARCHAR(255)  NULL,
  KEY ix_bline_bill (bill_id),
  KEY ix_bline_ro (ro_id),
  CONSTRAINT fk_bline_bill FOREIGN KEY (bill_id) REFERENCES vendor_bills(id) ON DELETE CASCADE,
  CONSTRAINT fk_bline_ro FOREIGN KEY (ro_id) REFERENCES repair_orders(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- One row per press of Save, so a press sent twice is saved once.
CREATE TABLE IF NOT EXISTS accounting_batches (
  batch_key       VARCHAR(40)   NOT NULL PRIMARY KEY,
  what            VARCHAR(8)    NOT NULL COMMENT 'bills, payments',
  entries         INT           NOT NULL,
  total_cents     BIGINT        NOT NULL,
  user_id         BIGINT UNSIGNED NULL,
  user_name       VARCHAR(120)  NULL,
  created_at      DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE parts_lines ADD COLUMN bill_line_id BIGINT UNSIGNED NULL COMMENT 'priced by this vendor_bill_lines row';
ALTER TABLE sublets ADD COLUMN bill_line_id BIGINT UNSIGNED NULL COMMENT 'priced by this vendor_bill_lines row';

-- Owner and accounting. The shop ticks it wider in Permissions.
INSERT INTO role_caps (role_key, cap_key, can_see, can_change)
SELECT role_key, 'vendor_bills', 1, 1 FROM roles WHERE locked = 'owner' OR role_key = 'accounting'
ON DUPLICATE KEY UPDATE can_see = 1, can_change = 1;
