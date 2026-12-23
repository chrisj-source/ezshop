-- 062 — Drop-off Scheduled: a file for a car that is booked in and not here yet.
-- First in Intake, ahead of Vehicle Arrived. A new shop gets it from the template,
-- so nothing is inserted until the Intake group exists.

SET @have = (SELECT COUNT(*) FROM statuses WHERE slot_id = 'intake.scheduled');

UPDATE statuses SET sort_order = sort_order + 1 WHERE group_id = 'intake' AND @have = 0;

INSERT IGNORE INTO statuses
  (slot_id, group_id, lane_key, label, customer_label, kind, owner_role, counts_toward_cycle, sort_order)
SELECT 'intake.scheduled', g.group_id, NULL, 'Drop-off Scheduled', 'Drop-off scheduled', 'queue', 'front office', 0, 1
  FROM status_groups g WHERE g.group_id = 'intake';

INSERT IGNORE INTO status_routes (slot_id, target_kind, target_key)
SELECT DISTINCT 'intake.scheduled', r.target_kind, r.target_key FROM status_routes r
 WHERE r.slot_id = 'intake.arrived' AND r.target_kind = 'role' AND r.target_key = 'front_office' AND @have = 0;
