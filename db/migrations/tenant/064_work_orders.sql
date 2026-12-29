-- 064 — work orders signed on a phone. Built 29 Dec 2026, a0.8.39.
--
-- One row per signing. The answers and the wording are copied onto the row, so it
-- says what the customer saw even after the shop changes its form.

CREATE TABLE IF NOT EXISTS work_orders (
  id               BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  lead_id          BIGINT UNSIGNED NULL,
  ro_id            BIGINT UNSIGNED NULL,
  signed_on        VARCHAR(4)   NOT NULL DEFAULT 'lead' COMMENT 'lead or ro: where it was opened, and so whose copy is the original',
  data             MEDIUMTEXT   NOT NULL COMMENT 'JSON, the details as signed',
  wording          MEDIUMTEXT   NOT NULL COMMENT 'the exact wording shown, never a reference',
  initials         VARCHAR(16)  NULL,
  signer_name      VARCHAR(120) NOT NULL,
  signed_at        DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  copy_text        TINYINT(1)   NOT NULL DEFAULT 0 COMMENT 'the customer tapped to have it texted',
  copy_email       TINYINT(1)   NOT NULL DEFAULT 0,
  lead_document_id BIGINT UNSIGNED NULL,
  document_id      BIGINT UNSIGNED NULL,
  sign_key         VARCHAR(40)  NULL COMMENT 'one per press of Sign, so a press sent twice is saved once',
  user_id          BIGINT UNSIGNED NULL,
  user_name        VARCHAR(120) NULL,
  UNIQUE KEY uq_wo_key (sign_key),
  KEY ix_wo_lead (lead_id),
  KEY ix_wo_ro (ro_id),
  KEY ix_wo_leaddoc (lead_document_id),
  KEY ix_wo_doc (document_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Sales, estimators, front office and owners. The shop changes it in Permissions.
INSERT INTO role_caps (role_key, cap_key, can_see, can_change)
SELECT role_key, 'sign_work_order', 1, 0 FROM roles
 WHERE locked = 'owner' OR role_key IN ('salesperson', 'sales_manager', 'estimator', 'front_office')
ON DUPLICATE KEY UPDATE can_see = 1;
