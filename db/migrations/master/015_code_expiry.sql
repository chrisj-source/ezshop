-- Sign-in codes made while adding a person never ran out. Each now has 90 days
-- from its last use. Signing in with a code starts the 90 days again.
UPDATE users SET login_code_expires = DATE_ADD(NOW(), INTERVAL 90 DAY)
 WHERE login_code IS NOT NULL AND login_code_expires IS NULL;
