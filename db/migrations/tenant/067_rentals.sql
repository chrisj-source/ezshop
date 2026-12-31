-- 067 — the shop's own rental cars and the agreements signed for them. Built 31 Dec 2026, a0.8.55.
--
-- One row per signing, as work_orders. A car is out while a rental on it has no back_on.

CREATE TABLE IF NOT EXISTS rental_cars (
  id         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  car_no     VARCHAR(32)  NOT NULL COMMENT 'the shop''s own number for it, Rental # on the agreement',
  vehicle    VARCHAR(120) NOT NULL DEFAULT '' COMMENT 'year, make, model, color',
  plate      VARCHAR(16)  NOT NULL DEFAULT '',
  vin        VARCHAR(17)  NOT NULL DEFAULT '',
  miles      INT UNSIGNED NULL COMMENT 'last reading, out or back',
  fuel       VARCHAR(4)   NULL COMMENT 'E, 1/4, 1/2, 3/4, F',
  retired_at DATETIME     NULL COMMENT 'no longer rented out; its agreements stay',
  created_at DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_rental_car_no (car_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS rentals (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  car_id      BIGINT UNSIGNED NOT NULL,
  lead_id     BIGINT UNSIGNED NULL COMMENT 'made from a lead; its file is found through the lead',
  ro_id       BIGINT UNSIGNED NULL COMMENT 'made from a file',
  data        MEDIUMTEXT   NOT NULL COMMENT 'JSON, the answers as signed. Never a full card number or CVV',
  wording     MEDIUMTEXT   NOT NULL COMMENT 'the exact wording shown, never a reference',
  initials    VARCHAR(16)  NULL,
  signer_name VARCHAR(120) NOT NULL,
  signed_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  out_on      DATE         NOT NULL,
  due_on      DATE         NULL COMMENT 'expected back, when somebody gave a day',
  back_on     DATE         NULL COMMENT 'NULL while the car is out',
  back_miles  INT UNSIGNED NULL,
  back_fuel   VARCHAR(4)   NULL,
  back_note   VARCHAR(1000) NULL,
  back_by     VARCHAR(120) NULL,
  storage_key VARCHAR(255) NOT NULL DEFAULT '' COMMENT 'the signed PDF',
  copy_text   TINYINT(1)   NOT NULL DEFAULT 0 COMMENT 'the customer tapped to have it texted',
  copy_email  TINYINT(1)   NOT NULL DEFAULT 0,
  sign_key    VARCHAR(40)  NULL COMMENT 'one per press of Sign, so a press sent twice is saved once',
  user_id     BIGINT UNSIGNED NULL,
  user_name   VARCHAR(120) NULL,
  UNIQUE KEY uq_rental_key (sign_key),
  KEY ix_rental_car (car_id, back_on),
  KEY ix_rental_lead (lead_id),
  KEY ix_rental_ro (ro_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
