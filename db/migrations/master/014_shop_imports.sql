-- 014 — one shop's records copied into another, one row per run.

CREATE TABLE IF NOT EXISTS shop_imports (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  source_company_id BIGINT UNSIGNED NOT NULL,
  target_company_id BIGINT UNSIGNED NOT NULL,
  state         ENUM('running','done','failed') NOT NULL DEFAULT 'running',
  step          VARCHAR(120)    NULL COMMENT 'what it is doing, for the screen',
  result        JSON            NULL,
  error         VARCHAR(500)    NULL,
  started_by    BIGINT UNSIGNED NULL,
  started_at    DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  finished_at   DATETIME        NULL,
  KEY ix_imports_target (target_company_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
