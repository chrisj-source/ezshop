-- 016 — shop_imports also records one file, lead or client sent between locations.

ALTER TABLE shop_imports ADD COLUMN kind VARCHAR(8) NOT NULL DEFAULT 'shop' COMMENT 'shop = the whole shop, move or copy = chosen records';
