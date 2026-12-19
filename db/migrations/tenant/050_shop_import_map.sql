-- 050 — where a record came from when another shop was copied into this one.
--
-- Two shops number everything separately, so a copied record gets a new id.
-- This is the only place the old one is kept: it is what lets the copy follow
-- every link, and what stops a second run bringing the same file twice.

CREATE TABLE IF NOT EXISTS shop_import_map (
  source_company_id BIGINT UNSIGNED NOT NULL,
  table_name    VARCHAR(40)     NOT NULL,
  old_id        BIGINT UNSIGNED NOT NULL,
  new_id        BIGINT UNSIGNED NOT NULL,
  import_id     BIGINT UNSIGNED NOT NULL COMMENT 'master shop_imports.id',
  is_new        TINYINT(1)      NOT NULL DEFAULT 1 COMMENT '0 = this shop already had it, so nothing was written',
  new_number    VARCHAR(32)     NULL COMMENT 'RO or lead number given here because its own was taken',
  PRIMARY KEY (source_company_id, table_name, old_id),
  KEY ix_impmap_new (table_name, new_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
