-- 0 when the person already had an Easy Shop sign-in before this shop added
-- them. This shop's admins cannot set that person's password, code or email.
ALTER TABLE staff ADD COLUMN IF NOT EXISTS own_login TINYINT(1) NOT NULL DEFAULT 1;
