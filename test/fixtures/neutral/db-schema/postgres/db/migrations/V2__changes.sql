ALTER TABLE users ADD COLUMN IF NOT EXISTS phone text, ADD COLUMN locale varchar(10) NOT NULL DEFAULT 'en';
ALTER TABLE users RENAME COLUMN full_name TO name;
ALTER TABLE users ALTER COLUMN name SET NOT NULL;
ALTER TABLE users ALTER COLUMN phone TYPE varchar(32);
ALTER TABLE billing.invoices DROP COLUMN total;
ALTER TABLE billing.invoices ADD COLUMN amount_cents integer NOT NULL;
