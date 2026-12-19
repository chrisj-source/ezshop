-- 013 — a custom role can be held.
--
-- `membership_roles.role_key` was an ENUM of the eight original roles. Shops
-- have been able to add their own since roles became theirs, and assigning one
-- stored a blank: the INSERT IGNORE that writes it turns an unknown ENUM value
-- into '' rather than refusing. The person was left with no permissions.
-- Same width as `roles.role_key` in the tenant database.
--
-- `memberships.role` stays an ENUM on purpose. It is the fallback, and
-- `enumSafePrimary` only ever writes one of the eight to it.

ALTER TABLE membership_roles MODIFY COLUMN role_key VARCHAR(32) NOT NULL;

-- Which custom role a blank row was meant to be is not recorded anywhere, so
-- those people go back to the role on their membership (technician when a
-- custom role was all they had). The custom role has to be ticked again.
INSERT IGNORE INTO membership_roles (user_id, company_id, role_key)
SELECT m.user_id, m.company_id, m.role
  FROM memberships m
  JOIN membership_roles b ON b.user_id = m.user_id AND b.company_id = m.company_id AND b.role_key = ''
 WHERE m.role <> ''
   AND NOT EXISTS (
     SELECT 1 FROM membership_roles mr
      WHERE mr.user_id = m.user_id AND mr.company_id = m.company_id AND mr.role_key <> ''
   );

DELETE FROM membership_roles WHERE role_key = '';
