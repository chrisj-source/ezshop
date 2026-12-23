-- 060 — an EMS import is not an approval. A supplement waits, with the total and
-- hours it would put on the file, until the file is moved into work or somebody
-- approves it on the file. NULL held_total_cents: the file's amount stays as it is.

ALTER TABLE supplements ADD COLUMN IF NOT EXISTS held_total_cents BIGINT NULL COMMENT 'the file amount once this is approved';
ALTER TABLE supplements ADD COLUMN IF NOT EXISTS held_labor_hours DECIMAL(7,2) NULL COMMENT 'the labor hours once this is approved';

-- Open files still in intake or estimate that an import marked approved. A date
-- typed by hand, or a move into work, leaves an approval stamp; an import never did.
UPDATE supplements sp
  JOIN repair_orders r ON r.id = sp.ro_id
  JOIN statuses s ON s.slot_id = r.status_slot
  SET sp.state = 'awaiting', sp.approved_cents = 0
  WHERE sp.state = 'approved' AND sp.decided_at IS NULL
    AND r.close_date IS NULL AND r.closed_at IS NULL AND r.voided_at IS NULL
    AND s.group_id IN ('intake','assess') AND s.slot_id NOT IN ('est.approved','est.review')
    AND NOT EXISTS (SELECT 1 FROM ro_triggers t WHERE t.ro_id = r.id AND t.trigger_key = 'approval');

UPDATE repair_orders r
  JOIN statuses s ON s.slot_id = r.status_slot
  SET r.approved_at = NULL
  WHERE r.approved_at IS NOT NULL
    AND r.close_date IS NULL AND r.closed_at IS NULL AND r.voided_at IS NULL
    AND s.group_id IN ('intake','assess') AND s.slot_id NOT IN ('est.approved','est.review')
    AND NOT EXISTS (SELECT 1 FROM ro_triggers t WHERE t.ro_id = r.id AND t.trigger_key = 'approval');

-- Files moved into work never got a date of their own.
UPDATE repair_orders r
  JOIN ro_triggers t ON t.ro_id = r.id AND t.trigger_key = 'approval'
  SET r.approved_at = t.fired_at
  WHERE r.approved_at IS NULL;
