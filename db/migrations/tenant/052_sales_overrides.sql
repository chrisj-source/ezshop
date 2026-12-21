-- 052 — sales manager overrides.
-- A manager is paid a percentage of what the people under them sell, by the
-- shop, on top of the salesperson's own commission.

CREATE TABLE IF NOT EXISTS sales_overrides (
  user_id     BIGINT UNSIGNED NOT NULL PRIMARY KEY COMMENT 'the manager, master users.id',
  active      TINYINT(1)    NOT NULL DEFAULT 1,
  rate_pct    DECIMAL(6,3)  NOT NULL DEFAULT 0,
  cost_keys   VARCHAR(255)  NOT NULL DEFAULT '' COMMENT 'costs taken out before the percentage, comma separated',
  updated_at  DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  updated_by  BIGINT UNSIGNED NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- A salesperson is under one manager, so the salesperson is the key.
CREATE TABLE IF NOT EXISTS sales_override_people (
  sales_user_id    BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  manager_user_id  BIGINT UNSIGNED NOT NULL,
  KEY ix_sop_manager (manager_user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE commission_lines MODIFY COLUMN kind ENUM('drop','commission','total_loss','recovery','adjustment','override') NOT NULL;
ALTER TABLE commission_lines ADD COLUMN IF NOT EXISTS source_user_id BIGINT UNSIGNED NULL COMMENT 'override only: whose sale it was';
ALTER TABLE commission_lines ADD COLUMN IF NOT EXISTS cost_keys VARCHAR(255) NULL COMMENT 'override only: costs taken out, as set when it was written';

-- The role. A shop that already made one by this name keeps its own.
INSERT INTO roles (role_key, label, rank_order, locked, own_only, is_custom, note)
SELECT 'sales_manager', 'Sales manager', 65, 'none', 0, 0,
       'Sees every lead and file. Can be paid an override on the salespeople under them.'
FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM roles WHERE role_key = 'sales_manager' OR LOWER(label) = 'sales manager');

INSERT IGNORE INTO role_caps (role_key, cap_key, can_see, can_change)
SELECT r.role_key, x.cap_key, 1, x.can_change
FROM roles r
JOIN (SELECT 'sees_all' AS cap_key, 0 AS can_change
      UNION ALL SELECT 'leads', 1
      UNION ALL SELECT 'win_lead', 0
      UNION ALL SELECT 'sales_manager', 0
      UNION ALL SELECT 'paperwork', 0
      UNION ALL SELECT 'cust_contact', 0
      UNION ALL SELECT 'notes', 1) x
WHERE r.role_key = 'sales_manager' AND r.is_custom = 0;
