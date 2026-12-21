-- 054 — "Commission payable" off now stops the commission, not only the line on
-- the close-out sheet. Files already marked off come off the report here. A
-- salesperson who was already paid on the file is left alone.
DELETE c FROM commission_lines c
  JOIN repair_orders r ON r.id = c.ro_id AND r.commission_payable = 0
  LEFT JOIN commission_lines p ON p.ro_id = c.ro_id AND p.kind = 'commission' AND p.paid_at IS NOT NULL
       AND p.user_id = COALESCE(c.source_user_id, c.user_id)
 WHERE c.paid_at IS NULL AND p.id IS NULL
   AND (c.kind IN ('commission','override') OR (c.kind = 'recovery' AND c.trigger_key IS NOT NULL));
