-- Easy Shop — tenant (per-shop) database
-- The app runs this against a freshly created `es_<slug>` database when a
-- company is provisioned. Never run by hand except when testing.
--
-- user_id columns reference easyshop_master.users.id. They are plain BIGINTs
-- with no foreign key — cross-database FKs are not possible and not wanted.
-- Names are denormalised alongside so history survives a person leaving.

SET NAMES utf8mb4;

-- ===========================================================================
-- Shop configuration
-- ===========================================================================
CREATE TABLE shop_settings (
  setting_key     VARCHAR(64)   NOT NULL PRIMARY KEY,
  setting_value   TEXT          NULL,
  updated_at      DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO shop_settings (setting_key, setting_value) VALUES
  ('tech_sees_own_only', '1'),
  ('week_start', 'monday'),
  ('closed_days', 'sunday'),
  ('cap_drop', '6'), ('cap_pickup', '4'), ('cap_return', '5'),
  ('cap_estimate', '8'), ('cap_appraiser', '3');

-- Positions are platform-defined so reports line up across shops.
CREATE TABLE positions (
  position_key    VARCHAR(24)   NOT NULL PRIMARY KEY,
  label           VARCHAR(64)   NOT NULL,
  category        ENUM('production','management','office') NOT NULL,
  owner_role      VARCHAR(32)   NULL COMMENT 'which status owner_role this position fills',
  enabled         TINYINT(1)    NOT NULL DEFAULT 1,
  sort_order      INT           NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO positions (position_key, label, category, owner_role, sort_order) VALUES
  ('pdr','PDR tech','production','pdr tech',1),
  ('body','Body tech','production','body tech',2),
  ('paint','Paint tech','production','paint tech',3),
  ('ri','R&I tech','production','r&i tech',4),
  ('detail','Detail tech','production','detail tech',5),
  ('prod','Production manager','management','production manager',6),
  ('est','Estimator','management','estimator',7),
  ('parts','Parts manager','management','parts',8),
  ('office','Front office','office','front office',9),
  ('sales','Salesperson','office',NULL,10),
  ('transport','Transporter','office','transporter',11);

-- Shop-side profile for a master user.
CREATE TABLE staff (
  user_id         BIGINT UNSIGNED NOT NULL PRIMARY KEY COMMENT 'master users.id',
  display_name    VARCHAR(120)  NOT NULL,
  position_key    VARCHAR(24)   NULL,
  employee_code   VARCHAR(24)   NULL,
  efficiency      DECIMAL(4,2)  NULL COMMENT 'flagged hours produced per clocked hour',
  pay_basis       ENUM('hourly','flat','pct') NOT NULL DEFAULT 'hourly' COMMENT 'how their work is COSTED on a file',
  pay_mode        ENUM('per_car','salary') NOT NULL DEFAULT 'per_car' COMMENT 'how the person is PAID on the payroll screen',
  salary_cents    BIGINT        NOT NULL DEFAULT 0 COMMENT 'per period, when pay_mode is salary',
  rate_cents      BIGINT        NOT NULL DEFAULT 0 COMMENT 'per hour, or per car when flat',
  rate_pct        DECIMAL(6,3)  NOT NULL DEFAULT 0 COMMENT 'PDR only: a share of the job',
  commission_rate DECIMAL(5,2)  NULL,
  active          TINYINT(1)    NOT NULL DEFAULT 1,
  own_login       TINYINT(1)    NOT NULL DEFAULT 1 COMMENT '0 = had a sign-in before this shop added them',
  created_at      DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_staff_position (position_key, active),
  CONSTRAINT fk_staff_position FOREIGN KEY (position_key) REFERENCES positions(position_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ===========================================================================
-- Statuses, groups, lanes
-- ===========================================================================
CREATE TABLE status_groups (
  group_id        VARCHAR(24)   NOT NULL PRIMARY KEY,
  label           VARCHAR(80)   NOT NULL,
  sort_order      INT           NOT NULL DEFAULT 0,
  note            VARCHAR(500)  NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE lanes (
  lane_key        VARCHAR(24)   NOT NULL PRIMARY KEY,
  label           VARCHAR(64)   NOT NULL,
  enabled         TINYINT(1)    NOT NULL DEFAULT 1,
  parts_gate      ENUM('yes','warn','no') NOT NULL DEFAULT 'yes',
  owner_role      VARCHAR(32)   NOT NULL,
  module_tag      VARCHAR(24)   NULL,
  sort_order      INT           NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE statuses (
  slot_id             VARCHAR(64)  NOT NULL PRIMARY KEY COMMENT 'canonical, fixed. automations bind here',
  group_id            VARCHAR(24)  NOT NULL,
  lane_key            VARCHAR(24)  NULL,
  label               VARCHAR(120) NOT NULL COMMENT 'shop editable',
  customer_label      VARCHAR(120) NULL COMMENT 'wording for the portal and texts',
  kind                ENUM('milestone','queue','active','complete') NOT NULL,
  owner_role          VARCHAR(32)  NOT NULL,
  owner_is_override   TINYINT(1)   NOT NULL DEFAULT 0,
  age_yellow_hours    INT          NULL,
  age_red_hours       INT          NULL,
  follow_up_hours     INT          NULL,
  module_tags         VARCHAR(120) NULL,
  default_next        VARCHAR(64)  NULL,
  counts_toward_cycle TINYINT(1)   NOT NULL DEFAULT 1,
  is_terminal         TINYINT(1)   NOT NULL DEFAULT 0,
  notify_customer     TINYINT(1)   NOT NULL DEFAULT 0,
  visible             TINYINT(1)   NOT NULL DEFAULT 1,
  sort_order          INT          NOT NULL DEFAULT 0,
  is_custom           TINYINT(1)   NOT NULL DEFAULT 0 COMMENT 'added by the shop, 038',
  created_by          BIGINT UNSIGNED NULL,
  created_at          DATETIME     NULL,
  KEY ix_status_group (group_id, sort_order),
  KEY ix_status_owner (owner_role),
  CONSTRAINT fk_status_group FOREIGN KEY (group_id) REFERENCES status_groups(group_id),
  CONSTRAINT fk_status_lane FOREIGN KEY (lane_key) REFERENCES lanes(lane_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ===========================================================================
-- Clients and vehicles
-- ===========================================================================
CREATE TABLE clients (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  kind            ENUM('retail','wholesale','insurance') NOT NULL,
  wholesale_type  ENUM('dealer','hail','auction','fleet') NULL,
  name            VARCHAR(190)  NOT NULL,
  contact_name    VARCHAR(120)  NULL,
  phone           VARCHAR(32)   NULL,
  phone2          VARCHAR(32)   NULL,
  email           VARCHAR(190)  NULL,
  address         VARCHAR(255)  NULL,
  city            VARCHAR(120)  NULL,
  state           VARCHAR(8)    NULL,
  zip             VARCHAR(16)   NULL,
  terms           VARCHAR(48)   NULL COMMENT 'wholesale: Net 30, per event, on delivery',
  is_drp          TINYINT(1)    NOT NULL DEFAULT 0 COMMENT 'insurance only',
  adjuster_desk   VARCHAR(120)  NULL,
  platform_locked TINYINT(1)    NOT NULL DEFAULT 0,
  active          TINYINT(1)    NOT NULL DEFAULT 1,
  created_at      DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at      DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY ix_clients_kind (kind, active),
  KEY ix_clients_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE vehicles (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  client_id       BIGINT UNSIGNED NULL,
  vin             VARCHAR(24)   NULL,
  year            SMALLINT      NULL,
  make            VARCHAR(64)   NULL,
  model           VARCHAR(96)   NULL,
  color           VARCHAR(64)   NULL,
  plate           VARCHAR(16)   NULL,
  plate_state     VARCHAR(8)    NULL,
  mileage         INT           NULL,
  created_at      DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_vehicles_vin (vin),
  KEY ix_vehicles_client (client_id),
  CONSTRAINT fk_vehicle_client FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ===========================================================================
-- Repair orders
-- ===========================================================================
CREATE TABLE repair_orders (
  id                BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  ro_number         VARCHAR(32)   NOT NULL,
  client_id         BIGINT UNSIGNED NULL,
  vehicle_id        BIGINT UNSIGNED NULL,
  insurer_client_id BIGINT UNSIGNED NULL COMMENT 'clients row of kind=insurance',
  ro_type           ENUM('repair','wholesale','warranty') NOT NULL DEFAULT 'repair',
  repair_path       ENUM('pdr','conventional','both','undecided') NOT NULL DEFAULT 'undecided',
  status_slot       VARCHAR(64)   NULL,
  status_since      DATETIME      NULL,
  on_hold           TINYINT(1)    NOT NULL DEFAULT 0,
  hold_reason       VARCHAR(48)   NULL,
  hold_owner        ENUM('shop','insurance','customer') NULL,
  hold_since        DATETIME      NULL,
  suspended_from    VARCHAR(64)   NULL COMMENT 'slot to return to on release',
  claim_number      VARCHAR(64)   NULL,
  policy_number     VARCHAR(64)   NULL,
  date_of_loss      DATE          NULL,
  adjuster          VARCHAR(120)  NULL,
  adjuster_phone    VARCHAR(32)   NULL,
  adjuster_email    VARCHAR(190)  NULL,
  amount_cents      BIGINT        NOT NULL DEFAULT 0,
  /* deductible_cents lives with the close-out columns further down — it was
     declared twice here, which is why provisioning a new shop failed. */
  deductible_waived TINYINT(1)    NOT NULL DEFAULT 0,
  parts_cost_cents  BIGINT        NOT NULL DEFAULT 0,
  sublet_cost_cents BIGINT        NOT NULL DEFAULT 0,
  rental_cost_cents BIGINT        NOT NULL DEFAULT 0,
  towing_cost_cents BIGINT        NOT NULL DEFAULT 0,
  materials_cost_cents BIGINT     NOT NULL DEFAULT 0,
  discount_cents    BIGINT        NOT NULL DEFAULT 0,
  shortpay_cents    BIGINT        NOT NULL DEFAULT 0,
  deductible_cents  BIGINT        NOT NULL DEFAULT 0 COMMENT 'what the customer owes',
  deductible_collect TINYINT(1)   NOT NULL DEFAULT 1,
  deductible_charge_cents BIGINT  NOT NULL DEFAULT 0 COMMENT 'what we are actually charging',
  rental_provider   VARCHAR(32)   NULL COMMENT 'Avis, Budget, Enterprise, Hertz, Loaner',
  rental_covered    TINYINT(1)    NOT NULL DEFAULT 0 COMMENT 'policy covers it, so there is reimbursement to chase',
  commission_payable TINYINT(1)   NOT NULL DEFAULT 1 COMMENT 'marked on the sales pay side, per file',
  shop_fee_on       TINYINT(1)    NOT NULL DEFAULT 1 COMMENT 'the shop fee comes off this job',
  shop_fee_pct      DECIMAL(6,3)  NULL COMMENT 'the percentage it closed at, NULL follows the shop',
  moved_to_company_id BIGINT UNSIGNED NULL COMMENT 'the location this file was moved to; the record here is locked',
  picked_up_at      DATETIME      NULL COMMENT 'Date picked up — stamped at Picked Up (tenant 047)',
  sales_pct         DECIMAL(5,2)  NULL COMMENT 'salesperson 1 share; NULL = no split',
  sales2_user_id    BIGINT UNSIGNED NULL,
  sales2_pct        DECIMAL(5,2)  NULL,
  sales3_user_id    BIGINT UNSIGNED NULL,
  sales3_pct        DECIMAL(5,2)  NULL,
  materials_flat_cents BIGINT     NOT NULL DEFAULT 0 COMMENT 'used when there are no paint hours',
  labor_hours       DECIMAL(7,2)  NOT NULL DEFAULT 0,
  target_days       INT           NULL,
  promised_at       DATE          NULL,
  opened_at         DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  approved_at       DATETIME      NULL,
  delivered_at      DATETIME      NULL,
  closed_at         DATETIME      NULL,
  archived_at       DATETIME      NULL COMMENT 'derivatives dropped, record intact',
  purged_at         DATETIME      NULL COMMENT 'personal data erased, accounting shell kept',
  close_date        DATE          NULL COMMENT 'the books date, set and re-set by hand',
  closed_by         BIGINT UNSIGNED NULL,
  paid              TINYINT(1)    NOT NULL DEFAULT 0 COMMENT 'derived: paid_cents >= amount_cents',
  paid_cents        BIGINT        NOT NULL DEFAULT 0 COMMENT 'sum of live payments, written by the payment endpoints',
  paid_at           DATETIME      NULL,
  total_loss_at     DATETIME      NULL COMMENT 'own flag, like void. the board draws lane 00 from it',
  total_loss_by     BIGINT UNSIGNED NULL,
  total_loss_note   VARCHAR(255)  NULL,
  cancelled_at      DATETIME      NULL COMMENT 'own flag, like total loss. lane 00',
  cancelled_by      BIGINT UNSIGNED NULL,
  cancelled_note    VARCHAR(255)  NULL,
  end_prior_amount_cents BIGINT   NULL COMMENT 'the repair bill, parked while a fee bill stands',
  web_request_id    BIGINT UNSIGNED NULL COMMENT 'an unanswered website submission about this car; cleared when the queue answers it',
  voided_at         DATETIME      NULL COMMENT 'own flag, not a status and not a hold',
  voided_days       INT           NOT NULL DEFAULT 0 COMMENT 'days spent voided, subtracted from days in shop',
  reopen_count      INT           NOT NULL DEFAULT 0,
  created_by        BIGINT UNSIGNED NULL,
  updated_at        DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_ro_number (ro_number),
  KEY ix_ro_open (closed_at, status_slot),
  KEY ix_ro_retention (closed_at, archived_at, purged_at),
  KEY ix_ro_close_date (close_date, paid),
  KEY ix_ro_total_loss (total_loss_at),
  KEY ix_ro_cancelled (cancelled_at),
  KEY ix_ro_voided (voided_at),
  KEY ix_ro_client (client_id),
  KEY ix_ro_vehicle (vehicle_id),
  CONSTRAINT fk_ro_client FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE SET NULL,
  CONSTRAINT fk_ro_vehicle FOREIGN KEY (vehicle_id) REFERENCES vehicles(id) ON DELETE SET NULL,
  CONSTRAINT fk_ro_status FOREIGN KEY (status_slot) REFERENCES statuses(slot_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- The fee bill on a total loss or a cancellation (tenant 048). While one
-- stands, its total is the file's amount_cents.
CREATE TABLE ro_end_fees (
  ro_id         BIGINT UNSIGNED NOT NULL,
  fee_key       ENUM('teardown','storage','admin','eval','tow') NOT NULL,
  amount_cents  BIGINT        NOT NULL DEFAULT 0,
  rate_cents    BIGINT        NULL,
  days          INT           NULL,
  updated_by    VARCHAR(120)  NULL,
  updated_at    DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (ro_id, fee_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- One row per void, kept after a reopen so the void report can show what was
-- voided, why, by whom, and which of them came back. The file itself is the
-- same record throughout: void and reopen are states it passes through.
CREATE TABLE ro_voids (
  id                BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  ro_id             BIGINT UNSIGNED NOT NULL,
  ro_number         VARCHAR(32)   NOT NULL COMMENT 'number the file held when it was voided',
  reason            VARCHAR(48)   NOT NULL,
  note              VARCHAR(255)  NULL,
  status_slot       VARCHAR(64)   NULL COMMENT 'slot it was sitting in',
  amount_cents      BIGINT        NOT NULL DEFAULT 0,
  parts_cancelled   INT           NOT NULL DEFAULT 0,
  parts_flagged     INT           NOT NULL DEFAULT 0 COMMENT 'already ordered, flagged for return',
  voided_at         DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  voided_by         BIGINT UNSIGNED NULL,
  voided_by_name    VARCHAR(120)  NULL,
  reopened_at       DATETIME      NULL,
  reopened_by       BIGINT UNSIGNED NULL,
  reopened_by_name  VARCHAR(120)  NULL,
  reopened_number   VARCHAR(32)   NULL COMMENT 'number it came back under',
  KEY ix_voids_ro (ro_id),
  KEY ix_voids_when (voided_at),
  CONSTRAINT fk_voids_ro FOREIGN KEY (ro_id) REFERENCES repair_orders(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE ro_assignments (
  ro_id           BIGINT UNSIGNED NOT NULL,
  position_key    VARCHAR(24)   NOT NULL COMMENT 'sales, pdr, body, paint, ri',
  user_id         BIGINT UNSIGNED NULL,
  display_name    VARCHAR(120)  NULL,
  assigned_at     DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  assigned_by     BIGINT UNSIGNED NULL,
  PRIMARY KEY (ro_id, position_key),
  KEY ix_assign_user (user_id),
  CONSTRAINT fk_assign_ro FOREIGN KEY (ro_id) REFERENCES repair_orders(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Every status move. This is what cycle time, touch time and the
-- "who moved it and when" line on the drawer are computed from.
CREATE TABLE ro_status_history (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  ro_id           BIGINT UNSIGNED NOT NULL,
  from_slot       VARCHAR(64)   NULL,
  to_slot         VARCHAR(64)   NOT NULL,
  from_label      VARCHAR(120)  NULL COMMENT 'label at the time of the move',
  to_label        VARCHAR(120)  NULL,
  lane_changed    TINYINT(1)    NOT NULL DEFAULT 0,
  reason          VARCHAR(255)  NULL,
  is_rework       TINYINT(1)    NOT NULL DEFAULT 0,
  user_id         BIGINT UNSIGNED NULL,
  user_name       VARCHAR(120)  NULL,
  created_at      DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_hist_ro (ro_id, created_at),
  CONSTRAINT fk_hist_ro FOREIGN KEY (ro_id) REFERENCES repair_orders(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE ro_notes (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  ro_id           BIGINT UNSIGNED NOT NULL,
  kind            ENUM('note','auto','customer','insurance','sms','email') NOT NULL DEFAULT 'note',
  body            TEXT          NOT NULL,
  -- A note typed "# …" is internal: readable only by roles holding
  -- `internal_notes`, by its author, and by anybody tagged in that one note.
  -- Everyone else is shown nothing at all — no placeholder, no count.
  internal        TINYINT(1)    NOT NULL DEFAULT 0,
  user_id         BIGINT UNSIGNED NULL,
  user_name       VARCHAR(120)  NULL,
  created_at      DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_notes_ro (ro_id, created_at),
  KEY ix_notes_internal (ro_id, internal),
  CONSTRAINT fk_notes_ro FOREIGN KEY (ro_id) REFERENCES repair_orders(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE ro_promises (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  ro_id           BIGINT UNSIGNED NOT NULL,
  body            VARCHAR(255)  NOT NULL,
  done            TINYINT(1)    NOT NULL DEFAULT 0,
  created_by      BIGINT UNSIGNED NULL,
  created_at      DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_prom_ro (ro_id),
  CONSTRAINT fk_prom_ro FOREIGN KEY (ro_id) REFERENCES repair_orders(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ===========================================================================
-- Documents
-- ===========================================================================
CREATE TABLE documents (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  ro_id           BIGINT UNSIGNED NOT NULL,
  doc_type        VARCHAR(64)   NOT NULL,
  label           VARCHAR(190)  NOT NULL,
  storage_key     VARCHAR(255)  NOT NULL COMMENT 'path on disk or object key',
  thumb_key       VARCHAR(255)  NULL,
  thumb_state     ENUM('pending','ready','failed','none') NOT NULL DEFAULT 'none' COMMENT 'none = nothing to make, e.g. a .txt',
  thumb_tries     TINYINT UNSIGNED NOT NULL DEFAULT 0,
  mime_type       VARCHAR(96)   NULL,
  source_mime     VARCHAR(100)  NULL COMMENT 'what the browser sent, when we converted it',
  width           INT           NULL,
  height          INT           NULL,
  rotation        SMALLINT      NOT NULL DEFAULT 0 COMMENT '0, 90, 180, 270 — display only',
  page_count      SMALLINT UNSIGNED NULL COMMENT 'PDFs only',
  is_image        TINYINT(1)    NOT NULL DEFAULT 0,
  is_pdf          TINYINT(1)    NOT NULL DEFAULT 0,
  size_bytes      BIGINT        NOT NULL DEFAULT 0,
  is_money_doc    TINYINT(1)    NOT NULL DEFAULT 0 COMMENT 'hidden from roles without money access',
  version_of      BIGINT UNSIGNED NULL,
  uploaded_by     BIGINT UNSIGNED NULL,
  uploaded_name   VARCHAR(120)  NULL,
  created_at      DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  deleted_at      DATETIME      NULL,
  KEY ix_doc_ro (ro_id, created_at),
  KEY ix_doc_images (ro_id, is_image, created_at),
  KEY ix_doc_pending (thumb_state, id),
  CONSTRAINT fk_doc_ro FOREIGN KEY (ro_id) REFERENCES repair_orders(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ===========================================================================
-- Supplements and sublet
-- ===========================================================================
CREATE TABLE supplements (
  id                BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  ro_id             BIGINT UNSIGNED NOT NULL,
  seq               INT           NOT NULL COMMENT '0 = the original estimate',
  state             ENUM('draft','sent','awaiting','approved','partial','denied') NOT NULL DEFAULT 'draft',
  block_level       ENUM('hard','soft','none') NOT NULL DEFAULT 'soft',
  requested_cents   BIGINT        NOT NULL DEFAULT 0,
  approved_cents    BIGINT        NOT NULL DEFAULT 0,
  held_total_cents  BIGINT        NULL COMMENT 'the file amount once this is approved',
  held_labor_hours  DECIMAL(7,2)  NULL COMMENT 'the labor hours once this is approved',
  sent_at           DATE          NULL,
  decided_at        DATE          NULL,
  note              VARCHAR(400)  NULL,
  created_by        BIGINT UNSIGNED NULL,
  created_at        DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_supp_seq (ro_id, seq),
  KEY ix_supp_state (state),
  CONSTRAINT fk_supp_ro FOREIGN KEY (ro_id) REFERENCES repair_orders(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE sublets (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  ro_id           BIGINT UNSIGNED NOT NULL,
  service         VARCHAR(64)   NOT NULL COMMENT 'ADAS calibration, glass, alignment, stripes, wrap…',
  vendor          VARCHAR(160)  NULL,
  state           ENUM('scheduled','out','returned','invoiced') NOT NULL DEFAULT 'scheduled',
  out_at          DATE          NULL,
  back_at         DATE          NULL,
  cost_cents      BIGINT        NOT NULL DEFAULT 0,
  po_number       VARCHAR(48)   NULL,
  bill_line_id    BIGINT UNSIGNED NULL COMMENT 'priced by this vendor_bill_lines row',
  created_at      DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_sublet_ro (ro_id),
  CONSTRAINT fk_sublet_ro FOREIGN KEY (ro_id) REFERENCES repair_orders(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ===========================================================================
-- Parts
-- ===========================================================================
CREATE TABLE vendors (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name            VARCHAR(160)  NOT NULL,
  kind            VARCHAR(48)   NULL,
  phone           VARCHAR(32)   NULL,
  email           VARCHAR(190)  NULL,
  active          TINYINT(1)    NOT NULL DEFAULT 1,
  deleted_at      DATETIME      NULL COMMENT 'hidden everywhere; kept so old lines keep the name'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE parts_lines (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  ro_id           BIGINT UNSIGNED NOT NULL,
  supplement_id   BIGINT UNSIGNED NULL COMMENT 'which supplement added it',
  vendor_id       BIGINT UNSIGNED NULL,
  line_no         INT           NULL COMMENT 'line number on the estimate',
  description     VARCHAR(255)  NOT NULL,
  part_number     VARCHAR(64)   NULL,
  part_type       ENUM('oem','aftermarket','used','recycled','reconditioned') NULL COMMENT 'what was ordered',
  part_type_estimated ENUM('oem','aftermarket','used','recycled','reconditioned') NULL COMMENT 'what the estimate called for',
  qty             INT           NOT NULL DEFAULT 1,
  qty_received    INT           NOT NULL DEFAULT 0,
  price_cents     BIGINT        NOT NULL DEFAULT 0 COMMENT 'what the estimate pays',
  cost_cents      BIGINT        NOT NULL DEFAULT 0 COMMENT 'what the shop pays the vendor',
  po_number       VARCHAR(48)   NULL,
  invoice_no      VARCHAR(48)   NULL,
  bill_line_id    BIGINT UNSIGNED NULL COMMENT 'priced by this vendor_bill_lines row',
  state           ENUM('need','ordered','partial','received','backordered','returned','not_needed')
                    NOT NULL DEFAULT 'need',
  gating          TINYINT(1)    NOT NULL DEFAULT 1 COMMENT 'holds the parts gate',
  ordered_at      DATE          NULL,
  eta             DATE          NULL,
  received_at     DATE          NULL,
  return_flagged_at DATETIME    NULL COMMENT 'ordered against a file that was voided',
  return_cleared_at DATETIME    NULL,
  note            VARCHAR(255)  NULL,
  updated_at      DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY ix_parts_ro (ro_id, state),
  KEY ix_parts_eta (eta, state),
  KEY ix_parts_returns (return_flagged_at, return_cleared_at),
  CONSTRAINT fk_parts_ro FOREIGN KEY (ro_id) REFERENCES repair_orders(id) ON DELETE CASCADE,
  CONSTRAINT fk_parts_vendor FOREIGN KEY (vendor_id) REFERENCES vendors(id) ON DELETE SET NULL,
  CONSTRAINT fk_parts_supp FOREIGN KEY (supplement_id) REFERENCES supplements(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ===========================================================================
-- Leads
-- ===========================================================================
CREATE TABLE leads (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  lead_number     VARCHAR(24)   NOT NULL,
  source          VARCHAR(48)   NOT NULL COMMENT 'phone, walk-in, website, referral, google, scheduler, sales app',
  state           ENUM('new','contacted','estimate_written','estimate_sent','appraisal_booked','won','lost') NOT NULL DEFAULT 'new',
  lost_reason     VARCHAR(64)   NULL,
  payer           ENUM('cash','insurance') NOT NULL DEFAULT 'cash' COMMENT 'cash-pay stops at estimate_written; only insurance reaches estimate_sent',
  first_name      VARCHAR(80)   NULL,
  last_name       VARCHAR(80)   NULL,
  phone           VARCHAR(32)   NULL,
  email           VARCHAR(190)  NULL,
  address         VARCHAR(190)  NULL,
  city            VARCHAR(90)   NULL,
  addr_state      VARCHAR(32)   NULL COMMENT 'US state. NOT `state` — that is the lead status enum above',
  zip             VARCHAR(16)   NULL,
  vehicle_text    VARCHAR(160)  NULL,
  damage_note     VARCHAR(2000) NULL,
  campaign        VARCHAR(60)   NULL COMMENT 'the tag on the link the customer followed, from the website form',
  source_url      VARCHAR(400)  NULL COMMENT 'the shop own page it was submitted from',
  estimate_cents  BIGINT        NULL COMMENT 'what was quoted at the counter. Required to mark estimate_written',
  estimate_written_at DATETIME  NULL,
  estimate_written_by BIGINT UNSIGNED NULL,
  estimate_note   VARCHAR(255)  NULL,
  estimate_requoted_at DATETIME NULL COMMENT 'last time the figure was replaced; the old one is in lead_events',
  owner_user_id   BIGINT UNSIGNED NULL,
  owner_pct       DECIMAL(5,2)  NULL COMMENT 'salesperson 1 share; NULL = no split',
  sales2_user_id  BIGINT UNSIGNED NULL,
  sales2_pct      DECIMAL(5,2)  NULL,
  sales3_user_id  BIGINT UNSIGNED NULL,
  sales3_pct      DECIMAL(5,2)  NULL,
  pipe_status     VARCHAR(32)   NULL COMMENT 'lib/pipeline.ts; NULL = the lane first status',
  esc_step        TINYINT       NOT NULL DEFAULT 0 COMMENT 'ladder step reached since the last touch',
  esc_step_at     DATETIME      NULL,
  pipe_status_at  DATETIME      NULL,
  referrer_id     BIGINT UNSIGNED NULL,
  referral_no_fee TINYINT(1)    NOT NULL DEFAULT 0,
  referral_fee_cents BIGINT     NULL,
  referral_payee  VARCHAR(160)  NULL COMMENT 'dealer fees: who it is paid to this time',
  referral_tl_decision ENUM('pay','none') NULL COMMENT 'total loss: a manager decides',
  referral_tl_by  VARCHAR(120)  NULL,
  referral_tl_at  DATETIME      NULL,
  contract_doc_id BIGINT UNSIGNED NULL COMMENT 'photo from the sales app',
  appointment_id  BIGINT UNSIGNED NULL,
  drop_tbd        TINYINT(1)    NOT NULL DEFAULT 0 COMMENT 'staff said the drop-off date is not set yet',
  ro_id           BIGINT UNSIGNED NULL COMMENT 'the file this lead became, converted or linked',
  ro_link_kind    ENUM('converted','linked') NULL COMMENT 'converted = this lead wrote the file; linked = it already existed',
  ro_linked_at    DATETIME      NULL,
  ro_linked_by    BIGINT UNSIGNED NULL,
  won_by_hand     TINYINT(1)    NOT NULL DEFAULT 0 COMMENT 'won was set at the desk, not by a conversion',
  won_by_user_id  BIGINT UNSIGNED NULL,
  won_by_name     VARCHAR(120)  NULL,
  won_at          DATETIME      NULL,
  win_note        VARCHAR(255)  NULL,
  received_at     DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  first_reply_at  DATETIME      NULL,
  last_followup_at DATETIME     NULL,
  chase_notified_at DATETIME     NULL COMMENT 'automatic chase message sent; cleared when chased',
  followup_snooze_until DATE     NULL COMMENT 'set by hand to hold it longer',
  settled_at      DATETIME      NULL,
  deleted_at      DATETIME      NULL COMMENT 'soft delete, like a void',
  deleted_by      BIGINT UNSIGNED NULL,
  delete_reason   VARCHAR(64)   NULL,
  moved_to_company_id BIGINT UNSIGNED NULL COMMENT 'the location this lead was moved to',
  UNIQUE KEY uq_lead_number (lead_number),
  -- A file answers to one lead, whether it was converted or linked by hand.
  UNIQUE KEY uq_lead_ro (ro_id),
  KEY ix_lead_state (state, received_at),
  KEY ix_lead_deleted (deleted_at),
  KEY ix_lead_quote (estimate_written_at, estimate_cents),
  CONSTRAINT fk_lead_ro FOREIGN KEY (ro_id) REFERENCES repair_orders(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE lead_events (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  lead_id         BIGINT UNSIGNED NOT NULL,
  kind            ENUM('note','auto','followup','appointment','estimate') NOT NULL DEFAULT 'note',
  body            VARCHAR(500)  NOT NULL,
  user_id         BIGINT UNSIGNED NULL,
  user_name       VARCHAR(120)  NULL,
  created_at      DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_levent_lead (lead_id, created_at),
  CONSTRAINT fk_levent_lead FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ===========================================================================
-- Scheduler
-- ===========================================================================
CREATE TABLE appointments (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  kind            ENUM('drop','pickup','return','estimate','appraiser','sublet') NOT NULL,
  starts_at       DATETIME      NOT NULL,
  duration_min    INT           NOT NULL DEFAULT 30,
  ro_id           BIGINT UNSIGNED NULL,
  lead_id         BIGINT UNSIGNED NULL,
  customer_name   VARCHAR(160)  NOT NULL,
  vehicle_text    VARCHAR(160)  NULL,
  phone           VARCHAR(32)   NULL,
  email           VARCHAR(190)  NULL,
  note            VARCHAR(2000) NULL,
  remind_1d       TINYINT(1)    NOT NULL DEFAULT 1 COMMENT '0 = the customer is not told or asked',
  remind_12h      TINYINT(1)    NOT NULL DEFAULT 1,
  gcal_event_id   VARCHAR(128)  NULL,
  created_by      BIGINT UNSIGNED NULL,
  assigned_user_id BIGINT UNSIGNED NULL COMMENT 'whose day this sits in, for conflicts',
  carrier         VARCHAR(120)  NULL COMMENT 'transport company, or the sublet vendor',
  due_back        DATE          NULL COMMENT 'sublet only: when the vendor says it is back',
  override_note   VARCHAR(255)  NULL COMMENT 'what was overridden when this was booked',
  created_at      DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  cancelled_at    DATETIME      NULL,
  told_for        DATETIME      NULL COMMENT 'the starts_at the customer was last told',
  told_how        VARCHAR(8)    NULL COMMENT 'sms, email, web, off, old; NULL = could not be reached',
  asked_for       DATETIME      NULL COMMENT 'the starts_at they were asked to confirm',
  asked_how       VARCHAR(8)    NULL COMMENT 'sms or email; NULL = could not be asked',
  asked_at        DATETIME      NULL,
  confirm_state   VARCHAR(12)   NULL COMMENT 'confirmed or reschedule',
  confirm_at      DATETIME      NULL,
  confirm_by      VARCHAR(120)  NULL,
  flagged_for     DATETIME      NULL COMMENT 'the starts_at the staff were messaged about, 8 hours before',
  cancel_told     TINYINT(1)    NOT NULL DEFAULT 0,
  at_customer     TINYINT(1)    NOT NULL DEFAULT 0 COMMENT '1 = the shop goes to the customer',
  at_address      VARCHAR(255)  NULL COMMENT 'only when it is not the address on the lead or file',
  KEY ix_appt_day (starts_at, kind),
  KEY ix_appt_assigned (assigned_user_id, starts_at),
  KEY ix_appt_ro (ro_id),
  CONSTRAINT fk_appt_ro FOREIGN KEY (ro_id) REFERENCES repair_orders(id) ON DELETE SET NULL,
  CONSTRAINT fk_appt_lead FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Time an employee is off. A layer over the week, not an appointment type: a
-- date range, optionally narrowed to hours within the day. Owner maintained.
CREATE TABLE employee_time_off (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id       BIGINT UNSIGNED NOT NULL,
  display_name  VARCHAR(120)  NOT NULL COMMENT 'copied so the block reads right if the person leaves',
  starts_on     DATE          NOT NULL,
  ends_on       DATE          NOT NULL COMMENT 'inclusive',
  start_time    TIME          NULL COMMENT 'null = from the start of the day',
  end_time      TIME          NULL COMMENT 'null = to the end of the day',
  reason        VARCHAR(120)  NULL,
  created_by    BIGINT UNSIGNED NULL,
  created_name  VARCHAR(120)  NULL,
  created_at    DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  cancelled_at  DATETIME      NULL,
  KEY ix_off_span (starts_on, ends_on),
  KEY ix_off_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- The shop's Google Calendar link. Push only: appointments are written out,
-- nothing is read back in.
CREATE TABLE calendar_connections (
  id             BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  provider       VARCHAR(24)   NOT NULL DEFAULT 'google',
  calendar_id    VARCHAR(190)  NULL COMMENT 'which calendar appointments land on',
  calendar_name  VARCHAR(190)  NULL,
  account_email  VARCHAR(190)  NULL,
  access_token   TEXT          NULL,
  refresh_token  TEXT          NULL,
  expires_at     DATETIME      NULL,
  state          ENUM('connected','error','disconnected') NOT NULL DEFAULT 'connected',
  last_error     VARCHAR(255)  NULL,
  last_push_at   DATETIME      NULL,
  connected_by   BIGINT UNSIGNED NULL,
  connected_name VARCHAR(120)  NULL,
  created_at     DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_cal_provider (provider)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ===========================================================================
-- Notifications
-- ===========================================================================
CREATE TABLE notification_groups (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name            VARCHAR(120)  NOT NULL,
  description     VARCHAR(255)  NULL,
  created_at      DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE notification_group_members (
  group_id        BIGINT UNSIGNED NOT NULL,
  member_type     ENUM('position','user') NOT NULL,
  position_key    VARCHAR(24)   NULL,
  user_id         BIGINT UNSIGNED NULL,
  PRIMARY KEY (group_id, member_type, position_key, user_id),
  CONSTRAINT fk_ngm_group FOREIGN KEY (group_id) REFERENCES notification_groups(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE status_routes (
  slot_id       VARCHAR(48) NOT NULL,
  target_kind   ENUM('role','assigned') NOT NULL,
  target_key    VARCHAR(32) NOT NULL COMMENT 'role_key, or tech/pdr/paint/detail',
  created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (slot_id, target_kind, target_key),
  KEY ix_sroute_slot (slot_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE notification_subscriptions (
  group_id        BIGINT UNSIGNED NOT NULL,
  event_key       VARCHAR(32)   NOT NULL COMMENT 'status.change, parts.arrived, parts.late, parts.return, supp.decision, age.red, assign.file, sms.reply',
  enabled         TINYINT(1)    NOT NULL DEFAULT 1,
  scope           VARCHAR(48)   NULL COMMENT 'owned | any | picked',
  scope_detail    JSON          NULL COMMENT 'picked slot ids, ETA offsets',
  channel_app     TINYINT(1)    NOT NULL DEFAULT 1,
  channel_email   TINYINT(1)    NOT NULL DEFAULT 0,
  channel_sms     TINYINT(1)    NOT NULL DEFAULT 0,
  PRIMARY KEY (group_id, event_key),
  CONSTRAINT fk_nsub_group FOREIGN KEY (group_id) REFERENCES notification_groups(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE notifications (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id         BIGINT UNSIGNED NOT NULL,
  group_id        BIGINT UNSIGNED NULL,
  event_key       VARCHAR(32)   NOT NULL,
  ro_id           BIGINT UNSIGNED NULL,
  lead_id         BIGINT UNSIGNED NULL,
  title           VARCHAR(120)  NOT NULL,
  body            VARCHAR(500)  NOT NULL,
  dedupe_key      VARCHAR(190)  NULL COMMENT 'one per person per event per file',
  read_at         DATETIME      NULL,
  deleted_at      DATETIME      NULL COMMENT 'hidden from this recipient, never removed',
  dispatch_state  ENUM('app','queued','sent','failed') NOT NULL DEFAULT 'app',
  created_at      DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_notif_dedupe (user_id, dedupe_key),
  KEY ix_notif_inbox (user_id, read_at, created_at),
  KEY ix_notif_live (user_id, deleted_at, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Every attempt to put a message in front of somebody, in-app included. SMS and
-- email are further rows on the same message rather than a parallel system.
CREATE TABLE notification_deliveries (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  notification_id BIGINT UNSIGNED NOT NULL,
  user_id         BIGINT UNSIGNED NOT NULL COMMENT 'denormalised, so a purge leaves the trail',
  channel         ENUM('app','email','sms') NOT NULL,
  address         VARCHAR(190)  NULL COMMENT 'the email or number as it was at send time',
  state           ENUM('pending','sent','failed','skipped','suppressed') NOT NULL DEFAULT 'pending'
                  COMMENT 'suppressed = deliberately not attempted; never retry one',
  provider_ref    VARCHAR(120)  NULL,
  error           VARCHAR(255)  NULL,
  created_at      DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  sent_at         DATETIME      NULL,
  KEY ix_deliv_note (notification_id),
  KEY ix_deliv_user (user_id, created_at),
  CONSTRAINT fk_deliv_note FOREIGN KEY (notification_id) REFERENCES notifications(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ===========================================================================
-- EMS imports
-- A file lands, is parsed, and WAITS. Nothing touches a repair order until
-- someone accepts it on the import screen.
-- ===========================================================================
CREATE TABLE ems_imports (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  source          ENUM('agent','upload') NOT NULL DEFAULT 'agent',
  agent_label     VARCHAR(120)  NULL,
  estimating_system VARCHAR(32) NULL COMMENT 'ccc, mitchell, audatex',
  envelope_name   VARCHAR(190)  NULL COMMENT 'the EMS set name, eg a9062516',
  ro_number       VARCHAR(32)   NULL COMMENT 'parsed from the file',
  claim_number    VARCHAR(64)   NULL,
  insurer_name    VARCHAR(190)  NULL COMMENT 'carrier as the estimate wrote it',
  insurer_phone   VARCHAR(32)   NULL,
  policy_number   VARCHAR(64)   NULL,
  deductible_cents BIGINT       NULL,
  deductible_waived TINYINT(1)  NOT NULL DEFAULT 0,
  date_of_loss    DATE          NULL,
  adjuster        VARCHAR(120)  NULL,
  estimator       VARCHAR(120)  NULL,
  vin             VARCHAR(24)   NULL,
  customer_name   VARCHAR(160)  NULL,
  customer_phone  VARCHAR(32)   NULL,
  customer_phone2 VARCHAR(32)   NULL,
  customer_email  VARCHAR(190)  NULL COMMENT 'CCC 2.01 has no email field; later writers do',
  customer_addr   VARCHAR(190)  NULL,
  customer_city   VARCHAR(96)   NULL,
  customer_state  VARCHAR(8)    NULL,
  customer_zip    VARCHAR(16)   NULL,
  adjuster_phone  VARCHAR(32)   NULL,
  adjuster_email  VARCHAR(190)  NULL,
  vehicle_text    VARCHAR(160)  NULL,
  vehicle_color   VARCHAR(48)   NULL,
  plate           VARCHAR(16)   NULL,
  plate_state     VARCHAR(8)    NULL,
  mileage         INT           NULL,
  supplement_seq  INT           NULL,
  total_cents     BIGINT        NULL,
  line_count      INT           NULL,
  matched_ro_id   BIGINT UNSIGNED NULL,
  match_confidence ENUM('exact','likely','none') NOT NULL DEFAULT 'none',
  state           ENUM('pending','accepted','rejected','failed','superseded') NOT NULL DEFAULT 'pending',
  parse_error     VARCHAR(500)  NULL,
  storage_key     VARCHAR(255)  NULL COMMENT 'folder holding the raw file set on disk',
  received_at     DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  decided_at      DATETIME      NULL,
  decided_by      BIGINT UNSIGNED NULL,
  KEY ix_ems_state (state, received_at),
  KEY ix_ems_ro (matched_ro_id),
  CONSTRAINT fk_ems_ro FOREIGN KEY (matched_ro_id) REFERENCES repair_orders(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE ems_import_lines (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  import_id       BIGINT UNSIGNED NOT NULL,
  line_no         INT           NULL,
  operation       VARCHAR(32)   NULL,
  description     VARCHAR(255)  NULL,
  part_number     VARCHAR(64)   NULL,
  part_type       VARCHAR(24)   NULL,
  qty             INT           NULL,
  price_cents     BIGINT        NULL,
  labor_hours     DECIMAL(7,2)  NULL,
  labor_type      VARCHAR(24)   NULL,
  is_new          TINYINT(1)    NOT NULL DEFAULT 1 COMMENT 'new since the last accepted import',
  KEY ix_emsline_import (import_id),
  CONSTRAINT fk_emsline_import FOREIGN KEY (import_id) REFERENCES ems_imports(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- What an accepted import overwrote, field by field.
CREATE TABLE ems_import_changes (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  import_id   BIGINT UNSIGNED NOT NULL,
  ro_id       BIGINT UNSIGNED NULL,
  target      VARCHAR(32)  NOT NULL COMMENT 'ro | client | vehicle',
  field       VARCHAR(48)  NOT NULL,
  label       VARCHAR(96)  NOT NULL,
  old_value   VARCHAR(255) NULL,
  new_value   VARCHAR(255) NULL,
  created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_emschg_import (import_id),
  KEY ix_emschg_ro (ro_id),
  CONSTRAINT fk_emschg_import FOREIGN KEY (import_id) REFERENCES ems_imports(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ===========================================================================
-- Shop-level audit
-- ===========================================================================
-- Append only. Nothing updates or deletes a row here, and no endpoint can.
CREATE TABLE audit_log (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id         BIGINT UNSIGNED NULL,
  user_name       VARCHAR(120)  NULL,
  actor_role      VARCHAR(64)   NULL COMMENT 'primary role label at the time',
  entity          VARCHAR(32)   NOT NULL,
  entity_id       BIGINT UNSIGNED NULL,
  ro_id           BIGINT UNSIGNED NULL COMMENT 'the file this touched, when there is one',
  action          VARCHAR(48)   NOT NULL,
  area            VARCHAR(32)   NULL COMMENT 'what the reader filters on',
  label           VARCHAR(190)  NULL COMMENT 'one line, already written for a human',
  changes         JSON          NULL COMMENT '[{field, from, to}]',
  note            VARCHAR(500)  NULL COMMENT 'what the person wrote with it, if anything',
  detail          JSON          NULL,
  is_sensitive    TINYINT(1)    NOT NULL DEFAULT 0 COMMENT 'money, deletes, permissions',
  source          VARCHAR(24)   NOT NULL DEFAULT 'web' COMMENT 'web, mobile, ems, system',
  client          VARCHAR(190)  NULL,
  created_at      DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_audit_entity (entity, entity_id, created_at),
  KEY ix_audit_when (created_at),
  KEY ix_audit_actor (user_id, created_at),
  KEY ix_audit_ro (ro_id, created_at),
  KEY ix_audit_sensitive (is_sensitive, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ===========================================================================
-- Roles the shop owns
-- ===========================================================================
CREATE TABLE roles (
  role_key      VARCHAR(32)   NOT NULL PRIMARY KEY,
  label         VARCHAR(64)   NOT NULL,
  rank_order    INT           NOT NULL DEFAULT 100 COMMENT 'lower ranks higher; picks the primary role',
  locked        ENUM('none','owner','tech') NOT NULL DEFAULT 'none',
  own_only      TINYINT(1)    NOT NULL DEFAULT 0 COMMENT 'only sees work assigned to them',
  is_custom     TINYINT(1)    NOT NULL DEFAULT 0,
  note          VARCHAR(255)  NULL,
  created_at    DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_roles_rank (rank_order)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE role_caps (
  role_key      VARCHAR(32)   NOT NULL,
  cap_key       VARCHAR(32)   NOT NULL,
  can_see       TINYINT(1)    NOT NULL DEFAULT 0,
  can_change    TINYINT(1)    NOT NULL DEFAULT 0,
  PRIMARY KEY (role_key, cap_key),
  CONSTRAINT fk_role_caps_role FOREIGN KEY (role_key) REFERENCES roles(role_key) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO roles (role_key, label, rank_order, locked, own_only, is_custom, note) VALUES
  ('owner','Owner',10,'owner',0,0,'Holds everything and cannot be reduced.'),
  ('accounting','Accounting',20,'none',0,0,NULL),
  ('estimator','Estimator',30,'none',0,0,NULL),
  ('production_manager','Production manager',40,'none',0,0,NULL),
  ('parts_manager','Parts manager',50,'none',0,0,NULL),
  ('front_office','Front office',60,'none',0,0,NULL),
  ('salesperson','Salesperson',70,'none',1,0,'Sees their own leads and their own files.'),
  ('transporter','Transporter',75,'none',0,0,'Moves vehicles. Sees the board, the schedule and leads — the vehicle, the customer and who checked it in. No money and no hours.'),
  ('technician','Technician',80,'tech',1,0,'Locked because the lane rules hang off trades.');

INSERT INTO role_caps (role_key, cap_key, can_see, can_change) VALUES
  ('owner','ro_totals',1,1),('owner','parts_money',1,1),('owner','labour_money',1,1),
  ('owner','commission',1,1),('owner','sees_all',1,1),('owner','edit_ro',1,1),
  ('owner','any_status',1,1),('owner','total_loss',1,1),('owner','void_ro',1,1),
  ('owner','close_ro',1,1),('owner','unclose',1,1),('owner','leads',1,1),
  ('owner','del_lead',1,1),('owner','win_lead',1,0),('owner','paperwork',1,1),('owner','del_doc',1,1),
  ('owner','imports',1,1),('owner','assign',1,1),('owner','parts',1,1),
  ('owner','sublet',1,1),('owner','reports',1,1),('owner','money_reports',1,1),
  ('owner','pay_plans',1,1),('owner','admin',1,1),('owner','perms',1,1),
  ('accounting','ro_totals',1,1),('accounting','parts_money',1,0),('accounting','labour_money',1,0),
  ('accounting','commission',1,1),('accounting','sees_all',1,0),('accounting','close_ro',1,1),
  ('accounting','unclose',1,1),('accounting','leads',1,0),('accounting','paperwork',1,1),
  ('accounting','reports',1,1),('accounting','money_reports',1,0),('accounting','pay_plans',1,1),
  ('estimator','ro_totals',1,1),('estimator','parts_money',1,1),('estimator','labour_money',1,1),
  ('estimator','commission',1,0),('estimator','sees_all',1,0),('estimator','edit_ro',1,1),
  ('estimator','any_status',1,1),('estimator','total_loss',1,1),('estimator','close_ro',1,0),
  ('estimator','leads',1,1),('estimator','del_lead',1,1),('estimator','paperwork',1,1),
  ('estimator','del_doc',1,1),('estimator','imports',1,1),('estimator','assign',1,1),
  ('estimator','parts',1,1),('estimator','sublet',1,1),('estimator','reports',1,0),
  ('estimator','money_reports',1,0),
  ('production_manager','labour_money',1,0),('production_manager','sees_all',1,0),
  ('production_manager','edit_ro',1,1),('production_manager','any_status',1,1),
  ('production_manager','total_loss',1,0),('production_manager','paperwork',1,1),
  ('production_manager','imports',1,1),('production_manager','assign',1,1),
  ('production_manager','parts',1,1),('production_manager','sublet',1,1),
  ('production_manager','reports',1,0),
  ('parts_manager','parts_money',1,1),('parts_manager','sees_all',1,0),
  ('parts_manager','paperwork',1,0),('parts_manager','parts',1,1),('parts_manager','sublet',1,1),
  ('front_office','ro_totals',1,0),('front_office','sees_all',1,0),('front_office','edit_ro',1,1),
  ('front_office','any_status',1,1),('front_office','close_ro',1,1),('front_office','leads',1,1),
  ('front_office','del_lead',1,0),('front_office','paperwork',1,1),
  ('salesperson','sees_all',1,0),('salesperson','leads',1,1),('salesperson','paperwork',1,0),
  ('technician','sees_all',1,0),('technician','labour_money',1,0),
  -- Customer address, city, zip, phone and email. Its own tick: a production
  -- manager sees every car and has no reason to know where its owner lives.
  ('owner','cust_contact',1,1),('front_office','cust_contact',1,1),
  ('accounting','cust_contact',1,0),
  -- Transporter: the board, the schedule, leads read-only, and the customer
  -- details. No money and no hours — absence is how that is expressed.
  ('transporter','sees_all',1,0),('transporter','leads',1,0),
  ('transporter','cust_contact',1,0);

-- ===========================================================================
-- Pay: the stamps, the plans, the ledger
-- ===========================================================================
CREATE TABLE ro_triggers (
  ro_id          BIGINT UNSIGNED NOT NULL,
  trigger_key    ENUM('arrived','approval','car_gone','file_closed') NOT NULL,
  fired_at       DATETIME      NOT NULL COMMENT 'when the event happened, not when the row was written',
  fired_by       BIGINT UNSIGNED NULL,
  fired_by_name  VARCHAR(120)  NULL,
  source         ENUM('auto','manual') NOT NULL DEFAULT 'auto',
  corrected_at   DATETIME      NULL,
  note           VARCHAR(255)  NULL,
  PRIMARY KEY (ro_id, trigger_key),
  KEY ix_trig_fired (trigger_key, fired_at),
  CONSTRAINT fk_trig_ro FOREIGN KEY (ro_id) REFERENCES repair_orders(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE pay_plans (
  user_id           BIGINT UNSIGNED NOT NULL PRIMARY KEY COMMENT 'master users.id',
  mode              ENUM('net','flat') NOT NULL DEFAULT 'net',
  rate_pct          DECIMAL(6,3)  NOT NULL DEFAULT 0,
  pay_when          ENUM('approval','car_gone','file_closed') NOT NULL DEFAULT 'file_closed',
  drop_on           TINYINT(1)    NOT NULL DEFAULT 0,
  drop_fee_cents    BIGINT        NOT NULL DEFAULT 0 COMMENT 'paid out when the car arrives',
  drop_recover      TINYINT(1)    NOT NULL DEFAULT 1,
  tl_amount_cents   BIGINT        NOT NULL DEFAULT 0 COMMENT 'what a total loss pays instead of a commission',
  tl_pay_drop       TINYINT(1)    NOT NULL DEFAULT 0,
  active            TINYINT(1)    NOT NULL DEFAULT 1,
  updated_at        DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  updated_by        BIGINT UNSIGNED NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE pay_plan_deductions (
  user_id       BIGINT UNSIGNED NOT NULL,
  deduct_key    VARCHAR(24)   NOT NULL,
  PRIMARY KEY (user_id, deduct_key),
  CONSTRAINT fk_ppd_plan FOREIGN KEY (user_id) REFERENCES pay_plans(user_id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- A paid line is never rewritten; what changes after payment lands as an
-- 'adjustment' against the next period.
CREATE TABLE sales_overrides (
  user_id     BIGINT UNSIGNED NOT NULL PRIMARY KEY COMMENT 'the manager, master users.id',
  active      TINYINT(1)    NOT NULL DEFAULT 1,
  rate_pct    DECIMAL(6,3)  NOT NULL DEFAULT 0,
  cost_keys   VARCHAR(255)  NOT NULL DEFAULT '' COMMENT 'costs taken out before the percentage, comma separated',
  updated_at  DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  updated_by  BIGINT UNSIGNED NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE sales_override_people (
  sales_user_id    BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  manager_user_id  BIGINT UNSIGNED NOT NULL,
  KEY ix_sop_manager (manager_user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE commission_lines (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  ro_id           BIGINT UNSIGNED NOT NULL,
  user_id         BIGINT UNSIGNED NOT NULL COMMENT 'the salesperson',
  kind            ENUM('drop','commission','total_loss','recovery','adjustment','override') NOT NULL,
  amount_cents    BIGINT        NOT NULL COMMENT 'signed',
  basis_cents     BIGINT        NOT NULL DEFAULT 0,
  rate_pct        DECIMAL(6,3)  NOT NULL DEFAULT 0,
  trigger_key     ENUM('arrived','approval','car_gone','file_closed') NULL,
  earned_at       DATETIME      NOT NULL,
  period_end      DATE          NOT NULL,
  run_id          BIGINT UNSIGNED NULL,
  paid_at         DATETIME      NULL,
  paid_cents      BIGINT        NULL,
  supersedes_id   BIGINT UNSIGNED NULL,
  note            VARCHAR(255)  NULL,
  manual          TINYINT(1)    NOT NULL DEFAULT 0 COMMENT 'written by a person, never touched by reconcile',
  source_user_id  BIGINT UNSIGNED NULL COMMENT 'override only: whose sale it was',
  cost_keys       VARCHAR(255)  NULL COMMENT 'commission and override: costs taken out, as set when it was written',
  terms_rate_pct  DECIMAL(6,3)  NULL COMMENT 'later changes use this rate when it is not rate_pct',
  shop_fee_pct    DECIMAL(6,3)  NULL COMMENT 'commission and override: the shop fee it was worked out on',
  created_at      DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at      DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY ix_cl_person (user_id, period_end),
  KEY ix_cl_ro (ro_id, kind),
  KEY ix_cl_unpaid (paid_at, period_end),
  CONSTRAINT fk_cl_ro FOREIGN KEY (ro_id) REFERENCES repair_orders(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- A promise added after the commission was paid (tenant 040).
CREATE TABLE commission_reviews (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  ro_id           BIGINT UNSIGNED NOT NULL,
  user_id         BIGINT UNSIGNED NOT NULL COMMENT 'the salesperson who was paid',
  paid_line_id    BIGINT UNSIGNED NOT NULL COMMENT 'the paid commission line it is about',
  from_cents      BIGINT        NOT NULL,
  to_cents        BIGINT        NOT NULL,
  delta_cents     BIGINT        NOT NULL COMMENT 'to - from. Kept out of the formula for good',
  rate_pct        DECIMAL(6,3)  NOT NULL DEFAULT 0,
  raised_by       BIGINT UNSIGNED NULL,
  raised_by_name  VARCHAR(120)  NULL,
  raised_at       DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  decision        ENUM('adjust','none') NULL,
  adjust_cents    BIGINT        NULL COMMENT 'signed; what went on sales pay',
  line_id         BIGINT UNSIGNED NULL COMMENT 'the manual adjustment it wrote',
  decided_by      BIGINT UNSIGNED NULL,
  decided_by_name VARCHAR(120)  NULL,
  decided_at      DATETIME      NULL,
  note            VARCHAR(255)  NULL,
  KEY ix_crev_ro (ro_id, decided_at),
  CONSTRAINT fk_crev_ro FOREIGN KEY (ro_id) REFERENCES repair_orders(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Texts to the shop's own people (tenant 041).
CREATE TABLE staff_sms (
  user_id     BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  phone       VARCHAR(10)   NULL COMMENT 'ten digits',
  approval    TINYINT(1)    NULL,
  updated_by  BIGINT UNSIGNED NULL,
  updated_at  DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Referrers and referral payouts (tenant 043).
CREATE TABLE referrers (
  id               BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  kind             ENUM('agent','adjuster','dealer','past_customer') NOT NULL,
  name             VARCHAR(160)  NOT NULL COMMENT 'the person, or the dealership',
  company          VARCHAR(160)  NULL COMMENT 'agency / carrier / dealership group',
  phone            VARCHAR(10)   NULL COMMENT 'ten digits',
  email            VARCHAR(190)  NULL,
  address          VARCHAR(190)  NULL,
  city             VARCHAR(90)   NULL,
  addr_state       VARCHAR(32)   NULL,
  zip              VARCHAR(16)   NULL,
  client_id        BIGINT UNSIGNED NULL COMMENT 'set when the referrer is an existing client',
  default_fee_cents BIGINT       NULL,
  payee_default    VARCHAR(160)  NULL COMMENT 'dealer: who the fee usually goes to (GM, service director...)',
  w9_on_file       TINYINT(1)    NOT NULL DEFAULT 0,
  note             VARCHAR(255)  NULL,
  active           TINYINT(1)    NOT NULL DEFAULT 1,
  created_by       BIGINT UNSIGNED NULL,
  created_at       DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at       DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY ix_ref_phone (phone),
  KEY ix_ref_email (email),
  KEY ix_ref_client (client_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE referral_payouts (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  lead_id       BIGINT UNSIGNED NOT NULL,
  referrer_id   BIGINT UNSIGNED NOT NULL,
  ro_id         BIGINT UNSIGNED NULL,
  amount_cents  BIGINT        NOT NULL,
  payee         VARCHAR(160)  NOT NULL,
  earned_at     DATETIME      NULL,
  pay_date      DATE          NULL,
  method        VARCHAR(40)   NULL COMMENT 'check, cash, ...',
  reference     VARCHAR(60)   NULL COMMENT 'check number',
  note          VARCHAR(255)  NULL,
  paid_at       DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  paid_by       BIGINT UNSIGNED NULL,
  paid_by_name  VARCHAR(120)  NULL,
  UNIQUE KEY uq_payout_lead (lead_id),
  KEY ix_payout_referrer (referrer_id, paid_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Lead routing, ladder, groups, teams, callbacks (tenant 045).
CREATE TABLE notify_groups (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name        VARCHAR(80)   NOT NULL,
  system_key  VARCHAR(32)   NULL COMMENT 'sales_managers: follows the capability, not edited by hand',
  created_at  DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_ngroup_sys (system_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE notify_group_members (
  group_id    BIGINT UNSIGNED NOT NULL,
  user_id     BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (group_id, user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE lead_lanes (
  lane_key        VARCHAR(16)   NOT NULL PRIMARY KEY,
  route_mode      ENUM('managers_rr','group_rr','person','writer') NOT NULL DEFAULT 'managers_rr',
  route_group_id  BIGINT UNSIGNED NULL,
  route_user_id   BIGINT UNSIGNED NULL,
  rr_last_user_id BIGINT UNSIGNED NULL,
  step1_hours     INT           NOT NULL DEFAULT 24 COMMENT 'step 1 is always the lead owner',
  step2_hours     INT           NOT NULL DEFAULT 48,
  step2_group_id  BIGINT UNSIGNED NULL COMMENT 'NULL = sales managers',
  step3_hours     INT           NOT NULL DEFAULT 72 COMMENT 'step 3 tells the owner',
  step1_min       INT           NULL,
  step2_min       INT           NULL,
  step3_min       INT           NULL,
  rr_users        VARCHAR(400)  NULL COMMENT 'comma list of user ids; NULL = all sales managers',
  chase_quote_days INT          NOT NULL DEFAULT 3,
  statuses_off    VARCHAR(400)  NULL COMMENT 'comma list of lane statuses switched off',
  updated_at      DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE teams (
  id               BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name             VARCHAR(80)   NOT NULL,
  manager_user_id  BIGINT UNSIGNED NULL,
  created_at       DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE team_members (
  user_id   BIGINT UNSIGNED NOT NULL PRIMARY KEY COMMENT 'a person is in one team',
  team_id   BIGINT UNSIGNED NOT NULL,
  KEY ix_tm_team (team_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE lead_callbacks (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  lead_id     BIGINT UNSIGNED NOT NULL,
  user_id     BIGINT UNSIGNED NULL COMMENT 'whose task',
  due_at      DATETIME      NOT NULL,
  note        VARCHAR(255)  NULL,
  done_at     DATETIME      NULL,
  created_by  BIGINT UNSIGNED NULL,
  created_at  DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_cb_open (done_at, due_at),
  KEY ix_cb_lead (lead_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE commission_runs (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  period_end    DATE          NOT NULL,
  run_at        DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  run_by        BIGINT UNSIGNED NULL,
  run_by_name   VARCHAR(120)  NULL,
  paid_at       DATETIME      NULL,
  total_cents   BIGINT        NOT NULL DEFAULT 0,
  people        INT           NOT NULL DEFAULT 0,
  note          VARCHAR(255)  NULL,
  KEY ix_run_period (period_end)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO shop_settings (setting_key, setting_value) VALUES
  ('pay_period_end', 'tuesday'),
  ('sales_tax_rate', '8.25')
ON DUPLICATE KEY UPDATE setting_value = setting_value;

-- ===========================================================================
-- The close-out sheet
-- ===========================================================================
CREATE TABLE ro_labour (
  ro_id         BIGINT UNSIGNED NOT NULL,
  position_key  VARCHAR(24)   NOT NULL COMMENT 'pdr, body, paint, ri, detail',
  basis         ENUM('hours','flat','ems','pct') NOT NULL,
  hours         DECIMAL(12,2) NOT NULL DEFAULT 0 COMMENT 'a flat figure is kept here in cents',
  rate_cents    BIGINT        NOT NULL DEFAULT 0 COMMENT 'the rate used, so history survives a rate change',
  rate_pct      DECIMAL(6,3)  NOT NULL DEFAULT 0,
  pct_after_costs TINYINT(1)  NOT NULL DEFAULT 0 COMMENT 'PDR: a share of what is left, not of the approval',
  pct_base      ENUM('approval','after_parts') NOT NULL DEFAULT 'approval'
                COMMENT 'what a percentage runs off; tech plans use after_parts',
  cost_cents    BIGINT        NOT NULL DEFAULT 0,
  user_id       BIGINT UNSIGNED NULL COMMENT 'who it is owed to',
  display_name  VARCHAR(120)  NULL,
  entered_by    BIGINT UNSIGNED NULL,
  entered_at    DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  flagged_at    DATETIME      NULL COMMENT 'set when the trade is flagged, cleared when unflagged',
  flagged_by    BIGINT UNSIGNED NULL,
  flagged_by_name VARCHAR(120) NULL,
  partial       TINYINT(1)    NOT NULL DEFAULT 0 COMMENT 'flagged in part; the rest pays when flagged',
  PRIMARY KEY (ro_id, position_key),
  KEY ix_labour_flagged (ro_id, flagged_at),
  KEY ix_labour_user (user_id),
  CONSTRAINT fk_labour_ro FOREIGN KEY (ro_id) REFERENCES repair_orders(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Every change to a flagged figure, dated to its flag. Payroll adds these up by
-- week, so a partial flag and its remainder pay on their own weeks, and a
-- re-save never moves money that was already flagged (migration 035).
CREATE TABLE ro_flag_entries (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  ro_id         BIGINT UNSIGNED NOT NULL,
  position_key  VARCHAR(24)   NOT NULL,
  user_id       BIGINT UNSIGNED NULL,
  display_name  VARCHAR(120)  NULL,
  basis         ENUM('hours','flat','ems','pct') NOT NULL,
  hours         DECIMAL(7,2)  NOT NULL DEFAULT 0 COMMENT 'the change, not the total',
  rate_cents    BIGINT        NOT NULL DEFAULT 0,
  cost_cents    BIGINT        NOT NULL DEFAULT 0 COMMENT 'the change, not the total',
  partial       TINYINT(1)    NOT NULL DEFAULT 0,
  flag_at       DATETIME      NOT NULL COMMENT 'the date the person gave',
  counts_at     DATETIME      NOT NULL COMMENT 'what payroll windows on',
  source        VARCHAR(16)   NOT NULL DEFAULT 'flag' COMMENT 'flag, close, backfill, backfill_paid',
  paid_elsewhere TINYINT(1)   NOT NULL DEFAULT 0 COMMENT 'paid by another location before the file came here; payroll here never pays it',
  backfill_key  VARCHAR(80)   NULL,
  entered_by    BIGINT UNSIGNED NULL,
  entered_by_name VARCHAR(120) NULL,
  created_at    DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_flag_backfill (backfill_key),
  KEY ix_flag_counts (counts_at),
  KEY ix_flag_ro (ro_id, position_key, user_id),
  CONSTRAINT fk_flag_ro FOREIGN KEY (ro_id) REFERENCES repair_orders(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Kept rather than recomputed, so a rate change next month does not rewrite what
-- last month made.
CREATE TABLE ro_profit (
  ro_id             BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  approval_cents    BIGINT NOT NULL DEFAULT 0,
  deductible_given_cents BIGINT NOT NULL DEFAULT 0,
  promises_cents    BIGINT NOT NULL DEFAULT 0,
  rental_cents      BIGINT NOT NULL DEFAULT 0 COMMENT 'what the shop carried, so nil on a covered rental',
  parts_cents       BIGINT NOT NULL DEFAULT 0,
  labour_cents      BIGINT NOT NULL DEFAULT 0,
  materials_cents   BIGINT NOT NULL DEFAULT 0,
  sublet_cents      BIGINT NOT NULL DEFAULT 0,
  sales_pay_cents   BIGINT NOT NULL DEFAULT 0,
  profit_cents      BIGINT NOT NULL DEFAULT 0,
  profit_pct        DECIMAL(6,2) NOT NULL DEFAULT 0 COMMENT 'of the approval amount',
  settled_at        DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  settled_by        BIGINT UNSIGNED NULL,
  CONSTRAINT fk_profit_ro FOREIGN KEY (ro_id) REFERENCES repair_orders(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ===========================================================================
-- Payroll — the non-sales week
-- ===========================================================================
--
-- A run is a period that has been settled. Re-running before it is paid is
-- free; once paid, the sheets in it are what was paid and a later correction
-- lands on the next period rather than rewriting this one.
CREATE TABLE payroll_runs (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  period_end    DATE          NOT NULL,
  cutoff_at     DATETIME      NOT NULL COMMENT 'the exact moment the period closed',
  run_at        DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  run_by        BIGINT UNSIGNED NULL,
  run_by_name   VARCHAR(120)  NULL,
  paid_at       DATETIME      NULL,
  total_cents   BIGINT        NOT NULL DEFAULT 0,
  people        INT           NOT NULL DEFAULT 0,
  UNIQUE KEY uq_payroll_period (period_end),
  KEY ix_payroll_paid (paid_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE payroll_run_people (
  run_id        BIGINT UNSIGNED NOT NULL,
  user_id       BIGINT UNSIGNED NOT NULL,
  display_name  VARCHAR(120)  NULL,
  pay_mode      ENUM('per_car','salary') NOT NULL,
  salary_cents  BIGINT        NOT NULL DEFAULT 0,
  cars          INT           NOT NULL DEFAULT 0,
  hours         DECIMAL(8,2)  NOT NULL DEFAULT 0,
  total_cents   BIGINT        NOT NULL DEFAULT 0,
  PRIMARY KEY (run_id, user_id),
  CONSTRAINT fk_prp_run FOREIGN KEY (run_id) REFERENCES payroll_runs(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE payroll_run_cars (
  run_id        BIGINT UNSIGNED NOT NULL,
  user_id       BIGINT UNSIGNED NOT NULL,
  ro_id         BIGINT UNSIGNED NOT NULL,
  position_key  VARCHAR(24)   NOT NULL,
  basis         ENUM('hours','flat','ems','pct') NOT NULL,
  hours         DECIMAL(7,2)  NOT NULL DEFAULT 0,
  rate_cents    BIGINT        NOT NULL DEFAULT 0,
  cost_cents    BIGINT        NOT NULL DEFAULT 0,
  PRIMARY KEY (run_id, user_id, ro_id, position_key),
  KEY ix_prc_ro (ro_id),
  CONSTRAINT fk_prc_run FOREIGN KEY (run_id) REFERENCES payroll_runs(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- The sales screen's own rules (migration 023). Settings, not constants, so a
-- shop that does not work this way can turn them off. `sales_onboard_clock` is
-- 'actual' — real elapsed hours, not shop hours: a Friday evening sale needs
-- the onboarding call on Saturday.
INSERT INTO shop_settings (setting_key, setting_value) VALUES
  ('sales_require_address',   '1'),
  ('sales_require_drop',      '1'),
  ('sales_onboard_red_hours', '12'),
  ('sales_onboard_clock',     'actual')
ON DUPLICATE KEY UPDATE setting_value = setting_value;

INSERT INTO shop_settings (setting_key, setting_value) VALUES
  ('materials_rate_cents', '4200'),
  ('thin_profit_pct', '25'),
  -- The non-sales week: the day it closes, and the time on that day after which
  -- a file waits for the next one.
  ('payroll_close_day', 'wednesday'),
  ('payroll_cutoff', '16:00')
ON DUPLICATE KEY UPDATE setting_value = setting_value;

-- ===========================================================================
-- Money in, and what the floor is owed
-- ===========================================================================
--
-- A payment is a row against a file: paid is the balance reaching zero, not a
-- flag anyone sets. `ref_key` enforces the one rule that matters — the same
-- check or draft number may pay many files but not the same file twice.
CREATE TABLE ro_payments (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  ro_id           BIGINT UNSIGNED NOT NULL,
  invoice_id      BIGINT UNSIGNED NULL COMMENT 'the invoicing port fills this',
  amount_cents    BIGINT        NOT NULL,
  method          ENUM('check','cash','card','draft','writeoff') NOT NULL,
  payer           ENUM('customer','insurer') NOT NULL DEFAULT 'customer',
  reference       VARCHAR(64)   NULL COMMENT 'check or draft number; required for those two',
  note            VARCHAR(255)  NULL,
  received_at     DATE          NOT NULL,
  recorded_by     BIGINT UNSIGNED NULL,
  recorded_by_name VARCHAR(120) NULL,
  created_at      DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  voided_at       DATETIME      NULL,
  voided_by       BIGINT UNSIGNED NULL,
  void_reason     VARCHAR(190)  NULL,
  ref_key VARCHAR(80)
    AS (IF(reference IS NULL OR reference = '' OR voided_at IS NOT NULL,
           NULL, CONCAT(method, ':', reference))) STORED,
  UNIQUE KEY uq_pay_ref (ro_id, ref_key),
  KEY ix_pay_ro (ro_id, received_at),
  KEY ix_pay_when (received_at),
  CONSTRAINT fk_pay_ro FOREIGN KEY (ro_id) REFERENCES repair_orders(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- What a person is paid, per job type. A percentage carries two figures because
-- the shop pays two: one when the file has paint on it, one when it is body
-- only. Percentages run off the approval after parts come out at cost.
CREATE TABLE staff_pay_plans (
  user_id         BIGINT UNSIGNED NOT NULL,
  job_type        ENUM('wholesale','insurance','cash') NOT NULL,
  basis           ENUM('pct','hours','flat') NOT NULL DEFAULT 'hours',
  pct_paint       DECIMAL(6,3)  NOT NULL DEFAULT 0,
  pct_nopaint     DECIMAL(6,3)  NOT NULL DEFAULT 0,
  rate_cents      BIGINT        NOT NULL DEFAULT 0,
  updated_at      DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  updated_by      BIGINT UNSIGNED NULL,
  PRIMARY KEY (user_id, job_type)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;


-- ---------------------------------------------------------------------------
-- Unsubscribe and STOP (migration 021). One list, two channels, keyed on the
-- destination rather than a customer row so that editing or re-importing a
-- client cannot un-block an address. Per shop by design; hard bounces live in
-- the master database instead.
-- ---------------------------------------------------------------------------
CREATE TABLE suppressions (
  id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  channel      ENUM('email','sms') NOT NULL,
  destination  VARCHAR(190) NOT NULL COMMENT 'email lowercased; sms digits only',
  reason       ENUM('unsubscribe','stop','manual') NOT NULL DEFAULT 'unsubscribe',
  source       ENUM('link','reply','desk') NOT NULL DEFAULT 'link',
  note         VARCHAR(255) NULL,
  created_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_ip   VARCHAR(45) NULL,
  released_at  DATETIME NULL COMMENT 'set by the customer re-subscribing; rows are never deleted',
  released_ip  VARCHAR(45) NULL,
  UNIQUE KEY uq_supp (channel, destination),
  KEY ix_supp_live (channel, destination, released_at),
  KEY ix_supp_when (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE suppression_hits (
  id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  channel      ENUM('email','sms') NOT NULL,
  destination  VARCHAR(190) NOT NULL,
  context      VARCHAR(120) NULL,
  created_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_supp_hit (destination, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;


-- ---------------------------------------------------------------------------
-- Shop hours (migration 024). One row per weekday, 0 = Sunday. The scheduler
-- reads these, and so does the sales onboarding clock when a shop sets it to
-- shop hours. `closed_days` in shop_settings is kept in step by the settings
-- screen for the drop-capacity view, but this table is the truth.
-- ---------------------------------------------------------------------------
CREATE TABLE shop_hours (
  dow         TINYINT UNSIGNED NOT NULL COMMENT '0 = Sunday … 6 = Saturday',
  open_time   TIME    NOT NULL DEFAULT '08:00:00',
  close_time  TIME    NOT NULL DEFAULT '17:00:00',
  closed      TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'a closed day keeps its times',
  PRIMARY KEY (dow)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO shop_hours (dow, open_time, close_time, closed) VALUES
  (0, '08:00:00', '17:00:00', 1),
  (1, '08:00:00', '17:00:00', 0),
  (2, '08:00:00', '17:00:00', 0),
  (3, '08:00:00', '17:00:00', 0),
  (4, '08:00:00', '17:00:00', 0),
  (5, '08:00:00', '17:00:00', 0),
  (6, '08:00:00', '12:00:00', 1);


-- ---------------------------------------------------------------------------
-- Closures (migration 025). `shop_hours` is the ordinary week; this is the
-- exception list, because a shop's real calendar is a weekly pattern plus a
-- handful of dates that do not follow it. `kind = 'hours'` is a half day.
-- `source` keeps the holidays a shop ticked separate from the dates somebody
-- typed, so re-ticking Thanksgiving next year cannot wipe a funeral in March.
-- ---------------------------------------------------------------------------
CREATE TABLE shop_closures (
  on_date      DATE         NOT NULL,
  kind         ENUM('closed','hours') NOT NULL DEFAULT 'closed',
  open_time    TIME         NULL COMMENT 'kind = hours only',
  close_time   TIME         NULL COMMENT 'kind = hours only',
  label        VARCHAR(80)  NOT NULL,
  source       ENUM('holiday','manual') NOT NULL DEFAULT 'manual',
  holiday_key  VARCHAR(40)  NULL COMMENT 'stable across years, e.g. christmas_eve',
  created_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (on_date),
  KEY ix_closure_year (on_date, kind)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Which holidays this shop observes at all, remembered by key so next year's
-- dates are offered already ticked. Nothing is seeded: a shop that works
-- Thanksgiving should not have to un-tick it.
CREATE TABLE shop_holiday_prefs (
  holiday_key  VARCHAR(40)  NOT NULL,
  observed     TINYINT(1)   NOT NULL DEFAULT 1,
  kind         ENUM('closed','hours') NOT NULL DEFAULT 'closed',
  open_time    TIME         NULL,
  close_time   TIME         NULL,
  PRIMARY KEY (holiday_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;


-- ---------------------------------------------------------------------------
-- Mentions (migration 026). One row per tagged person per note, NOT per file:
-- two people tagged is two rows, each clearing when that person writes, so
-- "Ray answered, Denise has not" is expressible. Clearing means the tagged
-- person LEFT A NOTE on the file — opening it is not an answer.
-- ---------------------------------------------------------------------------
CREATE TABLE ro_mentions (
  id             BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  ro_id          BIGINT UNSIGNED NOT NULL,
  note_id        BIGINT UNSIGNED NOT NULL COMMENT 'the note that did the tagging',
  user_id        BIGINT UNSIGNED NOT NULL COMMENT 'who was tagged',
  by_user_id     BIGINT UNSIGNED NULL,
  by_user_name   VARCHAR(120)  NULL,
  created_at     DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  cleared_at     DATETIME      NULL,
  cleared_note_id BIGINT UNSIGNED NULL COMMENT 'which note answered it',
  reminded_at    DATETIME      NULL COMMENT 'the 24-hour nudge, sent once',
  KEY ix_mention_open (ro_id, cleared_at),
  KEY ix_mention_person (user_id, cleared_at),
  KEY ix_mention_due (cleared_at, reminded_at, created_at),
  CONSTRAINT fk_mention_ro FOREIGN KEY (ro_id) REFERENCES repair_orders(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO shop_settings (setting_key, setting_value) VALUES
  ('lead_chase_hours', '72'),
  ('mention_remind_hours', '24'),
  ('mention_overdue_hours', '48')
ON DUPLICATE KEY UPDATE setting_value = setting_value;

-- ===========================================================================
-- Web funnels (migration 031)
-- ===========================================================================
--
-- A form the shop pastes into its OWN website, feeding Leads and the
-- scheduler. Three things it is not, each considered and rejected:
--
--   * Not a page we host. It renders inline into the shop's div and inherits
--     their fonts and colours, so nothing in it may assume a width.
--   * Not a Zapier client. Zapier bills per task; this is the shop's own site.
--   * Not a second availability engine. A public booking passes the same
--     `scheduleGuards` a desk booking does. What this adds is a NARROWER
--     public window on top of the shop's real hours, never a wider one.
--
-- The public key that identifies a shop lives in the MASTER database
-- (master/008), because the snippet posts a key and nothing else — there is no
-- tenant database to look in until it resolves.

CREATE TABLE funnel_settings (
  id             TINYINT UNSIGNED NOT NULL PRIMARY KEY DEFAULT 1,
  enabled        TINYINT(1)   NOT NULL DEFAULT 0,
  offer_estimate TINYINT(1)   NOT NULL DEFAULT 1 COMMENT 'booked outright',
  offer_drop     TINYINT(1)   NOT NULL DEFAULT 1 COMMENT 'requested, and held',
  hold_hours     SMALLINT     NOT NULL DEFAULT 24,
  notice_hours   SMALLINT     NOT NULL DEFAULT 2
    COMMENT 'public and desk share the day limit, so without this a stranger takes the last slot at 8:55 for a 9:00',
  accent         CHAR(7)      NOT NULL DEFAULT '#2b2622',
  accent_ink     CHAR(7)      NOT NULL DEFAULT '#ffffff',
  contrast_ack_at   DATETIME  NULL COMMENT 'warned the pair fails AA and used it anyway',
  contrast_ack_by   BIGINT UNSIGNED NULL,
  contrast_ack_note VARCHAR(190) NULL,
  intro          VARCHAR(400) NULL,
  reply_to       VARCHAR(190) NULL,
  updated_at     DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO funnel_settings (id) VALUES (1) ON DUPLICATE KEY UPDATE id = id;

-- The allowlist, and the whole security model for a public key: the key says
-- which shop, the Origin says whether this page may speak for it. Bare host,
-- lowercase. `www.` is never assumed — guessing which of somebody's
-- subdomains are theirs is not ours to do.
CREATE TABLE funnel_domains (
  host         VARCHAR(190) NOT NULL PRIMARY KEY,
  added_at     DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  added_by     BIGINT UNSIGNED NULL,
  last_seen_at DATETIME     NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- What the PUBLIC may book, per weekday. Narrows shop_hours and can never
-- widen it; a row wider than the shop's own window is clamped at read time,
-- because the hours can change after this was saved. Absent row = follows the
-- shop exactly.
CREATE TABLE funnel_hours (
  dow         TINYINT UNSIGNED NOT NULL PRIMARY KEY COMMENT '0 = Sunday … 6 = Saturday',
  blocked     TINYINT(1)   NOT NULL DEFAULT 0,
  open_time   TIME         NULL,
  close_time  TIME         NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Dated exceptions for the public only — the shop is open, the form is not.
-- Deliberately not `shop_closures`: holidays are regenerated into that table
-- each year and a marketing decision must not be swept up with them.
CREATE TABLE funnel_blocks (
  on_date     DATE         NOT NULL PRIMARY KEY,
  label       VARCHAR(80)  NOT NULL DEFAULT 'No public booking',
  created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_by  BIGINT UNSIGNED NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- The shop builds its own field list. Name, phone and email can never be
-- removed — enforced in the route, because a NOT NULL cannot say "these three
-- rows must exist and stay enabled". A custom question is ALWAYS optional.
CREATE TABLE funnel_fields (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  key_name    VARCHAR(40)  NOT NULL,
  label       VARCHAR(120) NOT NULL,
  kind        ENUM('builtin','text','choice','yesno') NOT NULL DEFAULT 'builtin',
  options     VARCHAR(500) NULL COMMENT 'choice only: newline separated',
  purpose     ENUM('both','estimate','drop') NOT NULL DEFAULT 'both',
  enabled     TINYINT(1)   NOT NULL DEFAULT 1,
  required    TINYINT(1)   NOT NULL DEFAULT 0,
  sort_order  SMALLINT     NOT NULL DEFAULT 0,
  UNIQUE KEY uq_funnel_field (key_name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO funnel_fields (key_name, label, kind, purpose, enabled, required, sort_order) VALUES
  ('name',     'Your name',              'builtin', 'both',  1, 1, 10),
  ('phone',    'Phone',                  'builtin', 'both',  1, 1, 20),
  ('email',    'Email',                  'builtin', 'both',  1, 1, 30),
  ('contact',  'Best way to reach you',  'builtin', 'both',  1, 0, 40),
  ('vehicle',  'Year, make and model',   'builtin', 'both',  1, 0, 50),
  ('carrier',  'Insurance company',      'builtin', 'both',  1, 0, 60),
  ('claim',    'Claim number',           'builtin', 'both',  1, 0, 70),
  ('what',     'What happened',          'builtin', 'both',  1, 0, 80)
ON DUPLICATE KEY UPDATE label = VALUES(label), sort_order = VALUES(sort_order);

-- The queue the desk works. A HELD request owns a real appointment row from
-- the moment it is submitted, which is what makes the hold count against the
-- day's limit — without that, two people hold the same Tuesday morning and a
-- person has to tell one of them no.
CREATE TABLE funnel_requests (
  id             BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  purpose        ENUM('estimate','drop') NOT NULL,
  state          ENUM('booked','held','confirmed','declined','lapsed') NOT NULL,
  starts_at      DATETIME     NOT NULL COMMENT 'shop wall clock, like appointments.starts_at',
  hold_until     DATETIME     NULL,
  appointment_id BIGINT UNSIGNED NULL,
  lead_id        BIGINT UNSIGNED NULL,
  client_id      BIGINT UNSIGNED NULL COMMENT 'matched a past customer, and then no lead is raised',
  ro_id          BIGINT UNSIGNED NULL COMMENT 'their car is already in the bay',
  customer_name  VARCHAR(160) NOT NULL,
  phone          VARCHAR(32)  NULL,
  email          VARCHAR(190) NULL,
  contact_pref   VARCHAR(40)  NULL,
  vehicle_text   VARCHAR(160) NULL,
  carrier        VARCHAR(120) NULL,
  claim_number   VARCHAR(64)  NULL,
  what_happened  VARCHAR(600) NULL,
  answers        TEXT         NULL COMMENT 'custom questions, JSON [{label,value}]',
  campaign       VARCHAR(60)  NULL,
  page_url       VARCHAR(400) NULL,
  origin_host    VARCHAR(190) NULL,
  submit_ip      VARCHAR(64)  NULL,
  is_repeat      TINYINT(1)   NOT NULL DEFAULT 0 COMMENT 'same phone inside a week — its own lead, flagged, never merged',
  sms_consent    TINYINT(1)   NULL COMMENT 'NULL = asked before consent shipped; 0 = asked and declined; 1 = agreed',
  consent_id     BIGINT UNSIGNED NULL COMMENT 'the consents row; that table is the record, this is convenience',
  conflicted_at  DATETIME     NULL COMMENT 'the hours changed under a held slot; left for a person',
  suppressed     TINYINT(1)   NOT NULL DEFAULT 0 COMMENT 'the address had unsubscribed: carried, not refused',
  answered_at    DATETIME     NULL,
  answered_by    BIGINT UNSIGNED NULL,
  answered_name  VARCHAR(120) NULL,
  created_at     DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_freq_state (state, created_at),
  KEY ix_freq_hold (state, hold_until),
  KEY ix_freq_phone (phone, created_at),
  CONSTRAINT fk_freq_appt FOREIGN KEY (appointment_id) REFERENCES appointments(id) ON DELETE SET NULL,
  CONSTRAINT fk_freq_lead FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- The wording is the SHOP's, per event, with merge tokens — not one house
-- email with a shop name dropped into it.
CREATE TABLE funnel_emails (
  event_key   VARCHAR(40)  NOT NULL PRIMARY KEY,
  subject     VARCHAR(190) NOT NULL,
  body        TEXT         NOT NULL,
  enabled     TINYINT(1)   NOT NULL DEFAULT 1,
  updated_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO funnel_emails (event_key, subject, body) VALUES
  ('estimate_booked',
   'Your estimate appointment with [ shop name ]',
   'Thank you [ first name ] for reaching out to schedule an estimate appointment for [ appointment date ] at [ appointment time ]. We look forward to evaluating the damage and creating a plan to return your vehicle to pre-loss condition.'),
  ('drop_requested',
   'We have your drop-off request',
   'Thank you [ first name ] for scheduling an appointment to drop off your [ vehicle year ] [ vehicle make ] [ vehicle model ]. Our office will be confirming your appointment soon. Please expect an email or phone call to confirm.'),
  ('drop_confirmed',
   'Your drop-off is confirmed',
   'Your drop-off is confirmed for [ appointment date ] at [ appointment time ]. We will see you then at [ shop address ].')
ON DUPLICATE KEY UPDATE event_key = event_key;

INSERT INTO shop_settings (setting_key, setting_value) VALUES
  ('shop_address', ''),
  ('shop_phone', '')
ON DUPLICATE KEY UPDATE setting_value = setting_value;

-- Owner only. Answering the queue is deliberately NOT its own capability —
-- confirming a request books a real appointment against a real lead, which is
-- `leads` with change, and a second tick beside it would only ever be set to
-- the same value.
INSERT INTO role_caps (role_key, cap_key, can_see, can_change) VALUES
  ('owner', 'web_forms', 1, 1)
ON DUPLICATE KEY UPDATE can_see = 1, can_change = 1;

-- Internal notes: the owner, accounting, and whoever already holds shop
-- settings or permissions. Not the estimator or the front office — a shop ticks
-- that outward itself, knowing it did.
INSERT INTO role_caps (role_key, cap_key, can_see, can_change)
SELECT r.role_key, 'internal_notes', 1, 0
  FROM roles r
 WHERE r.locked = 'owner'
    OR r.role_key = 'accounting'
    OR EXISTS (SELECT 1 FROM role_caps rc
                WHERE rc.role_key = r.role_key
                  AND rc.cap_key IN ('admin', 'perms')
                  AND rc.can_see = 1)
ON DUPLICATE KEY UPDATE can_see = 1;

-- ===========================================================================
-- TCPA consent (migration 032)
-- ===========================================================================
--
-- Raised 17 Sep 2026, the day after the booking form shipped: the form was
-- collecting a phone number and promising contact, and nothing recorded that
-- the customer had agreed to any of it.
--
-- TWO KINDS, and conflating them is the mistake this schema exists to prevent:
--
--   * MARKETING consent is the ticked box. Express, written, revocable, and
--     under TCPA it CANNOT be a condition of the sale — so the booking works
--     whether or not it is ticked. The shop's own disclosure says as much, and
--     a required box would make that sentence a lie on their own website.
--
--   * TRANSACTIONAL consent is implied by the act of booking and is
--     deliberately narrow: messages about the car they just booked, and
--     nothing after it is delivered. Recorded rather than assumed, so "why did
--     we text this person" always has an answer.
--
-- A ROW IS NEVER DELETED OR EDITED. Revoking sets `revoked_at`. The whole
-- value of this table is that it says what was true at a moment, and a table
-- you can rewrite is not evidence.
--
-- The gate is `lib/consent.ts:mayContact`, and nowhere else — the same shape
-- as `sendMail` being the only place the suppression list is checked.

CREATE TABLE consents (
  id             BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  kind           ENUM('marketing','transactional') NOT NULL,
  channel        ENUM('sms','email') NOT NULL,
  destination    VARCHAR(190) NOT NULL
                 COMMENT 'normalised like suppressions: digits, or lowercased address. Keyed on the destination so editing a client cannot change what was consented to',
  granted        TINYINT(1)   NOT NULL
                 COMMENT '0 is a real record — they were asked and declined, which is not the same as never having been asked',
  source         VARCHAR(32)  NOT NULL DEFAULT 'web_form',
  wording_shown  TEXT         NULL
                 COMMENT 'the load-bearing column. Copied, never referenced: the shop rewords this over the years and a reference would follow the edit',
  boxes_ticked   VARCHAR(255) NULL,
  page_url       VARCHAR(400) NULL,
  submit_ip      VARCHAR(64)  NULL,
  user_agent     VARCHAR(255) NULL,
  submission     TEXT         NULL COMMENT 'JSON copy of what was submitted alongside, so the record stands alone after a purge',
  funnel_request_id BIGINT UNSIGNED NULL,
  ro_id          BIGINT UNSIGNED NULL COMMENT 'transactional scope',
  lead_id        BIGINT UNSIGNED NULL COMMENT 'transactional scope while the car is still a lead',
  appointment_id BIGINT UNSIGNED NULL,
  created_at     DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  revoked_at     DATETIME     NULL,
  revoked_reason VARCHAR(64)  NULL COMMENT 'stop, unsubscribe, delivered, desk',
  KEY ix_consent_dest (channel, destination, kind, revoked_at),
  KEY ix_consent_req (funnel_request_id),
  KEY ix_consent_ro (ro_id, kind),
  KEY ix_consent_lead (lead_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- The shop writes the wording. Their liability, their words, their shop name in
-- it. It ships as a DRAFT with the name blanked, and the route refuses to save
-- it with the blank still in — a shop cannot publish a form that names nobody,
-- and an empty box that rejects six attempts while they guess which four
-- phrases we want is how a feature gets written off as broken.
CREATE TABLE funnel_consent (
  id            TINYINT UNSIGNED NOT NULL PRIMARY KEY DEFAULT 1,
  label         VARCHAR(190) NOT NULL DEFAULT 'Text me about my repair.',
  body          TEXT         NULL COMMENT 'NULL means nobody has written it yet',
  privacy_url   VARCHAR(400) NULL COMMENT 'the SHOP''s own, not ours',
  terms_url     VARCHAR(400) NULL,
  approved_at   DATETIME     NULL COMMENT 'the form will not switch on without this',
  approved_by   BIGINT UNSIGNED NULL,
  approved_name VARCHAR(120) NULL,
  updated_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO funnel_consent (id, label, body) VALUES (1,
  'Text me about my repair.',
  'I agree to receive text messages from ______ at the number provided, including repair updates, estimate and appointment notifications, and occasional service messages. Consent is not a condition of purchase. Message frequency varies. Message and data rates may apply. Reply STOP to opt out or HELP for help.')
ON DUPLICATE KEY UPDATE id = id;

CREATE TABLE IF NOT EXISTS external_invoices (
  ext_id          INT UNSIGNED  NOT NULL PRIMARY KEY COMMENT 'invoices.id in the tool',
  number          VARCHAR(32)   NOT NULL,
  profile         VARCHAR(40)   NULL,
  client_name     VARCHAR(160)  NULL,
  vehicle         VARCHAR(160)  NULL,
  vin             VARCHAR(24)   NULL,
  stock           VARCHAR(40)   NULL,
  invoice_date    DATE          NULL,
  due_date        DATE          NULL,
  total_cents     BIGINT        NOT NULL DEFAULT 0,
  paid_cents      BIGINT        NOT NULL DEFAULT 0,
  status          VARCHAR(8)    NOT NULL COMMENT 'open, paid or void, as the tool has it',
  generated_at    DATETIME      NULL,
  sent_at         DATETIME      NULL,
  paid_at         DATE          NULL COMMENT 'last payment received',
  ro_id           BIGINT UNSIGNED NULL,
  match_how       VARCHAR(12)   NULL COMMENT 'vin, ro, manual',
  synced_at       DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_extinv_ro (ro_id),
  KEY ix_extinv_number (number)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Vehicle returns (tenant 056).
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

-- Bills from vendors (tenant 063).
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

-- Work orders signed on a phone (tenant 064).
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

-- Work orders filled in but not signed (tenant 065).
CREATE TABLE IF NOT EXISTS work_order_drafts (
  lead_id    BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  data       MEDIUMTEXT  NULL COMMENT 'JSON, filled in but not signed; NULL once signed',
  write_key  VARCHAR(40) NULL COMMENT 'one per write-up in the sales app, so one sent twice makes one lead',
  user_name  VARCHAR(120) NULL,
  started    TINYINT(1)  NOT NULL DEFAULT 1 COMMENT '0 = only edited on the lead, nobody has filled in the work order',
  updated_at DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_wod_key (write_key),
  CONSTRAINT fk_wod_lead FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- The shop's own rental cars, and the agreements signed for them (tenant 067).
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
