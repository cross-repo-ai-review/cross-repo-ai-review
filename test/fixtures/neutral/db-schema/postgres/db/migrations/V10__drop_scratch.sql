DROP TABLE IF EXISTS scratch;
ALTER TABLE users ADD CONSTRAINT fk_none FOREIGN KEY (id) REFERENCES billing.invoices (user_id);
