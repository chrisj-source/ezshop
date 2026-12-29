-- 065 — the work order replaces the sales form. Built 29 Dec 2026, a0.8.40.
--
-- What was filled in before the customer signed, so nobody types it twice. Its
-- own table because lead lists read every column on leads.

CREATE TABLE IF NOT EXISTS work_order_drafts (
  lead_id    BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  data       MEDIUMTEXT  NULL COMMENT 'JSON, filled in but not signed; NULL once signed',
  write_key  VARCHAR(40) NULL COMMENT 'one per write-up in the sales app, so one sent twice makes one lead',
  user_name  VARCHAR(120) NULL,
  updated_at DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_wod_key (write_key),
  CONSTRAINT fk_wod_lead FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
