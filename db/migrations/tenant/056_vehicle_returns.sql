-- 056 — vehicle returns. Built 21 Dec 2026, a0.8.25.
--
-- The transporter brings the car back to the customer, marks any loaner being
-- picked up, hands the phone over for a three-question survey and a signature.
-- The signed PDF goes into Documents. The survey is the owner's only.

CREATE TABLE IF NOT EXISTS vehicle_returns (
  id               BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  ro_id            BIGINT UNSIGNED NOT NULL,
  returned_on      DATE         NOT NULL,
  rental_provider  VARCHAR(32)  NULL COMMENT 'Avis, Budget, Loaner, Enterprise, Hertz, or NULL for none',
  rental_picked_up TINYINT(1)   NOT NULL DEFAULT 0 COMMENT 'the transporter took the rental or loaner back',
  loaner_miles     INT UNSIGNED NULL,
  loaner_fuel      VARCHAR(8)   NULL COMMENT 'E, 1/4, 1/2, 3/4, F',
  clean_score      VARCHAR(8)   NULL COMMENT 'good, okay, poor; NULL not answered',
  comm_score       VARCHAR(8)   NULL,
  repair_score     VARCHAR(8)   NULL,
  comment          TEXT         NULL,
  signer_name      VARCHAR(120) NOT NULL,
  signed_at        DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  document_id      BIGINT UNSIGNED NULL,
  alerted          INT          NOT NULL DEFAULT 0 COMMENT 'owners emailed about an answer that was not good',
  review_offered   TINYINT(1)   NOT NULL DEFAULT 0,
  review_answer    VARCHAR(4)   NULL COMMENT 'yes or no, the customer on the screen',
  review_sms_id    BIGINT UNSIGNED NULL,
  user_id          BIGINT UNSIGNED NULL,
  user_name        VARCHAR(120) NULL,
  KEY ix_return_ro (ro_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Who may do a return. Transporter is the point; owner holds everything anyway.
INSERT INTO role_caps (role_key, cap_key, can_see, can_change) VALUES
  ('transporter',  'vehicle_return', 1, 0),
  ('front_office', 'vehicle_return', 1, 0)
ON DUPLICATE KEY UPDATE can_see = VALUES(can_see);

-- The text that asks for a Google review. Sent only when the customer taps Yes
-- on the return screen. The wording is the shop's to change.
INSERT IGNORE INTO sms_templates (trigger_key, label, note, body, enabled, sort_order) VALUES
('review', 'Google review', 'Sent from a vehicle return when the customer taps Yes',
 'Thank you [ first name ]. If you have a minute, a Google review helps us a lot: [ review link ]', 1, 190);
